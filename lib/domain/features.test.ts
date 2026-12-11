import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { FEATURES, FeatureConfigError, hiddenRoutes, parseFeatures } from "./features"

describe("parseFeatures", () => {
  it("defaults to the gift-only pilot when unset or empty", () => {
    assert.equal(parseFeatures(undefined).size, 0)
    assert.equal(parseFeatures("").size, 0)
    assert.equal(parseFeatures(" , ").size, 0)
  })

  it("reads a comma-separated list, ignoring case and spaces", () => {
    assert.deepEqual([...parseFeatures(" Bills, bookings ")].sort(), ["bills", "bookings"])
  })

  it("turns everything on with all", () => {
    assert.deepEqual([...parseFeatures("all")].sort(), [...FEATURES].sort())
  })

  it("rejects unknown names instead of silently ignoring a typo", () => {
    assert.throws(() => parseFeatures("bills,walets"), FeatureConfigError)
  })
})

describe("hiddenRoutes", () => {
  it("hides every non-gift area in the pilot", () => {
    const hidden = hiddenRoutes(new Set())
    for (const route of ["/bills", "/admin/bills", "/services", "/vendor/bookings", "/plans", "/wallet"]) {
      assert.ok(hidden.includes(route), route)
    }
    assert.ok(!hidden.some((r) => r.startsWith("/gifts") || r === "/vendor/orders"))
  })

  it("hides nothing when everything is on", () => {
    assert.deepEqual(hiddenRoutes(parseFeatures("all")), [])
  })
})
