/**
 * Checks on delivery and job photos (task 26, threat V3). They don't block an upload:
 * a phone with a wrong clock or two similar doorsteps would stop an honest vendor.
 * They flag the photo for support, who decide.
 */

export const PHOTO_CONCERNS = ["taken_before_order", "reused"] as const
export type PhotoConcern = (typeof PHOTO_CONCERNS)[number]

export const PHOTO_CONCERN_LABELS: Record<PhotoConcern, string> = {
  taken_before_order: "Taken before the order was placed",
  reused: "Looks like a photo from another order",
}

/**
 * A camera's EXIF date usually has no time zone, so it is read as UTC and can be off
 * by a few hours. Only a photo taken more than this long before the order is flagged.
 */
export const TAKEN_BEFORE_ORDER_SLACK_MS = 12 * 60 * 60 * 1000

/** Two difference hashes this close (out of 64 bits) are treated as the same picture. */
export const SAME_PICTURE_MAX_DISTANCE = 6

/** The concerns for one photo. `reused` is whether a similar photo is on another order. */
export function photoConcerns(photo: { takenAt: Date | null; reused: boolean }, orderPlacedAt: Date): PhotoConcern[] {
  const concerns: PhotoConcern[] = []
  if (photo.takenAt && photo.takenAt.getTime() < orderPlacedAt.getTime() - TAKEN_BEFORE_ORDER_SLACK_MS) concerns.push("taken_before_order")
  if (photo.reused) concerns.push("reused")
  return concerns
}

/**
 * Difference hash of a picture shrunk to 9×8 grey pixels (row by row): one bit per
 * pair of neighbours, set when the left one is brighter. Re-saving, resizing or
 * recompressing a photo barely changes it; a different scene changes about half the bits.
 */
export function differenceHash(grey9x8: Uint8Array): string {
  if (grey9x8.length !== 72) throw new Error("differenceHash needs 9×8 grey pixels")
  let hex = ""
  for (let row = 0; row < 8; row++) {
    let byte = 0
    for (let col = 0; col < 8; col++) {
      const left = grey9x8[row * 9 + col]
      const right = grey9x8[row * 9 + col + 1]
      byte = (byte << 1) | (left > right ? 1 : 0)
    }
    hex += byte.toString(16).padStart(2, "0")
  }
  return hex
}

/** Number of differing bits between two 16-hex-digit hashes. */
export function hashDistance(a: string, b: string): number {
  if (a.length !== 16 || b.length !== 16) return 64
  let distance = 0
  for (let i = 0; i < 16; i += 4) {
    let x = parseInt(a.slice(i, i + 4), 16) ^ parseInt(b.slice(i, i + 4), 16)
    while (x) {
      distance += x & 1
      x >>= 1
    }
  }
  return distance
}

const DATE_TIME_ORIGINAL = 0x9003
const OFFSET_TIME_ORIGINAL = 0x9011
const DATE_TIME = 0x0132
const EXIF_IFD = 0x8769
const ASCII = 2

/**
 * When the photo was taken, from its EXIF block (as sharp's metadata().exif returns
 * it): DateTimeOriginal with its OffsetTimeOriginal if present, else the IFD0
 * DateTime. Null when the block is missing, malformed or has no date: screenshots and
 * pictures saved from the web usually have none.
 */
export function exifTakenAt(exif: Uint8Array | undefined | null): Date | null {
  if (!exif) return null
  try {
    let tiff = 0
    if (ascii(exif, 0, 4) === "Exif") tiff = 6
    const order = ascii(exif, tiff, 2)
    if (order !== "II" && order !== "MM") return null
    const little = order === "II"
    const view = new DataView(exif.buffer, exif.byteOffset, exif.byteLength)
    const u16 = (at: number) => view.getUint16(tiff + at, little)
    const u32 = (at: number) => view.getUint32(tiff + at, little)
    if (u16(2) !== 42) return null

    const readIfd = (offset: number) => {
      const tags = new Map<number, string | number>()
      const count = u16(offset)
      if (count > 512) return tags
      for (let i = 0; i < count; i++) {
        const entry = offset + 2 + i * 12
        const tag = u16(entry)
        const type = u16(entry + 2)
        const length = u32(entry + 4)
        if (type === ASCII) {
          const at = length <= 4 ? entry + 8 : u32(entry + 8)
          tags.set(tag, ascii(exif, tiff + at, Math.min(length, 64)).replace(/\0.*$/, ""))
        } else if (tag === EXIF_IFD) {
          tags.set(tag, u32(entry + 8))
        }
      }
      return tags
    }

    const ifd0 = readIfd(u32(4))
    const exifOffset = ifd0.get(EXIF_IFD)
    const sub = typeof exifOffset === "number" ? readIfd(exifOffset) : new Map<number, string | number>()
    const original = sub.get(DATE_TIME_ORIGINAL)
    if (typeof original === "string") return parseExifDate(original, sub.get(OFFSET_TIME_ORIGINAL))
    const modified = ifd0.get(DATE_TIME)
    return typeof modified === "string" ? parseExifDate(modified, undefined) : null
  } catch {
    // A truncated or lying block reads past the end: no date rather than an error.
    return null
  }
}

function ascii(bytes: Uint8Array, at: number, length: number) {
  if (at < 0 || at + length > bytes.length) throw new RangeError("outside the EXIF block")
  return String.fromCharCode(...bytes.subarray(at, at + length))
}

/** "2026:12:15 14:03:07" plus an optional "+01:00"; without an offset it is read as UTC. */
function parseExifDate(value: string, offset: string | number | undefined): Date | null {
  const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(value)
  if (!m) return null
  const zone = typeof offset === "string" && /^[+-]\d{2}:\d{2}$/.test(offset) ? offset : "Z"
  const date = new Date(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${zone}`)
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() < 2000 ? null : date
}
