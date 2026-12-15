import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { differenceHash, exifTakenAt, hashDistance, photoConcerns, TAKEN_BEFORE_ORDER_SLACK_MS } from "./photo-checks"

/** A TIFF/EXIF block: IFD0 with the given ASCII tags, optionally pointing to an Exif IFD. */
function exifBlock(little: boolean, ifd0: Record<number, string>, exif?: Record<number, string>, prefix = true) {
  const parts: number[] = []
  const u16 = (v: number) => (little ? [v & 0xff, v >> 8] : [v >> 8, v & 0xff])
  const u32 = (v: number) => (little ? [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, v >>> 24] : [v >>> 24, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff])
  const strings: number[] = []
  const tiffHeader = [...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42), ...u32(8)]
  const ifd0Tags = Object.entries(ifd0).map(([t, v]) => [Number(t), v] as const)
  const exifTags = exif ? Object.entries(exif).map(([t, v]) => [Number(t), v] as const) : []
  const ifd0Size = 2 + (ifd0Tags.length + (exif ? 1 : 0)) * 12 + 4
  const exifStart = 8 + ifd0Size
  const exifSize = exif ? 2 + exifTags.length * 12 + 4 : 0
  let dataAt = exifStart + exifSize
  const entry = (tag: number, value: string) => {
    const bytes = [...value].map((c) => c.charCodeAt(0)).concat(0)
    const e = [...u16(tag), ...u16(2), ...u32(bytes.length), ...u32(dataAt)]
    strings.push(...bytes)
    dataAt += bytes.length
    return e
  }
  parts.push(...tiffHeader, ...u16(ifd0Tags.length + (exif ? 1 : 0)))
  for (const [t, v] of ifd0Tags) parts.push(...entry(t, v))
  if (exif) parts.push(...u16(0x8769), ...u16(4), ...u32(1), ...u32(exifStart))
  parts.push(...u32(0))
  if (exif) {
    parts.push(...u16(exifTags.length))
    for (const [t, v] of exifTags) parts.push(...entry(t, v))
    parts.push(...u32(0))
  }
  parts.push(...strings)
  return new Uint8Array([...(prefix ? [0x45, 0x78, 0x69, 0x66, 0, 0] : []), ...parts])
}

describe("exifTakenAt", () => {
  it("reads DateTimeOriginal with its offset", () => {
    const block = exifBlock(true, { 0x0132: "2020:01:01 00:00:00" }, { 0x9003: "2026:12:15 14:03:07", 0x9011: "+01:00" })
    assert.equal(exifTakenAt(block)?.toISOString(), "2026-12-15T13:03:07.000Z")
  })

  it("reads big-endian blocks and ones without the Exif prefix", () => {
    const block = exifBlock(false, {}, { 0x9003: "2026:12:15 14:03:07" }, false)
    assert.equal(exifTakenAt(block)?.toISOString(), "2026-12-15T14:03:07.000Z")
  })

  it("falls back to the IFD0 DateTime", () => {
    assert.equal(exifTakenAt(exifBlock(true, { 0x0132: "2025:06:01 08:00:00" }))?.toISOString(), "2025-06-01T08:00:00.000Z")
  })

  it("gives null for no block, no date, a bad date or a truncated block", () => {
    assert.equal(exifTakenAt(undefined), null)
    assert.equal(exifTakenAt(exifBlock(true, { 0x010f: "Camera maker" })), null)
    assert.equal(exifTakenAt(exifBlock(true, { 0x0132: "0000:00:00 00:00:00" })), null)
    assert.equal(exifTakenAt(exifBlock(true, { 0x0132: "yesterday" })), null)
    const whole = exifBlock(true, {}, { 0x9003: "2026:12:15 14:03:07" })
    assert.equal(exifTakenAt(whole.subarray(0, whole.length - 25)), null)
    assert.equal(exifTakenAt(new Uint8Array([1, 2, 3])), null)
  })
})

describe("differenceHash and hashDistance", () => {
  const gradient = Uint8Array.from({ length: 72 }, (_, i) => 255 - (i % 9) * 20)
  const noise = Uint8Array.from({ length: 72 }, (_, i) => (i * 97) % 251)

  it("hashes 9×8 pixels to 16 hex digits", () => {
    assert.equal(differenceHash(gradient), "ffffffffffffffff")
    assert.match(differenceHash(noise), /^[0-9a-f]{16}$/)
    assert.throws(() => differenceHash(new Uint8Array(64)))
  })

  it("barely changes when brightness shifts, and counts differing bits", () => {
    const brighter = gradient.map((v) => Math.min(255, v + 3))
    assert.equal(hashDistance(differenceHash(gradient), differenceHash(brighter)), 0)
    assert.equal(hashDistance("ffffffffffffffff", "0000000000000000"), 64)
    assert.equal(hashDistance("0000000000000001", "0000000000000000"), 1)
    assert.equal(hashDistance("f000000000000000", "0000000000000000"), 4)
    assert.equal(hashDistance("bad", "0000000000000000"), 64)
  })
})

describe("photoConcerns", () => {
  const placed = new Date("2026-12-15T12:00:00Z")

  it("flags a photo taken well before the order, but allows for camera time zones", () => {
    assert.deepEqual(photoConcerns({ takenAt: new Date(placed.getTime() - TAKEN_BEFORE_ORDER_SLACK_MS - 1), reused: false }, placed), ["taken_before_order"])
    assert.deepEqual(photoConcerns({ takenAt: new Date(placed.getTime() - TAKEN_BEFORE_ORDER_SLACK_MS), reused: false }, placed), [])
    assert.deepEqual(photoConcerns({ takenAt: new Date(placed.getTime() + 60_000), reused: false }, placed), [])
  })

  it("flags a reused photo, and never a photo without a date for that alone", () => {
    assert.deepEqual(photoConcerns({ takenAt: null, reused: true }, placed), ["reused"])
    assert.deepEqual(photoConcerns({ takenAt: null, reused: false }, placed), [])
  })
})
