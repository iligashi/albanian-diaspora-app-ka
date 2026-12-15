import { afterEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { decryptSecret, encryptSecret, hashRecoveryCode, newRecoveryCodes, recoveryCodeCandidates } from "./mfa-crypto"

process.env.SESSION_SECRET ??= "unit-test-session-secret-unit-test-session-secret"
const MFA_KEY = "unit-test-mfa-key-unit-test-mfa-key-0123"

afterEach(() => {
  delete process.env.MFA_KEY
})

describe("mfa secrets", () => {
  it("encrypt and decrypt, with a fresh nonce each time", () => {
    const a = encryptSecret("JBSWY3DPEHPK3PXP")
    const b = encryptSecret("JBSWY3DPEHPK3PXP")
    assert.notEqual(a, b)
    assert.ok(!a.includes("JBSWY3DPEHPK3PXP"))
    assert.equal(decryptSecret(a), "JBSWY3DPEHPK3PXP")
  })

  it("refuse a tampered value", () => {
    const parts = encryptSecret("JBSWY3DPEHPK3PXP").split(".")
    parts[4] = Buffer.from("tampered!").toString("base64url")
    assert.throws(() => decryptSecret(parts.join(".")))
  })

  it("made before MFA_KEY was set still decrypt after", () => {
    const old = encryptSecret("OLDSECRET")
    assert.match(old, /^v1\.s\./)
    process.env.MFA_KEY = MFA_KEY
    const fresh = encryptSecret("NEWSECRET")
    assert.match(fresh, /^v1\.m\./)
    assert.equal(decryptSecret(old), "OLDSECRET")
    assert.equal(decryptSecret(fresh), "NEWSECRET")
  })
})

describe("recovery codes", () => {
  it("are ten distinct codes in the XXXXX-XXXXX form", () => {
    const codes = newRecoveryCodes()
    assert.equal(new Set(codes).size, 10)
    for (const c of codes) assert.match(c, /^[2-9A-HJKMNP-Z]{5}-[2-9A-HJKMNP-Z]{5}$/)
  })

  it("hash the same however they are typed, and differently per key", () => {
    assert.equal(hashRecoveryCode("ab2cd-ef3gh"), hashRecoveryCode("AB2CDEF3GH "))
    const before = hashRecoveryCode("AB2CD-EF3GH")
    process.env.MFA_KEY = MFA_KEY
    assert.notEqual(hashRecoveryCode("AB2CD-EF3GH"), before)
    assert.ok(recoveryCodeCandidates("AB2CD-EF3GH").includes(before), "codes made before MFA_KEY are still found")
  })
})
