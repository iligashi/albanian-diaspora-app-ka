"use client"

import { useState, useTransition } from "react"
import { Loader2 } from "lucide-react"
import { toastResult } from "@/components/shared/action-result"
import { withStepUp } from "@/components/shared/step-up"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { MIN_REASON_LENGTH } from "@/lib/domain/workflow"
import { resolveProblemAction, sendGiftToShopAction } from "../actions"

type Step = {
  label: string
  title: string
  description: string
  placeholder: string
  run: (note: string) => ReturnType<typeof resolveProblemAction>
}

/** "Mark handled", and the problem's repair if it has one. Both ask for a note, kept in the audit log. */
export function ProblemActions({ problemKey, sendToShop }: { problemKey: string; sendToShop?: string }) {
  const [pending, startTransition] = useTransition()
  const [open, setOpen] = useState<Step | null>(null)
  const [note, setNote] = useState("")

  const steps: Step[] = [
    ...(sendToShop
      ? [
          {
            label: "Send to the shop",
            title: "Send this gift to the shop?",
            description: "Delivery starts as if the payment had just gone through, and the shop is told about the order. Your note is kept in the order's history.",
            placeholder: "e.g. Checked the charge with the provider; it went through.",
            run: (n: string) => sendGiftToShopAction(sendToShop, n),
          },
        ]
      : []),
    {
      label: "Mark handled",
      title: "Mark this problem handled?",
      description: "It leaves the list. Nothing else changes, so fix the order or the money first. Your note is kept with who marked it.",
      placeholder: "e.g. Refunded the extra charge with the provider.",
      run: (n: string) => resolveProblemAction(problemKey, n),
    },
  ]

  function submit() {
    if (!open) return
    const step = open
    startTransition(async () => {
      const result = await withStepUp(() => step.run(note.trim()))
      toastResult(result)
      if (!result.error && !result.stepUp) {
        setOpen(null)
        setNote("")
      }
    })
  }

  return (
    <>
      <div className="flex flex-wrap gap-2">
        {steps.map((s, i) => (
          <Button key={s.label} size="sm" variant={i === 0 && sendToShop ? "default" : "outline"} disabled={pending} onClick={() => setOpen(s)}>
            {s.label}
          </Button>
        ))}
      </div>
      <Dialog open={!!open} onOpenChange={(o) => !o && !pending && setOpen(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{open?.title}</DialogTitle>
            <DialogDescription>{open?.description}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="problem-note">What you did</Label>
            <Textarea id="problem-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder={open?.placeholder} />
          </div>
          <DialogFooter>
            <Button variant="outline" disabled={pending} onClick={() => setOpen(null)}>
              Back
            </Button>
            <Button disabled={pending || note.trim().length < MIN_REASON_LENGTH} onClick={submit}>
              {pending && <Loader2 className="animate-spin" />}
              {open?.label}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
