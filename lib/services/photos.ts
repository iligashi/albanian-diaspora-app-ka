import "server-only"
import sharp from "sharp"
import { differenceHash, exifTakenAt } from "../domain/photo-checks"
import { AppError } from "./core"

/** Larger than any phone camera; stops a small file that decodes to a huge image. */
const MAX_INPUT_PIXELS = 50_000_000
const MAX_SIDE = 2560

export type CleanPhoto = { buffer: Buffer; contentType: "image/jpeg"; takenAt: Date | null; hash: string }

/**
 * Re-encodes an uploaded photo as a new JPEG (task 26, threat V5 and privacy):
 * - Nothing from the original file survives but its pixels: no EXIF (so no GPS
 *   position of the recipient's home), no camera serial, no comments, no trailing data.
 * - The picture is turned upright first, since the orientation tag goes with the EXIF.
 * - The capture date is read before it is dropped, for the checks in photo-checks.ts.
 */
export async function cleanPhoto(input: Buffer): Promise<CleanPhoto> {
  try {
    const image = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" })
    const { exif } = await image.metadata()
    const buffer = await image
      .rotate()
      .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer()
    const grey = await sharp(buffer).greyscale().resize(9, 8, { fit: "fill" }).raw().toBuffer()
    return { buffer, contentType: "image/jpeg", takenAt: exifTakenAt(exif), hash: differenceHash(grey) }
  } catch (error) {
    console.warn("[photos] couldn't re-encode an upload", error instanceof Error ? error.message : error)
    throw new AppError("That photo couldn't be read. Try another one, or take it again.")
  }
}
