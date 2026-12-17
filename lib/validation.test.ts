import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { billSchema, recipientSchema, registerSchema, signedOutSupportMessageSchema, supportMessageSchema } from "./validation"

const firstMessage = (result: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } }, field: string) =>
  result.error?.issues.find((i) => i.path[0] === field)?.message

describe("validation messages", () => {
  it("says how long a field may be in plain words", () => {
    const result = recipientSchema.safeParse({ fullName: "A", relationship: "x", city: "x", addressLine: "x", notes: "n".repeat(501) })
    assert.equal(firstMessage(result, "notes"), "Keep this to 500 characters or fewer")
  })

  it("asks for the provider's name when the bill is from an unlisted provider", () => {
    const base = { recipientId: "a".repeat(24), accountNumber: "123", amount: "10", idempotencyKey: "k".repeat(20) }
    const other = billSchema.safeParse({ ...base, provider: "other" })
    assert.equal(firstMessage(other, "otherProvider"), "Enter the provider's name")
    assert.equal(billSchema.safeParse({ ...base, provider: "other", otherProvider: "Hidrodrini" }).success, true)
  })

  it("says a password needs letters and numbers from the first message", () => {
    const result = registerSchema.safeParse({ password: "short" })
    assert.match(firstMessage(result, "password") ?? "", /letters and numbers/)
  })
})

describe("support messages", () => {
  const base = { topic: "order", message: "Where is my gift?" }

  it("signed out, asks for a name and an email in the same pass as everything else", () => {
    const result = signedOutSupportMessageSchema.safeParse({ topic: "", message: "" })
    assert.equal(result.success, false)
    const fields = new Set(result.error!.issues.map((i) => i.path[0]))
    assert.deepEqual([...fields].sort(), ["email", "message", "name", "topic"])
  })

  it("signed in, doesn't need them, and a blank reference is dropped", () => {
    const parsed = supportMessageSchema.parse({ ...base, reference: "  " })
    assert.equal(parsed.reference, undefined)
    assert.equal(signedOutSupportMessageSchema.parse({ ...base, name: "Drita", email: " Drita@Example.com " }).email, "drita@example.com")
  })
})
