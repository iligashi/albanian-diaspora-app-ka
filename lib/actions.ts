import "server-only"
import { headers } from "next/headers"
import { unstable_rethrow } from "next/navigation"
import { ZodError, type z } from "zod"
import { TransitionError, type TransitionErrorCode } from "./domain/workflow"
import { connectDB } from "./db"
import { log, newRef, withLogContext } from "./log"
import { AppError, ConflictError, StepUpRequired } from "./services/core"

export type ActionState = {
  ok?: boolean
  message?: string
  error?: string
  /** Stable reason a status change was refused (see TRANSITION_ERROR_CODES), for clients that act on it. */
  code?: TransitionErrorCode
  /** The action needs a fresh two-step code: the client offers /confirm, then the person tries again. */
  stepUp?: boolean
  fieldErrors?: Record<string, string>
  /** Echo of submitted values so forms keep their input after a validation error. */
  values?: Record<string, string>
  /** For an unexpected error: the reference its log lines carry, to quote to support. */
  ref?: string
}

/**
 * A form to fix. An AppError, so anything that records failures (the audit log) names
 * the fields instead of calling it an unexpected error.
 */
export class ValidationFailed extends AppError {
  constructor(
    public fieldErrors: Record<string, string>,
    public values: Record<string, string>,
  ) {
    super(`Some fields need fixing: ${Object.keys(fieldErrors).join(", ")}`)
  }
}

/** Parses FormData with a zod schema. Multi-value fields (checkbox groups) are passed as arrays. */
export function parseForm<S extends z.ZodTypeAny>(schema: S, formData: FormData, arrays: string[] = []): z.infer<S> {
  const raw: Record<string, unknown> = {}
  const values: Record<string, string> = {}
  for (const key of new Set(formData.keys())) {
    if (key.startsWith("$ACTION")) continue
    if (arrays.includes(key)) {
      raw[key] = formData.getAll(key).map(String)
    } else {
      const entry = formData.get(key)
      if (entry instanceof File) continue // files are read separately by the action
      const value = String(entry ?? "")
      raw[key] = value
      if (!/password/i.test(key)) values[key] = value
    }
  }
  for (const key of arrays) raw[key] ??= []
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {}
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "form")
      fieldErrors[key] ??= issue.message
    }
    throw new ValidationFailed(fieldErrors, values)
  }
  return parsed.data
}

/** Vercel's id for this request, so our log lines can be matched to its request log. */
async function platformRequestId() {
  try {
    return (await headers()).get("x-vercel-id")?.slice(0, 100) ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Wraps a server action body: connects to the DB and turns known errors into a
 * result the form can display. Every log line written meanwhile carries one reference;
 * an unknown error is logged with it, and the person is shown it to quote to support.
 */
export async function runAction<T extends ActionState = ActionState>(fn: () => Promise<T | void>): Promise<T | ActionState> {
  const ref = newRef()
  return withLogContext({ ref, vercelId: await platformRequestId() }, () => runInContext(ref, fn))
}

async function runInContext<T extends ActionState>(ref: string, fn: () => Promise<T | void>): Promise<T | ActionState> {
  try {
    await connectDB()
    return (await fn()) ?? { ok: true }
  } catch (error) {
    unstable_rethrow(error)
    if (error instanceof ValidationFailed) return { fieldErrors: error.fieldErrors, values: error.values }
    if (error instanceof TransitionError) return { error: error.message, code: error.code }
    if (error instanceof ConflictError) return { error: error.message, code: error.code }
    if (error instanceof StepUpRequired) return { error: error.message, stepUp: true }
    if (error instanceof AppError) return { error: error.message }
    if (error instanceof ZodError) return { error: "That request wasn't valid. Refresh the page and try again." }
    log.error("action", "unexpected error", { error })
    return { error: `Something went wrong on our side. Please try again. If it keeps happening, tell support this reference: ${ref}`, ref }
  }
}
