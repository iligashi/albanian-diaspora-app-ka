import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { describeUserAgent } from "./user-agent"

describe("describeUserAgent", () => {
  it("names common browsers and systems", () => {
    const cases: Array<[string, string]> = [
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36", "Chrome on Windows"],
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0", "Edge on Windows"],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1", "Safari on iOS"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:133.0) Gecko/20100101 Firefox/133.0", "Firefox on macOS"],
      ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36", "Chrome on Android"],
    ]
    for (const [ua, expected] of cases) assert.equal(describeUserAgent(ua), expected)
  })

  it("falls back for unknown or missing ones", () => {
    assert.equal(describeUserAgent(null), "Unknown device")
    assert.equal(describeUserAgent("curl/8.0"), "Unknown device")
  })
})
