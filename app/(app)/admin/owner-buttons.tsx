"use client"

import { useTransition } from "react"
import { ChevronDown } from "lucide-react"
import { toastResult } from "@/components/shared/action-result"
import { withStepUp } from "@/components/shared/step-up"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import type { ActionState } from "@/lib/actions"
import { assignGiftOrderAction } from "./actions"

export type Admin = { id: string; name: string }

/** Runs an admin action, asking for a fresh sign-in code first if it needs one, and shows its result. */
export function useRun() {
  const [pending, startTransition] = useTransition()
  const run = (action: () => Promise<ActionState>) =>
    startTransition(async () => {
      toastResult(await withStepUp(action))
    })
  return { pending, run }
}

/** Take a piece of support work, give it to another admin, or to nobody. */
export function OwnerButtons({ ownerId, me, admins, pending, giveTo }: { ownerId: string | null; me: string; admins: Admin[]; pending: boolean; giveTo: (to: string | null) => void }) {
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
    </>
  )
}

/** The same for a gift order. */
export function OrderOwnerButtons({ orderId, ownerId, me, admins }: { orderId: string; ownerId: string | null; me: string; admins: Admin[] }) {
  const { pending, run } = useRun()
  return <OwnerButtons ownerId={ownerId} me={me} admins={admins} pending={pending} giveTo={(to) => run(() => assignGiftOrderAction(orderId, ownerId, to))} />
}
