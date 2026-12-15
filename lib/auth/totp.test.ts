import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { base32Decode, base32Encode, hotp, matchTotp, newTotpSecret, otpauthUri, totpStep } from "./totp"

// RFC 6238 appendix B, SHA-1 secret, 8 digits.
const RFC_SECRET = Buffer.from("12345678901234567890")
const RFC: Array<[number, string]> = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
  [20000000000, "65353130"],
]

describe("totp", () => {
  it("matches the RFC 6238 test vectors", () => {
    for (const [seconds, code] of RFC) assert.equal(hotp(RFC_SECRET, totpStep(new Date(seconds * 1000)), 8), code)
  })

  it("round-trips base32", () => {
    assert.equal(base32Encode(RFC_SECRET), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ")
    assert.deepEqual(base32Decode("gezd gnbv-gy3t qojq gezd gnbv gy3t qojq"), RFC_SECRET)
    const secret = newTotpSecret()
    assert.equal(secret.length, 32)
    assert.equal(base32Decode(secret).length, 20)
  })

  it("accepts the current code and one step either side, nothing further", () => {
    const secret = base32Encode(RFC_SECRET)
    const at = new Date(1234567890 * 1000)
    const step = totpStep(at)
    const code = (s: number) => hotp(RFC_SECRET, s)
    assert.equal(matchTotp(secret, code(step), at), step)
    assert.equal(matchTotp(secret, code(step - 1), at), step - 1)
    assert.equal(matchTotp(secret, code(step + 1), at), step + 1)
    assert.equal(matchTotp(secret, code(step - 2), at), null)
    assert.equal(matchTotp(secret, code(step + 2), at), null)
  })

  it("refuses a code already used, and malformed codes", () => {
    const secret = base32Encode(RFC_SECRET)
    const at = new Date(1234567890 * 1000)
    const step = totpStep(at)
    assert.equal(matchTotp(secret, hotp(RFC_SECRET, step), at, step), null)
    assert.equal(matchTotp(secret, hotp(RFC_SECRET, step - 1), at, step - 1 - 0), null)
    assert.equal(matchTotp(secret, "12345", at), null)
    assert.equal(matchTotp(secret, "12345a", at), null)
  })

  it("builds an otpauth link", () => {
    const uri = otpauthUri("DiasporaConnect", "a@b.test", "ABC")
    assert.equal(uri, "otpauth://totp/DiasporaConnect%3Aa%40b.test?secret=ABC&issuer=DiasporaConnect&algorithm=SHA1&digits=6&period=30")
  })
})
