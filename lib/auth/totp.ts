import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"

/**
 * Time-based one-time passwords (RFC 6238, the codes authenticator apps show): HMAC-SHA1,
 * 6 digits, 30-second steps. Written out here rather than pulled in as a dependency; it is
 * short and checked against the RFC's test vectors (totp.test.ts).
 */

export const TOTP_DIGITS = 6
export const TOTP_STEP_SECONDS = 30
/** Steps either side of now that are still accepted, for clocks a little off. */
const DRIFT_STEPS = 1

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

export function base32Encode(bytes: Buffer) {
  let bits = 0
  let value = 0
  let out = ""
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(text: string) {
  const clean = text.replace(/[\s=-]/g, "").toUpperCase()
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of clean) {
    const index = ALPHABET.indexOf(char)
    if (index < 0) throw new Error("Not base32")
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** A new shared secret: 20 random bytes (160 bits, as RFC 4226 recommends), base32 for typing into an app. */
export function newTotpSecret() {
  return base32Encode(randomBytes(20))
}

export function hotp(secret: Buffer, counter: number, digits = TOTP_DIGITS) {
  const message = Buffer.alloc(8)
  message.writeBigUInt64BE(BigInt(counter))
  const mac = createHmac("sha1", secret).update(message).digest()
  const offset = mac[mac.length - 1] & 0x0f
  const binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3]
  return String(binary % 10 ** digits).padStart(digits, "0")
}

export const totpStep = (at: Date) => Math.floor(at.getTime() / 1000 / TOTP_STEP_SECONDS)

/**
 * The step `code` is valid for, within the drift allowed around `at`, or null. Steps at or
 * before `usedStep` are refused, so a code can't be used twice (RFC 6238 §5.2).
 */
export function matchTotp(secretBase32: string, code: string, at: Date, usedStep = -1): number | null {
  if (!/^\d{6}$/.test(code)) return null
  const secret = base32Decode(secretBase32)
  const now = totpStep(at)
  let matched: number | null = null
  // Check every candidate step, so timing doesn't reveal which one matched.
  for (let step = now - DRIFT_STEPS; step <= now + DRIFT_STEPS; step++) {
    const same = timingSafeEqual(Buffer.from(hotp(secret, step)), Buffer.from(code))
    if (same && step > usedStep && matched === null) matched = step
  }
  return matched
}

/** The link authenticator apps understand (tapping it on a phone adds the account). */
export function otpauthUri(issuer: string, account: string, secretBase32: string) {
  const label = encodeURIComponent(`${issuer}:${account}`)
  const params = new URLSearchParams({ secret: secretBase32, issuer, algorithm: "SHA1", digits: String(TOTP_DIGITS), period: String(TOTP_STEP_SECONDS) })
  return `otpauth://totp/${label}?${params}`
}
