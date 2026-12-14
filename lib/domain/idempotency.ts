import { createHash } from "node:crypto"

/**
 * JSON with object keys in a fixed order, so the same request always gives the same
 * text whatever order its fields were built in. Dates and ObjectIds go through their
 * own toJSON first; `undefined` fields are left out, as in JSON.
 */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v,
  )
}

/**
 * Fingerprint of what a checkout asked for (roadmap §5.4). Stored with the order its
 * idempotency key placed, so a resubmission can be told apart from a different request
 * that reuses the key.
 */
export function requestHash(kind: string, request: unknown): string {
  return createHash("sha256").update(stableJson({ kind, request })).digest("hex")
}
