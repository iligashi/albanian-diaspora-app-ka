/**
 * Task 26: delivery photos lose their metadata on upload, and support is told about a
 * photo taken before the order or reused from another order.
 * Run with `npm run test:integration` (uses mongodb-memory-server).
 */
import { after, before, describe, it } from "node:test"
import assert from "node:assert/strict"
import mongoose from "mongoose"
import { MongoMemoryServer } from "mongodb-memory-server"
import sharp from "sharp"
import { testPhoto } from "./test-photos"

process.env.SESSION_SECRET ??= "integration-test-secret-integration-test-secret"
process.env.MONGODB_URI ??= "mongodb://unused"

let M: typeof import("../models")
let orders: typeof import("./orders")
let media: typeof import("./media")
let photos: typeof import("./photos")
let adminOrders: typeof import("./admin-orders")
let AppError: typeof import("./core").AppError
let server: MongoMemoryServer
let customerId: string
let recipientId: string
let productId: string
let shop: { id: string; role: "vendor" }

const exifDate = (d: Date) => d.toISOString().replace(/-/g, ":").replace("T", " ").slice(0, 19)
const daysAgo = (n: number) => new Date(Date.now() - n * 24 * 60 * 60 * 1000)

before(async () => {
  M = await import("../models")
  orders = await import("./orders")
  media = await import("./media")
  photos = await import("./photos")
  adminOrders = await import("./admin-orders")
  ;({ AppError } = await import("./core"))
  const { seedDemoData } = await import("../seed")
  server = await MongoMemoryServer.create()
  await mongoose.connect(server.getUri("photo-tests"))
  await seedDemoData()
  await Promise.all(Object.values(mongoose.models).map((m) => m.syncIndexes()))
  customerId = (await M.User.findOne({ email: "arben@demo.test" }).lean())!._id.toString()
  recipientId = (await M.Recipient.findOne({ owner: customerId }).lean())!._id.toString()
  const vendor = (await M.Vendor.findOne({ businessName: "Lulishtja Flora" }).lean())!
  shop = { id: vendor.user.toString(), role: "vendor" }
  productId = (await M.Product.findOne({ vendor: vendor._id, active: true }).lean())!._id.toString()
})

after(async () => {
  await mongoose.disconnect()
  await server.stop()
})

/** A paid order the shop has accepted, so it can take photos. */
async function acceptedOrder() {
  const deliveryDate = new Date()
  deliveryDate.setUTCDate(deliveryDate.getUTCDate() + 1)
  deliveryDate.setUTCHours(12, 0, 0, 0)
  const order = await orders.placeGiftOrder(customerId, { productId, quantity: 1, recipientId, deliveryDate, message: undefined })
  await orders.updateGiftOrder(shop, order._id.toString(), "accepted")
  return order._id.toString()
}

async function upload(orderId: string, file: File) {
  return media.addProof(shop, "gift", orderId, (await media.readUpload(file, "photo"))!)
}

async function storedBytes(mediaId: unknown) {
  const doc = (await M.Media.findById(mediaId).lean())!
  const chunks: Buffer[] = []
  for await (const chunk of new mongoose.mongo.GridFSBucket(mongoose.connection.db!, { bucketName: "media" }).openDownloadStream(doc.file)) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

const concernAlerts = (mediaId: unknown) => M.Notification.countDocuments({ dedupeKey: new RegExp(`^proof-concern:${mediaId}:`) })

describe("uploaded photos are re-encoded", () => {
  it("keeps no metadata: no GPS position, no camera, no capture date", async () => {
    const file = await testPhoto(1, {
      exif: {
        IFD0: { Make: "SecretCam", Model: "Serial-12345", DateTime: "2026:01:02 03:04:05" },
        IFD2: { DateTimeOriginal: exifDate(new Date()) },
        IFD3: { GPSLatitudeRef: "N", GPSLatitude: "42/1 39/1 0/1", GPSLongitudeRef: "E", GPSLongitude: "21/1 9/1 0/1" },
      },
    })
    assert.ok((await sharp(Buffer.from(await file.arrayBuffer())).metadata()).exif, "the test photo does carry EXIF")

    const saved = await upload(await acceptedOrder(), file)
    const bytes = await storedBytes(saved._id)
    const meta = await sharp(bytes).metadata()
    assert.equal(meta.format, "jpeg")
    assert.equal(meta.exif, undefined)
    assert.equal(meta.xmp, undefined)
    assert.equal(meta.iptc, undefined)
    assert.ok(!bytes.includes("SecretCam") && !bytes.includes("Serial-12345") && !bytes.includes("GPS"))
    assert.equal(saved.contentType, "image/jpeg")
    assert.equal(saved.size, bytes.length)
    assert.ok(saved.takenAt, "the capture date was kept on the record before the EXIF went")
  })

  it("turns the picture upright before dropping the orientation tag", async () => {
    const sideways = await sharp({ create: { width: 40, height: 20, channels: 3, background: "#336699" } }).withMetadata({ orientation: 6 }).jpeg().toBuffer()
    const clean = await photos.cleanPhoto(sideways)
    const meta = await sharp(clean.buffer).metadata()
    assert.deepEqual([meta.width, meta.height, meta.orientation], [20, 40, undefined])
  })

  it("turns PNG and WebP into JPEG, and refuses a file that only starts like an image", async () => {
    const png = await photos.cleanPhoto(Buffer.from(await (await testPhoto(2, { format: "png" })).arrayBuffer()))
    assert.equal(png.contentType, "image/jpeg")
    assert.equal((await sharp(png.buffer).metadata()).format, "jpeg")
    const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } }).webp().toBuffer()
    assert.equal((await sharp((await photos.cleanPhoto(webp)).buffer).metadata()).format, "jpeg")

    const fake = (await media.readUpload(new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 1, 2, 3])], "fake.jpg"), "photo"))!
    await assert.rejects(media.addProof(shop, "gift", await acceptedOrder(), fake), (e: Error) => e instanceof AppError && /couldn't be read/.test(e.message))
  })

  it("decodes nothing for someone who may not add the photo", async () => {
    const orderId = await acceptedOrder()
    const otherShop = (await M.Vendor.findOne({ businessName: { $ne: "Lulishtja Flora" }, status: "approved" }).lean())!
    const fake = (await media.readUpload(new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 1, 2, 3])], "fake.jpg"), "photo"))!
    // "Not found", not "couldn't be read": the access check ran first.
    await assert.rejects(media.addProof({ id: otherShop.user.toString(), role: "vendor" }, "gift", orderId, fake), { message: "Not found." })
  })
})

describe("suspicious proof photos are flagged for support", () => {
  it("doesn't flag a fresh photo, or one with no date", async () => {
    const orderId = await acceptedOrder()
    const fresh = await upload(orderId, await testPhoto(10, { exif: { IFD2: { DateTimeOriginal: exifDate(new Date()) } } }))
    const undated = await upload(orderId, await testPhoto(11))
    for (const photo of [fresh, undated]) {
      assert.equal(photo.concerns, undefined)
      assert.equal(await concernAlerts(photo._id), 0)
    }
    assert.equal(undated.takenAt, undefined)
  })

  it("flags a photo taken days before the order, and alerts each admin once", async () => {
    const orderId = await acceptedOrder()
    const old = await upload(orderId, await testPhoto(20, { exif: { IFD2: { DateTimeOriginal: exifDate(daysAgo(3)) } } }))
    assert.deepEqual(old.concerns, ["taken_before_order"])
    assert.equal(await concernAlerts(old._id), await M.User.countDocuments({ role: "admin", status: "active" }))

    const detail = (await adminOrders.giftOrderDetail(orderId))!
    assert.deepEqual(detail.flaggedPhotos.map((p) => [p._id.toString(), p.concerns]), [[old._id.toString(), ["taken_before_order"]]])
  })

  it("flags the same picture on another order, even re-saved smaller, but not on the same order", async () => {
    const first = await acceptedOrder()
    const original = await testPhoto(30)
    await upload(first, original)
    const sameOrderAgain = await upload(first, original)
    assert.equal(sameOrderAgain.concerns, undefined, "two shots at the same door aren't a concern")

    const second = await acceptedOrder()
    const resaved = await sharp(Buffer.from(await original.arrayBuffer())).resize(24, 24).jpeg({ quality: 40 }).toBuffer()
    const reused = await upload(second, new File([new Uint8Array(resaved)], "again.jpg"))
    assert.deepEqual(reused.concerns, ["reused"])
    assert.equal(reused.similarTo?.subjectId?.toString(), first)
    assert.ok(await concernAlerts(reused._id))

    const different = await upload(second, await testPhoto(31))
    assert.equal(different.concerns, undefined)
  })

})
