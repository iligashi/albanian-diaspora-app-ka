import { createHmac, timingSafeEqual } from "node:crypto"

/**
 * Signed webhooks (roadmap §5.3): the provider signs `${timestamp}.${rawBody}` with a
 * shared secret (HMAC-SHA256) and sends `t=<unix seconds>,v1=<hex>` in a header.
 * The signature covers the exact bytes received, so the body is checked before it is
 * parsed, and the timestamp limits how long a captured request can be replayed.
 * Several `v1` values may be sent while a secret is being rotated.
 */
export const SIGNATURE_TOLERANCE_SECONDS = 5 * 60

export type SignatureCheck = { ok: true } | { ok: false; reason: "missing" | "malformed" | "expired" | "mismatch" }

export function signWebhook(secret: string, timestamp: number, rawBody: string) {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")
}

/** The header value a provider would send; for tests and local tooling. */
export function signatureHeader(secret: string, timestamp: number, rawBody: string) {
  return `t=${timestamp},v1=${signWebhook(secret, timestamp, rawBody)}`
}

export function verifyWebhookSignature(input: { secret: string; header: string | null; rawBody: string; now?: Date; toleranceSeconds?: number }): SignatureCheck {
  if (!input.header) return { ok: false, reason: "missing" }
  let timestamp: number | undefined
  const signatures: string[] = []
  for (const part of input.header.split(",")) {
    const [key, value] = part.trim().split("=", 2)
    if (key === "t" && /^\d{1,12}$/.test(value ?? "")) timestamp = Number(value)
    else if (key === "v1" && /^[a-f0-9]{64}$/.test(value ?? "")) signatures.push(value)
  }
  if (timestamp === undefined || signatures.length === 0) return { ok: false, reason: "malformed" }

  const now = Math.floor((input.now ?? new Date()).getTime() / 1000)
  if (Math.abs(now - timestamp) > (input.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS)) return { ok: false, reason: "expired" }

  const expected = Buffer.from(signWebhook(input.secret, timestamp, input.rawBody), "hex")
  const matches = signatures.some((s) => timingSafeEqual(Buffer.from(s, "hex"), expected))
  return matches ? { ok: true } : { ok: false, reason: "mismatch" }
}
