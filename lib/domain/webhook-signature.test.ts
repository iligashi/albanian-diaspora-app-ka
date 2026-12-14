import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { randomBytes } from "node:crypto"
import { signatureHeader, signWebhook, verifyWebhookSignature } from "./webhook-signature"

// Made per run: a literal would look like a leaked key to the secret scan.
const secret = randomBytes(32).toString("hex")
const body = '{"id":"evt_1","type":"charge.succeeded"}'
const now = new Date("2026-12-14T12:00:00Z")
const t = Math.floor(now.getTime() / 1000)

const check = (header: string | null, rawBody = body, at = now) => verifyWebhookSignature({ secret, header, rawBody, now: at })

describe("verifyWebhookSignature", () => {
  it("accepts a signature over the exact body and timestamp", () => {
    assert.deepEqual(check(signatureHeader(secret, t, body)), { ok: true })
  })

  it("refuses a body changed by even one byte", () => {
    assert.deepEqual(check(signatureHeader(secret, t, body), body.replace("evt_1", "evt_2")), { ok: false, reason: "mismatch" })
    assert.deepEqual(check(signatureHeader(secret, t, body), `${body} `), { ok: false, reason: "mismatch" })
  })

  it("refuses another secret's signature", () => {
    assert.deepEqual(check(signatureHeader(`${secret}x`, t, body)), { ok: false, reason: "mismatch" })
  })

  it("refuses a request replayed outside the time window, either way", () => {
    assert.deepEqual(check(signatureHeader(secret, t - 301, body)), { ok: false, reason: "expired" })
    assert.deepEqual(check(signatureHeader(secret, t + 301, body)), { ok: false, reason: "expired" })
    assert.deepEqual(check(signatureHeader(secret, t - 299, body)), { ok: true })
  })

  it("can't be fooled by moving the timestamp: it is part of what's signed", () => {
    const sig = signWebhook(secret, t - 1000, body)
    assert.deepEqual(check(`t=${t},v1=${sig}`), { ok: false, reason: "mismatch" })
  })

  it("accepts any of several signatures, for secret rotation", () => {
    assert.deepEqual(check(`t=${t},v1=${"0".repeat(64)},v1=${signWebhook(secret, t, body)}`), { ok: true })
  })

  it("refuses missing and malformed headers", () => {
    assert.deepEqual(check(null), { ok: false, reason: "missing" })
    assert.deepEqual(check(""), { ok: false, reason: "missing" })
    assert.deepEqual(check(`v1=${signWebhook(secret, t, body)}`), { ok: false, reason: "malformed" })
    assert.deepEqual(check(`t=${t},v1=abc`), { ok: false, reason: "malformed" })
    assert.deepEqual(check(`t=soon,v1=${signWebhook(secret, t, body)}`), { ok: false, reason: "malformed" })
  })
})
