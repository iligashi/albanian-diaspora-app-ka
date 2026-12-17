import { encode } from "uqr"

/**
 * A QR code as one SVG path, drawn on our own server so the two-step sign-in secret never goes
 * to an outside QR service. Returned as plain data (no markup) for the page to put in an <svg>.
 * Each row's dark modules are merged into runs, which keeps the path short.
 */
export function qrPath(text: string): { size: number; path: string } {
  // A 4-module quiet zone, as the QR spec asks; some phone cameras miss codes without it.
  const { size, data } = encode(text, { ecc: "M", border: 4 })
  let path = ""
  data.forEach((row, y) => {
    let x = 0
    while (x < size) {
      if (!row[x]) {
        x++
        continue
      }
      const start = x
      while (x < size && row[x]) x++
      path += `M${start} ${y}h${x - start}v1h-${x - start}z`
    }
  })
  return { size, path }
}
