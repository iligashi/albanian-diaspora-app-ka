"use client"

import { useTransition } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { setUserStatusAction, signOutEverywhereAction } from "../actions"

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
          const res = await setUserStatusAction(userId, next)
          if (res.error) toast.error(res.error)
          else toast.success(res.message)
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
          const res = await signOutEverywhereAction(userId)
          if (res.error) toast.error(res.error)
          else toast.success(res.message)
        })
      }
    >
      Sign out everywhere
    </Button>
  )
}
