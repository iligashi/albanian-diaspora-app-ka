import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, randomInt } from "node:crypto"

/**
 * Keeps two-step sign-in secrets out of reach of a database leak: authenticator secrets are
 * encrypted (AES-256-GCM) and recovery codes stored as keyed hashes (HMAC-SHA256), with keys
 * derived from MFA_KEY, or from SESSION_SECRET while MFA_KEY isn't set. Each stored value
 * names the key it was made with ("m" or "s"), so setting MFA_KEY later keeps old values working.
 */

type KeyId = "m" | "s"

function base(keyId: KeyId) {
  const value = keyId === "m" ? process.env.MFA_KEY : process.env.SESSION_SECRET
  if (!value || value.length < 32) throw new Error(keyId === "m" ? "MFA_KEY is needed to read this two-step sign-in secret." : "SESSION_SECRET must be set.")
  return value
}
const currentKeyId = (): KeyId => (process.env.MFA_KEY ? "m" : "s")
const derive = (keyId: KeyId, purpose: string) => Buffer.from(hkdfSync("sha256", base(keyId), "diaspora-connect-mfa", purpose, 32))

export function encryptSecret(plain: string) {
  const keyId = currentKeyId()
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", derive(keyId, "totp-secret"), iv)
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
  return ["v1", keyId, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".")
}

export function decryptSecret(stored: string) {
  const [version, keyId, iv, tag, data] = stored.split(".")
  if (version !== "v1" || (keyId !== "m" && keyId !== "s")) throw new Error("Unknown secret format")
  const decipher = createDecipheriv("aes-256-gcm", derive(keyId, "totp-secret"), Buffer.from(iv, "base64url"))
  decipher.setAuthTag(Buffer.from(tag, "base64url"))
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8")
}

/** Recovery codes look like "K7P2M-QX9TR": 10 characters from 31 without look-alikes (0, 1, I, L, O), about 49 bits. */
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
export const RECOVERY_CODE_COUNT = 10

export function newRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  return Array.from({ length: count }, () => {
    const chars = Array.from({ length: 10 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("")
    return `${chars.slice(0, 5)}-${chars.slice(5)}`
  })
}

/** Uppercase, without spaces or dashes, however it was typed. */
export function normalizeRecoveryCode(code: string) {
  return code.toUpperCase().replace(/[\s-]/g, "")
}

/** The stored form of a recovery code, under the current key. */
export function hashRecoveryCode(code: string, keyId: KeyId = currentKeyId()) {
  return `${keyId}:${createHmac("sha256", derive(keyId, "recovery-code")).update(normalizeRecoveryCode(code)).digest("base64url")}`
}

/** Every stored form the code could have (one per key in use), to look it up. */
export function recoveryCodeCandidates(code: string) {
  const ids: KeyId[] = process.env.MFA_KEY ? ["m", "s"] : ["s"]
  return ids.map((id) => hashRecoveryCode(code, id))
}
