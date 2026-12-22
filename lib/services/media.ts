import "server-only"
import { Readable } from "node:stream"
import mongoose, { Types } from "mongoose"
import { adminOrderHref } from "../admin-links"
import { hashDistance, PHOTO_CONCERN_LABELS, photoConcerns, SAME_PICTURE_MAX_DISTANCE, type PhotoConcern } from "../domain/photo-checks"
import { GIFT_PROOF_STEPS, type Actor } from "../domain/workflow"
import { Booking, GiftOrder, Media, Vendor, type BookingDoc, type GiftOrderDoc, type MediaDoc } from "../models"
import { AppError, ConflictError, notify, notifyAdmins } from "./core"
import { assertOrderAccess, NOT_FOUND } from "./orders"
import { cleanPhoto } from "./photos"
import { log } from "../log"

/**
 * Delivery photos and voice notes, stored in MongoDB GridFS so they work with
 * any MongoDB (including the in-memory dev database) without extra cloud setup.
 * Files are only ever served to the customer, the vendor and admins of the order.
 * Photos are re-encoded on upload, so none of the original file's metadata is kept.
 */

const LIMITS = { photo: 6 * 1024 * 1024, voice: 3 * 1024 * 1024 } as const

/** Identify the format from the file's bytes, never from the browser-supplied name or type. */
function sniff(bytes: Uint8Array): { kind: "photo" | "voice"; contentType: string } | null {
  const at = (i: number, ...sig: number[]) => sig.every((b, j) => bytes[i + j] === b)
  const ascii = (i: number, text: string) => at(i, ...[...text].map((c) => c.charCodeAt(0)))
  if (at(0, 0xff, 0xd8, 0xff)) return { kind: "photo", contentType: "image/jpeg" }
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return { kind: "photo", contentType: "image/png" }
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return { kind: "photo", contentType: "image/webp" }
  if (at(0, 0x1a, 0x45, 0xdf, 0xa3)) return { kind: "voice", contentType: "audio/webm" }
  if (ascii(0, "OggS")) return { kind: "voice", contentType: "audio/ogg" }
  if (ascii(4, "ftyp")) return { kind: "voice", contentType: "audio/mp4" }
  return null
}

export type Upload = { buffer: Buffer; contentType: string; kind: "photo" | "voice"; photo?: { takenAt: Date | null; hash: string } }

/**
 * Reads an uploaded file after checking its real format. Photos are re-encoded later,
 * in addProof, once the uploader is known to be allowed: decoding costs CPU.
 */
export async function readUpload(file: unknown, expected: "photo" | "voice"): Promise<Upload | null> {
  if (!(file instanceof File) || file.size === 0) return null
  if (file.size > LIMITS[expected]) throw new AppError(expected === "photo" ? "Photos can be up to 6 MB." : "Voice notes can be up to 3 MB (about a minute).")
  const buffer = Buffer.from(await file.arrayBuffer())
  const format = sniff(buffer)
  if (!format || format.kind !== expected) {
    throw new AppError(expected === "photo" ? "Upload a JPG, PNG or WebP photo." : "That voice note couldn't be read. Please record it again.")
  }
  return { buffer, contentType: format.contentType, kind: expected }
}

function bucket() {
  const db = mongoose.connection.db
  if (!db) throw new Error("Database not connected")
  return new mongoose.mongo.GridFSBucket(db, { bucketName: "media" })
}

type Checks = { concerns: PhotoConcern[]; similarTo?: { media: Types.ObjectId; subjectKind: "gift" | "booking"; subjectId: Types.ObjectId } }

async function store(owner: string | Types.ObjectId, upload: Upload, subject: { kind: "gift" | "booking"; id: Types.ObjectId }, checks?: Checks) {
  const fileId = new Types.ObjectId()
  await new Promise<void>((resolve, reject) => {
    Readable.from(upload.buffer)
      .pipe(bucket().openUploadStreamWithId(fileId, `${subject.kind}-${subject.id}`, { metadata: { contentType: upload.contentType } }))
      .on("finish", () => resolve())
      .on("error", reject)
  })
  return Media.create({
    owner,
    kind: upload.kind,
    contentType: upload.contentType,
    size: upload.buffer.length,
    file: fileId,
    subjectKind: subject.kind,
    subjectId: subject.id,
    ...(upload.photo && { takenAt: upload.photo.takenAt ?? undefined, hash: upload.photo.hash }),
    ...(checks?.concerns.length && { concerns: checks.concerns, similarTo: checks.similarTo }),
  })
}

/** How many of an uploader's latest photos a new one is compared with. */
const REUSE_LOOKBACK = 1000

/**
 * Task 26, threat V3: flags a proof photo taken well before the order was placed, or
 * matching one this uploader added to a different order. Photos of the same order
 * may look alike (two shots at the door), so those aren't compared.
 */
async function checkProof(uploader: string, upload: Upload, order: { _id: Types.ObjectId; createdAt: Date }): Promise<Checks> {
  if (!upload.photo) return { concerns: [] }
  const { hash, takenAt } = upload.photo
  const earlier = await Media.find({ owner: uploader, kind: "photo", hash: { $exists: true }, subjectId: { $ne: order._id } })
    .sort({ createdAt: -1 })
    .limit(REUSE_LOOKBACK)
    .select("hash subjectKind subjectId")
    .lean<Array<{ _id: Types.ObjectId; hash: string; subjectKind: "gift" | "booking"; subjectId: Types.ObjectId }>>()
  const match = earlier.find((m) => hashDistance(m.hash, hash) <= SAME_PICTURE_MAX_DISTANCE)
  return {
    concerns: photoConcerns({ takenAt, reused: Boolean(match) }, order.createdAt),
    similarTo: match && { media: match._id, subjectKind: match.subjectKind, subjectId: match.subjectId },
  }
}

/**
 * Attaches the customer's voice note to their gift order, once: a retried checkout
 * whose first try already attached one keeps that one, and the copy is removed.
 */
export async function attachVoiceNote(customerId: string, orderId: Types.ObjectId, upload: Upload) {
  if (await GiftOrder.exists({ _id: orderId, customer: customerId, voiceNote: { $exists: true } })) return null
  const media = await store(customerId, upload, { kind: "gift", id: orderId })
  const attached = await GiftOrder.updateOne({ _id: orderId, customer: customerId, voiceNote: { $exists: false } }, { $set: { voiceNote: media._id } })
  if (attached.modifiedCount === 0) {
    await discard(media)
    return null
  }
  return media
}

const MAX_PROOF_PHOTOS = 6

/** Removes a stored file that ended up attached to nothing. */
async function discard(media: { _id: Types.ObjectId; file: Types.ObjectId }) {
  await Media.deleteOne({ _id: media._id })
  await bucket()
    .delete(media.file)
    .catch((error: unknown) => log.error("media", "couldn't delete an orphaned file", { file: media.file.toString(), error }))
}

/** Steps at which delivery or job photos can be added: from acceptance (or the job starting) onwards. */
const PROOF_STEPS: Record<"gift" | "booking", readonly string[]> = { gift: GIFT_PROOF_STEPS, booking: ["in_progress", "completed"] }

/** Vendors add photos once the gift is on its way or the job has started; customers are notified. */
export async function addProof(user: { id: string; role: Actor }, kind: "gift" | "booking", orderId: string, upload: Upload, note?: string) {
  if (user.role !== "vendor" && user.role !== "admin") throw new AppError("Only the provider can add photos.")
  if (upload.kind !== "photo") throw new AppError("Upload a JPG, PNG or WebP photo.")
  const order = kind === "gift" ? await GiftOrder.findById(orderId).lean<GiftOrderDoc & { createdAt: Date }>() : await Booking.findById(orderId).lean<BookingDoc & { createdAt: Date }>()
  if (!order) throw new AppError(NOT_FOUND)
  await assertOrderAccess(user, order)
  const step = kind === "gift" ? (order as GiftOrderDoc).fulfilmentStatus : (order as BookingDoc).status
  if (!step || !PROOF_STEPS[kind].includes(step)) throw new AppError(kind === "gift" ? "Add photos once you've accepted the order." : "Add photos once the job has started.")
  if ((order.proofPhotos?.length ?? 0) >= MAX_PROOF_PHOTOS) throw new AppError(`You can add up to ${MAX_PROOF_PHOTOS} photos.`)

  // Re-encoded only now, after the checks: no metadata (GPS position included) is kept.
  const clean = await cleanPhoto(upload.buffer)
  const photo: Upload = { buffer: clean.buffer, contentType: clean.contentType, kind: "photo", photo: { takenAt: clean.takenAt, hash: clean.hash } }
  const checks = await checkProof(user.id, photo, order)
  const media = await store(user.id, photo, { kind, id: order._id }, checks)
  const model = kind === "gift" ? GiftOrder : Booking
  // The checks above read the order before a slow upload. Repeat them in the write, so
  // two uploads at once can't pass 6 photos and a cancelled order gets no new photo.
  const res = await (model as typeof GiftOrder).updateOne(
    { _id: order._id, [kind === "gift" ? "fulfilmentStatus" : "status"]: { $in: PROOF_STEPS[kind] }, [`proofPhotos.${MAX_PROOF_PHOTOS - 1}`]: { $exists: false } },
    { $push: { proofPhotos: media._id }, ...(kind === "booking" && note ? { $set: { reportNote: note } } : {}) },
  )
  if (res.matchedCount === 0) {
    await discard(media)
    throw new ConflictError("The order changed while the photo was uploading (another photo was added, or its status changed). Refresh to see it.")
  }
  if (checks.concerns.length) {
    await notifyAdmins(
      `Check a photo on ${order.reference}`,
      `${checks.concerns.map((c) => PHOTO_CONCERN_LABELS[c]).join(". ")}.`,
      `proof-concern:${media._id}`,
      adminOrderHref(kind, order._id),
    )
  }
  const href = kind === "gift" ? `/gifts/orders/${order._id}` : `/services/bookings/${order._id}`
  await notify(order.customer, "New photo from home", kind === "gift" ? `See ${order.recipient.fullName.split(" ")[0]}'s delivery (${order.reference}).` : `The provider shared a photo from ${order.reference}.`, href)
  return media
}

/** Opens a stored file if the user may see it. Unknown or forbidden ids look the same. */
export async function openMedia(user: { id: string; role: Actor }, mediaId: string) {
  if (!Types.ObjectId.isValid(mediaId)) return null
  const media = await Media.findById(mediaId).lean<MediaDoc>()
  if (!media) return null
  const order = media.subjectKind === "gift" ? await GiftOrder.findById(media.subjectId).select("customer vendor").lean() : await Booking.findById(media.subjectId).select("customer vendor").lean()
  if (!order) return null
  try {
    // Read access: a suspended shop still sees the photos on its own order pages.
    await assertOrderAccess(user, order, "read")
  } catch {
    return null
  }
  return { media, stream: bucket().openDownloadStream(media.file) }
}

/** Vendor id for a user, used by pages that show vendor-side media. */
export async function vendorIdFor(userId: string) {
  return (await Vendor.findOne({ user: userId }).select("_id").lean())?._id ?? null
}
