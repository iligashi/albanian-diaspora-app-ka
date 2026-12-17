"use server"

import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { clientIp } from "@/lib/auth/client-ip"
import { getCurrentUser } from "@/lib/auth/session"
import { sendSupportMessage } from "@/lib/services/support"
import { signedOutSupportMessageSchema, supportMessageSchema } from "@/lib/validation"

/** Sends a message from the help page. Open to everyone, so it's rate limited per address and account. */
export async function sendSupportMessageAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    // A field people never see: bots fill it in. Answer as if it worked, and keep nothing.
    if (formData.get("website")) return { ok: true, message: "Message sent. We'll reply by email." }
    const user = await getCurrentUser()
    const input = parseForm(user ? supportMessageSchema : signedOutSupportMessageSchema, formData)
    await sendSupportMessage(input, { userId: user?.id, ip: await clientIp() })
    return { ok: true, message: "Message sent. We'll reply by email." }
  })
}
