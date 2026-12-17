import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { encode } from "uqr"
import { qrPath } from "./qr"

/** Reads the path back into a grid of dark modules. */
function grid(size: number, path: string) {
  const dark = Array.from({ length: size }, () => Array<boolean>(size).fill(false))
  for (const [, x, y, run] of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-\3z/g)) {
    for (let i = 0; i < Number(run); i++) dark[Number(y)][Number(x) + i] = true
  }
  return dark
}

const URI = "otpauth://totp/DiasporaConnect%3Aana%40example.com?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=DiasporaConnect"

describe("qrPath", () => {
  it("draws exactly the code's dark modules, and nothing but runs", () => {
    const { size, path } = qrPath(URI)
    assert.match(path, /^(M\d+ \d+h\d+v1h-\d+z)+$/)
    assert.deepEqual(grid(size, path), encode(URI, { ecc: "M", border: 4 }).data)
  })

  it("leaves a 4-module quiet zone and puts the finder pattern inside it", () => {
    const { size, path } = qrPath(URI)
    const dark = grid(size, path)
    for (let i = 0; i < size; i++) {
      for (const edge of [0, 1, 2, 3, size - 4, size - 3, size - 2, size - 1]) {
        assert.equal(dark[edge][i] || dark[i][edge], false, `quiet zone at ${edge},${i}`)
      }
    }
    assert.ok(path.startsWith("M4 4h7v1h-7z"), "top-left finder pattern starts at 4,4")
  })
})
