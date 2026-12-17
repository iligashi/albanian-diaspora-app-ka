"use client"

import { useTransition } from "react"
import { toastResult } from "@/components/shared/action-result"
import { Button } from "@/components/ui/button"
import { markSupportMessageDoneAction } from "../actions"

export function DoneButton({ messageId }: { messageId: string }) {
  const [pending, startTransition] = useTransition()
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          toastResult(await markSupportMessageDoneAction(messageId))
        })
      }
    >
      Mark done
    </Button>
  )
}
