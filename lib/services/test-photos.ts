import sharp from "sharp"

/**
 * Real, small photos for integration tests: uploads are decoded and re-encoded, so
 * a few magic bytes no longer pass. Each seed gives a different picture, so photos
 * from different tests never look like a reused photo.
 */
export async function testPhoto(seed: number, options: { format?: "jpeg" | "png"; exif?: Record<string, Record<string, string>>; name?: string } = {}) {
  // A few random blocks, blown up smoothly: shapes and gradients like a real photo,
  // which pure per-pixel noise isn't (shrinking noise gives a different picture).
  const size = 6
  const pixels = Buffer.alloc(size * size * 3)
  let state = (seed * 2654435761) >>> 0 || 1
  for (let i = 0; i < pixels.length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0
    pixels[i] = state >>> 24
  }
  const smooth = await sharp(pixels, { raw: { width: size, height: size, channels: 3 } }).resize(64, 64, { kernel: "cubic" }).raw().toBuffer()
  let image = sharp(smooth, { raw: { width: 64, height: 64, channels: 3 } })
  if (options.exif) image = image.withExif(options.exif)
  const bytes = await (options.format === "png" ? image.png() : image.jpeg()).toBuffer()
  return new File([new Uint8Array(bytes)], options.name ?? (options.format === "png" ? "photo.png" : "photo.jpg"))
}
