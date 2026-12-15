"use client"

import { useTransition } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { endOtherSessionsAction, endSessionAction } from "../account-actions"

function useAction() {
  const [pending, startTransition] = useTransition()
  const run = (action: () => Promise<{ error?: string; message?: string }>) =>
    startTransition(async () => {
      const res = await action()
      if (res.error) toast.error(res.error)
      else if (res.message) toast.success(res.message)
    })
  return [pending, run] as const
}

export function EndSessionButton({ sessionId }: { sessionId: string }) {
  const [pending, run] = useAction()
  return (
    <Button variant="ghost" size="sm" disabled={pending} className="text-muted-foreground hover:text-destructive" onClick={() => run(() => endSessionAction(sessionId))}>
      Sign out
    </Button>
  )
}

export function EndOtherSessionsButton() {
  const [pending, run] = useAction()
  return (
    <Button variant="outline" size="sm" disabled={pending} onClick={() => run(endOtherSessionsAction)}>
      Sign out everywhere else
    </Button>
  )
}
