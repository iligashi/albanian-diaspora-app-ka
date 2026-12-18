"use client"

import { useTransition } from "react"
import { Repeat } from "lucide-react"
import { toastResult } from "@/components/shared/action-result"
import { withStepUp } from "@/components/shared/step-up"
import { Button } from "@/components/ui/button"
import { runPlansAction } from "./actions"

/** Runs due recurring plans and birthday reminders now. In production a daily cron calls /api/cron/daily. */
export function RunPlansButton() {
  const [pending, start] = useTransition()
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      onClick={() =>
        start(async () => {
          toastResult(await withStepUp(() => runPlansAction()))
        })
      }
    >
      <Repeat /> {pending ? "Running…" : "Run due plans now"}
    </Button>
  )
}
