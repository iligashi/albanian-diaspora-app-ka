"use server"

import { revalidatePath } from "next/cache"
import { redirect } from "next/navigation"
import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { hashPassword, verifyPassword } from "@/lib/auth/password"
import { safeRedirectPath } from "@/lib/auth/redirect"
import { requireUser } from "@/lib/auth/session"
import { enforceRateLimit } from "@/lib/rate-limit"
import { Notification, User } from "@/lib/models"
import { AppError } from "@/lib/services/core"
import { beginMfaSetup, confirmIdentity, confirmMfaSetup, disableMfa, regenerateRecoveryCodes } from "@/lib/services/mfa"
import { endOwnSession, endUserSessions } from "@/lib/services/sessions"
import { idSchema, mfaCodeSchema } from "@/lib/validation"
import { changePasswordSchema, profileSchema } from "@/lib/validation"

export async function updateProfileAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser()
    const input = parseForm(profileSchema, formData)
    await User.updateOne({ _id: user.id }, { $set: input })
    revalidatePath("/", "layout")
    return { ok: true, message: "Profile updated" }
  })
}

export async function changePasswordAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser()
    const input = parseForm(changePasswordSchema, formData)
    // Someone holding a signed-in browser mustn't be able to guess the password from here.
    await enforceRateLimit(`password-change:${user.id}`, 5, 15 * 60 * 1000, (minutes) => `Too many tries. Wait ${minutes} minutes and try again.`)
    const record = await User.findById(user.id).select("+passwordHash")
    if (!record || !(await verifyPassword(input.currentPassword, record.passwordHash))) {
      throw new AppError("Your current password is incorrect.")
    }
    record.passwordHash = await hashPassword(input.newPassword)
    await record.save()
    // Whoever knew the old password is signed out; this browser stays signed in.
    const ended = await endUserSessions(user.id, "password_changed", { keep: user.sessionId })
    revalidatePath("/settings")
    return { ok: true, message: ended ? "Password changed. You've been signed out on your other devices." : "Password changed" }
  })
}

/** Signs out one of your other browsers from Settings. */
export async function endSessionAction(sessionId: string): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser()
    const id = idSchema.parse(sessionId)
    if (id === user.sessionId) throw new AppError("That's this browser. Use Sign out instead.")
    await endOwnSession(user.id, id)
    revalidatePath("/settings")
    return { ok: true, message: "Signed out on that device." }
  })
}

export async function endOtherSessionsAction(): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser()
    const ended = await endUserSessions(user.id, "signed_out_elsewhere", { keep: user.sessionId })
    revalidatePath("/settings")
    return { ok: true, message: ended ? `Signed out on ${ended} other ${ended === 1 ? "device" : "devices"}.` : "You weren't signed in anywhere else." }
  })
}

export async function markAllNotificationsReadAction(): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser()
    await Notification.updateMany({ user: user.id, readAt: null }, { $set: { readAt: new Date() } })
    revalidatePath("/", "layout")
  })
}

// ---------------------------------------------------------------- two-step sign-in (DC-013)

type SetupState = ActionState & { secret?: string; uri?: string; qr?: { size: number; path: string } }
type CodesState = ActionState & { codes?: string[] }

/** Starts setting up two-step sign-in: the secret to add to an authenticator app. */
export async function beginMfaSetupAction(): Promise<SetupState> {
  return runAction<SetupState>(async () => {
    const user = await requireUser()
    return { ok: true, ...(await beginMfaSetup(user.id)) }
  })
}

/** Confirms the setup with a code from the app; returns the recovery codes, shown once. */
export async function confirmMfaSetupAction(_: CodesState, formData: FormData): Promise<CodesState> {
  return runAction<CodesState>(async () => {
    const user = await requireUser()
    const { code } = parseForm(mfaCodeSchema, formData)
    const codes = await confirmMfaSetup(user.id, user.sessionId, code)
    revalidatePath("/settings")
    return { ok: true, codes, message: "Two-step sign-in is on. You've been signed out on your other devices." }
  })
}

export async function regenerateRecoveryCodesAction(_: CodesState, formData: FormData): Promise<CodesState> {
  return runAction<CodesState>(async () => {
    const user = await requireUser()
    const { code } = parseForm(mfaCodeSchema, formData)
    const codes = await regenerateRecoveryCodes(user.id, user.sessionId, code)
    revalidatePath("/settings")
    return { ok: true, codes, message: "New recovery codes made. The old ones no longer work." }
  })
}

export async function disableMfaAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser()
    const { code } = parseForm(mfaCodeSchema, formData)
    await disableMfa(user.id, code)
    revalidatePath("/settings")
    return { ok: true, message: "Two-step sign-in is off." }
  })
}

/**
 * Step-up: a code to confirm sensitive actions for the next few minutes, then back to where
 * they were (/confirm). With `stay` set, the prompt on the page itself asked
 * (components/shared/step-up.tsx): it gets `ok` back and runs the action again.
 */
export async function confirmIdentityAction(_: ActionState, formData: FormData): Promise<ActionState> {
  let destination = "/"
  const result = await runAction(async () => {
    const user = await requireUser()
    const { code } = parseForm(mfaCodeSchema, formData)
    await confirmIdentity(user.id, user.sessionId, code)
    destination = safeRedirectPath(formData.get("next")) ?? "/"
  })
  if (result.ok && formData.get("stay") !== "1") redirect(destination)
  return result
}
