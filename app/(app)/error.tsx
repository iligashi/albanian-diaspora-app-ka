"use client"

import Link from "next/link"
import { AlertTriangle } from "lucide-react"
import { Button } from "@/components/ui/button"

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="flex flex-col items-center rounded-xl border bg-card px-6 py-16 text-center">
      <AlertTriangle className="size-8 text-destructive" />
      <h2 className="mt-4 font-semibold">This page didn&apos;t load</h2>
      <p className="mt-1 max-w-sm text-sm text-muted-foreground">Something went wrong on our side. Your data is safe. Try again in a moment.</p>
      {error.digest && (
        <p className="mt-3 text-xs text-muted-foreground">
          If it keeps happening,{" "}
          <Link href={`/help?ref=${encodeURIComponent(error.digest)}#contact`} className="font-medium text-primary hover:underline">
            tell support
          </Link>{" "}
          this reference: <span className="font-mono select-all">{error.digest}</span>
        </p>
      )}
      <Button className="mt-6" onClick={reset}>
        Try again
      </Button>
    </div>
  )
}
