import { jwtVerify, SignJWT } from "jose"
import type { Role } from "../models"

/**
 * Session token helpers. Edge-safe (no Node APIs) so middleware can use them.
 */

export const SESSION_COOKIE = "dc_session"
export const SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7

export type SessionPayload = {
  sub: string
  /** The server-side session record (lib/services/sessions.ts). Pages and actions check it is still open. */
  sid: string
  role: Role
  name: string
}

function secretKey() {
  const secret = process.env.SESSION_SECRET
  if (!secret || secret.length < 32) throw new Error("SESSION_SECRET must be set to at least 32 characters.")
  return new TextEncoder().encode(secret)
}

export async function signSession(payload: SessionPayload) {
  return new SignJWT({ sid: payload.sid, role: payload.role, name: payload.name })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(payload.sub)
    .setIssuedAt()
    .setExpirationTime(`${SESSION_MAX_AGE_SECONDS}s`)
    .sign(secretKey())
}

export async function verifySession(token: string | undefined): Promise<SessionPayload | null> {
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, secretKey(), { algorithms: ["HS256"] })
    // Tokens from before sessions were recorded have no sid: they no longer sign anyone in.
    if (!payload.sub || typeof payload.role !== "string" || typeof payload.sid !== "string") return null
    return { sub: payload.sub, sid: payload.sid, role: payload.role as Role, name: String(payload.name ?? "") }
  } catch {
    return null
  }
}

/** Holds a sign-in that passed the password and waits for a two-step code (/login/verify). */
export const MFA_CHALLENGE_COOKIE = "dc_mfa"
export const MFA_CHALLENGE_SECONDS = 5 * 60
const MFA_AUDIENCE = "mfa-challenge"

export async function signMfaChallenge(userId: string) {
  return new SignJWT({})
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setAudience(MFA_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${MFA_CHALLENGE_SECONDS}s`)
    .sign(secretKey())
}

/** The user a challenge is for. It has no `sid`, so it never passes as a session. */
export async function verifyMfaChallenge(token: string | undefined): Promise<string | null> {
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, secretKey(), { algorithms: ["HS256"], audience: MFA_AUDIENCE })
    return payload.sub ?? null
  } catch {
    return null
  }
}

/** Remembers which account last signed in on this browser, for the sign-in limits (app/(auth)/actions.ts). */
export const DEVICE_COOKIE = "dc_device"
export const DEVICE_MAX_AGE_SECONDS = 180 * 24 * 60 * 60
const DEVICE_AUDIENCE = "known-device"

export async function signDevice(userId: string) {
  return new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject(userId).setAudience(DEVICE_AUDIENCE).setIssuedAt().setExpirationTime(`${DEVICE_MAX_AGE_SECONDS}s`).sign(secretKey())
}

/** Whose browser this is. It has no `sid`, so it never passes as a session, and its audience keeps it from passing as a two-step challenge. */
export async function verifyDevice(token: string | undefined): Promise<string | null> {
  if (!token) return null
  try {
    const { payload } = await jwtVerify(token, secretKey(), { algorithms: ["HS256"], audience: DEVICE_AUDIENCE })
    return payload.sub ?? null
  } catch {
    return null
  }
}

export function homeFor(role: Role) {
  if (role === "admin") return "/admin"
  if (role === "vendor") return "/vendor"
  return "/dashboard"
}
