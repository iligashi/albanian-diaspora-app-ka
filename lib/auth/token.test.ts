import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { SignJWT } from "jose"
import { signSession, verifySession } from "./token"

// Read when a token is signed or checked, not on import.
process.env.SESSION_SECRET ??= "unit-test-session-secret-unit-test-session-secret"

describe("session tokens", () => {
  it("carry the session id", async () => {
    const token = await signSession({ sub: "u1", sid: "s1", role: "customer", name: "A B" })
    assert.deepEqual(await verifySession(token), { sub: "u1", sid: "s1", role: "customer", name: "A B" })
  })

  it("from before sessions were recorded (no sid) sign nobody in", async () => {
    const old = await new SignJWT({ role: "admin", name: "Old" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("u1")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode(process.env.SESSION_SECRET))
    assert.equal(await verifySession(old), null)
  })
})
