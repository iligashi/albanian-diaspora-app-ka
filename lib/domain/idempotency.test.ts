import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Types } from "mongoose"
import { requestHash, stableJson } from "./idempotency"

describe("stableJson", () => {
  it("doesn't depend on the order fields were set in", () => {
    assert.equal(stableJson({ b: 1, a: { d: 2, c: 3 } }), stableJson({ a: { c: 3, d: 2 }, b: 1 }))
  })

  it("keeps array order, and writes dates and ids as text", () => {
    const id = new Types.ObjectId()
    assert.equal(stableJson({ at: new Date("2026-12-16T00:00:00Z"), id, list: [2, 1] }), `{"at":"2026-12-16T00:00:00.000Z","id":"${id}","list":[2,1]}`)
  })

  it("leaves out undefined fields, like JSON", () => {
    assert.equal(stableJson({ a: 1, message: undefined }), stableJson({ a: 1 }))
  })
})

describe("requestHash", () => {
  const gift = { productId: "p1", quantity: 1, deliveryDate: new Date("2026-12-16T00:00:00Z") }

  it("is the same for the same request", () => {
    assert.equal(requestHash("gift", gift), requestHash("gift", { ...gift }))
  })

  it("changes with any field, and with the kind of order", () => {
    assert.notEqual(requestHash("gift", gift), requestHash("gift", { ...gift, quantity: 2 }))
    assert.notEqual(requestHash("gift", gift), requestHash("booking", gift))
  })
})
