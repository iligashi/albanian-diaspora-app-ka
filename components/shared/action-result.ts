"use client"

import { toast } from "sonner"

type Result = { error?: string; message?: string; stepUp?: boolean }

/** Where to confirm it's you (step-up, DC-013), coming back to this page after. */
export function confirmHref() {
  return `/confirm?next=${encodeURIComponent(window.location.pathname + window.location.search)}`
}

/**
 * Shows an action's outcome as a toast. When the action needs a fresh two-step code, the toast
 * offers to enter one; the person then comes back here and tries again.
 */
export function toastResult(result: Result, success = "Updated") {
  if (result.stepUp) {
    toast.error(result.error, { action: { label: "Enter code", onClick: () => window.location.assign(confirmHref()) }, duration: 15_000 })
  } else if (result.error) {
    toast.error(result.error)
  } else {
    toast.success(result.message ?? success)
  }
}
