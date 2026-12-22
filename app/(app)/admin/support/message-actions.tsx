"use client"

import { useTransition } from "react"
import { ChevronDown } from "lucide-react"
import { toastResult } from "@/components/shared/action-result"
import { withStepUp } from "@/components/shared/step-up"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import type { ActionState } from "@/lib/actions"
import { assignSupportMessageAction, markSupportMessageAnsweredAction, markSupportMessageDoneAction, reopenSupportMessageAction } from "../actions"

type Admin = { id: string; name: string }

function useRun() {
  const [pending, startTransition] = useTransition()
  const run = (action: () => Promise<ActionState>) =>
    startTransition(async () => {
      toastResult(await withStepUp(action))
    })
  return { pending, run }
}

/** Who has an open message, and its next step: answered, then done. */
export function OpenMessageActions({ messageId, ownerId, me, admins, answered }: { messageId: string; ownerId: string | null; me: string; admins: Admin[]; answered: boolean }) {
  const { pending, run } = useRun()
  const giveTo = (to: string | null) => run(() => assignSupportMessageAction(messageId, ownerId, to))
  const others = admins.filter((a) => a.id !== me && a.id !== ownerId)

  return (
    <>
      {ownerId !== me && (
        <Button variant="outline" size="sm" disabled={pending} onClick={() => giveTo(me)}>
          Take it
        </Button>
      )}
      {(others.length > 0 || ownerId) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" disabled={pending}>
              Give to <ChevronDown />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {others.map((a) => (
              <DropdownMenuItem key={a.id} onSelect={() => giveTo(a.id)}>
                {a.name}
              </DropdownMenuItem>
            ))}
            {ownerId && <DropdownMenuItem onSelect={() => giveTo(null)}>Nobody</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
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
