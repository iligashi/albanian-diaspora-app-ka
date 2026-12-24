"use client"

import { Button } from "@/components/ui/button"
import { assignSupportMessageAction, markSupportMessageAnsweredAction, markSupportMessageDoneAction, reopenSupportMessageAction } from "../actions"
import { OwnerButtons, useRun, type Admin } from "../owner-buttons"

/** Who has an open message, and its next step: answered, then done. */
export function OpenMessageActions({ messageId, ownerId, me, admins, answered }: { messageId: string; ownerId: string | null; me: string; admins: Admin[]; answered: boolean }) {
  const { pending, run } = useRun()

  return (
    <>
      <OwnerButtons ownerId={ownerId} me={me} admins={admins} pending={pending} giveTo={(to) => run(() => assignSupportMessageAction(messageId, ownerId, to))} />
      {!answered && (
        <Button size="sm" disabled={pending} onClick={() => run(() => markSupportMessageAnsweredAction(messageId))}>
          Mark answered
        </Button>
      )}
      <Button variant={answered ? "default" : "outline"} size="sm" disabled={pending} onClick={() => run(() => markSupportMessageDoneAction(messageId))}>
        {answered ? "Mark done" : "Close without a reply"}
      </Button>
    </>
  )
}

export function ReopenButton({ messageId }: { messageId: string }) {
  const { pending, run } = useRun()
  return (
    <Button variant="outline" size="sm" disabled={pending} onClick={() => run(() => reopenSupportMessageAction(messageId))}>
      Reopen
    </Button>
  )
}
