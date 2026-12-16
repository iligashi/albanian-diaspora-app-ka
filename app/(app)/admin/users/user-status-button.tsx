"use client"

import { useTransition } from "react"
import { toastResult } from "@/components/shared/action-result"
import { Button } from "@/components/ui/button"
import { resetMfaAction, setUserStatusAction, signOutEverywhereAction } from "../actions"

export function UserStatusButton({ userId, status }: { userId: string; status: "active" | "disabled" }) {
  const [pending, startTransition] = useTransition()
  const next = status === "active" ? "disabled" : "active"
  return (
    <Button
      variant={status === "active" ? "ghost" : "outline"}
      size="sm"
      disabled={pending}
      className={status === "active" ? "text-muted-foreground hover:text-destructive" : undefined}
      onClick={() =>
        startTransition(async () => {
          toastResult(await setUserStatusAction(userId, next))
        })
      }
    >
      {status === "active" ? "Disable" : "Enable"}
    </Button>
  )
}

export function SignOutEverywhereButton({ userId }: { userId: string }) {
  const [pending, startTransition] = useTransition()
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled={pending}
      className="text-muted-foreground"
      onClick={() =>
        startTransition(async () => {
          toastResult(await signOutEverywhereAction(userId))
        })
      }
    >
      Sign out everywhere
    </Button>
  )
}

export function ResetMfaButton({ userId }: { userId: string }) {
  const [pending, startTransition] = useTransition()
  return (
    <Button
      variant="ghost"
      size="sm"
      disabled={pending}
      className="text-muted-foreground"
      onClick={() => {
        if (!window.confirm("Turn off their two-step sign-in? Only do this after checking it's really them, e.g. on a call.")) return
        startTransition(async () => toastResult(await resetMfaAction(userId)))
      }}
    >
      Reset two-step
    </Button>
  )
}
