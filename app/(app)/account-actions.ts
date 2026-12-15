"use server"

import { revalidatePath } from "next/cache"
import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { hashPassword, verifyPassword } from "@/lib/auth/password"
import { requireUser } from "@/lib/auth/session"
import { Notification, User } from "@/lib/models"
import { AppError } from "@/lib/services/core"
import { endOwnSession, endUserSessions } from "@/lib/services/sessions"
import { idSchema } from "@/lib/validation"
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
