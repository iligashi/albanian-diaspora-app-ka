import { AsyncLocalStorage } from "node:async_hooks"
import { randomBytes } from "node:crypto"

/**
 * Structured logs (DC-014): one JSON object per line, which Vercel's log search and any log
 * drain can filter by field. Every line has a level, a scope ("outbox", "webhooks"…), a
 * message and, inside a request or job, its reference, so all lines of one action can be
 * found together and matched to what the person was shown.
 *
 * Secrets and personal data are scrubbed before anything is written: values under
 * sensitive keys, database connection strings, bearer tokens and email addresses.
 */

export type LogLevel = "debug" | "info" | "warn" | "error"
type Fields = Record<string, unknown>

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

function threshold(): number {
  const wanted = process.env.LOG_LEVEL as LogLevel | undefined
  return LEVELS[wanted && wanted in LEVELS ? wanted : "info"]
}

// ---------------------------------------------------------------- context

type Context = { ref: string; [key: string]: unknown }
const context = new AsyncLocalStorage<Context>()

/** A short reference people can read out to support: 10 characters, no look-alikes. */
export function newRef() {
  const alphabet = "23456789abcdefghjkmnpqrstuvwxyz"
  return Array.from(randomBytes(10), (b) => alphabet[b % alphabet.length]).join("")
}

/** Runs `work` with every log line inside it carrying `ref` (and any other fields given). */
export function withLogContext<T>(fields: Context, work: () => T): T {
  return context.run({ ...context.getStore(), ...fields }, work)
}

/** The current request's or job's reference, if there is one. */
export function currentRef() {
  return context.getStore()?.ref
}

// ---------------------------------------------------------------- scrubbing

const SENSITIVE_KEY = /pass(word)?|secret|token|authorization|cookie|api[-_]?key|recovery|otp|^code$|hash|dsn|connection(string)?|uri$/i
const MAX_DEPTH = 5
const MAX_STRING = 2_000

/** Hides what must never reach a log: connection strings, bearer tokens, emails. */
export function scrubText(text: string) {
  return text
    .replace(/(mongodb(?:\+srv)?:\/\/)[^@\s/]+@/gi, "$1[redacted]@")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, "Bearer [redacted]")
    .replace(/\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g, "$1***@$2")
    .slice(0, MAX_STRING)
}

function serializeError(error: Error, depth: number): Fields {
  const out: Fields = { name: error.name, message: scrubText(error.message) }
  if (error.stack) out.stack = scrubText(error.stack.split("\n").slice(0, 12).join("\n"))
  const code = (error as { code?: unknown }).code
  if (typeof code === "string" || typeof code === "number") out.code = code
  if (error.cause !== undefined && depth < MAX_DEPTH) out.cause = scrub(error.cause, depth + 1)
  return out
}

/** A JSON-safe copy with secrets and personal data removed. */
export function scrub(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === "string") return scrubText(value)
  if (typeof value === "number" || typeof value === "boolean") return value
  if (typeof value === "bigint") return value.toString()
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (value instanceof Error) return serializeError(value, depth)
  if (typeof value !== "object") return String(value)
  if (seen.has(value)) return "[circular]"
  if (depth >= MAX_DEPTH) return "[too deep]"
  seen.add(value)
  // ObjectIds, Buffers and the like say what they are through toString/toJSON.
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    const json = (value as { toJSON?: () => unknown }).toJSON
    if (typeof json === "function") return scrub(json.call(value), depth + 1, seen)
    return scrubText(String(value))
  }
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => scrub(v, depth + 1, seen))
  const out: Fields = {}
  for (const [key, v] of Object.entries(value)) out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : scrub(v, depth + 1, seen)
  return out
}

// ---------------------------------------------------------------- writing

function write(level: LogLevel, scope: string, message: string, fields?: Fields) {
  if (LEVELS[level] < threshold()) return
  const line: Fields = { level, time: new Date().toISOString(), scope, msg: scrubText(message), ...(scrub(context.getStore() ?? {}) as Fields) }
  if (fields) for (const [key, v] of Object.entries(scrub(fields) as Fields)) if (!(key in line)) line[key] = v
  const text = JSON.stringify(line)
  if (level === "error") console.error(text)
  else if (level === "warn") console.warn(text)
  else console.info(text)
}

/** `log.error("outbox", "couldn't relay events", { id, error })` */
export const log = {
  debug: (scope: string, message: string, fields?: Fields) => write("debug", scope, message, fields),
  info: (scope: string, message: string, fields?: Fields) => write("info", scope, message, fields),
  warn: (scope: string, message: string, fields?: Fields) => write("warn", scope, message, fields),
  error: (scope: string, message: string, fields?: Fields) => write("error", scope, message, fields),
}
