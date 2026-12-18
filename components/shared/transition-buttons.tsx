"use client"

import { useState, useTransition } from "react"
import { Loader2 } from "lucide-react"
import { toastResult } from "./action-result"
import { withStepUp } from "./step-up"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { Label } from "@/components/ui/label"
import { MIN_REASON_LENGTH } from "@/lib/domain/workflow"

export type ActionButton = { to: string; label: string; refunds?: boolean; requiresReason?: boolean }

type Result = { ok?: boolean; error?: string; message?: string; stepUp?: boolean }

/**
 * Renders the workflow actions the current user may take. Actions that refund or
 * need a reason open a dialog first: refunds ask for confirmation, and the note is
 * required when the workflow rule says so.
 */
export function TransitionButtons({
  actions,
  run,
  withNote = false,
}: {
  actions: ActionButton[]
  run: (to: string, note?: string) => Promise<Result>
  withNote?: boolean
}) {
  const [pending, startTransition] = useTransition()
  const [confirming, setConfirming] = useState<ActionButton | null>(null)
  const [note, setNote] = useState("")

  if (actions.length === 0) return null

  function execute(action: ActionButton, noteValue?: string) {
    startTransition(async () => {
      const result = await withStepUp(() => run(action.to, noteValue || undefined))
      toastResult(result)
      setConfirming(null)
      setNote("")
    })
  }

  const primary = actions.filter((a) => !a.refunds && !a.requiresReason)
  const withDialog = actions.filter((a) => a.refunds || a.requiresReason)

  return (
    <>
      <div className="flex flex-wrap gap-2">
        {primary.map((a) => (
          <Button key={a.to} disabled={pending} onClick={() => execute(a)}>
            {pending && <Loader2 className="animate-spin" />}
            {a.label}
          </Button>
        ))}
        {withDialog.map((a) => (
          <Button key={a.to} variant="outline" disabled={pending} onClick={() => setConfirming(a)}>
            {a.label}
          </Button>
        ))}
      </div>

      <Dialog open={!!confirming} onOpenChange={(open) => !open && setConfirming(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirming?.label}?</DialogTitle>
            <DialogDescription>
              {confirming?.refunds
                ? "This can't be undone. The customer is refunded in full automatically."
                : "Your reason is kept in the order history and shared with the customer."}
            </DialogDescription>
          </DialogHeader>
          {(withNote || confirming?.requiresReason) && (
            <div className="space-y-1.5">
              <Label htmlFor="transition-note">{confirming?.requiresReason ? "Reason (required, shared with the customer)" : "Reason (shared with the customer)"}</Label>
              <Textarea id="transition-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} rows={3} required={confirming?.requiresReason} />
            </div>
          )}
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirming(null)} disabled={pending}>
              Keep it
            </Button>
            <Button
              variant={confirming?.refunds ? "destructive" : "default"}
              disabled={pending || (!!confirming?.requiresReason && note.trim().length < MIN_REASON_LENGTH)}
              onClick={() => confirming && execute(confirming, note)}
            >
              {pending && <Loader2 className="animate-spin" />}
              {confirming?.label}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
