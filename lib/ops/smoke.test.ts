import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { smokeCheck } from "./smoke"

type Answer = { status: number; json?: unknown; location?: string }

/** A fake deployment: path → answer, or a function of how many times health was asked. */
function site(answers: Record<string, Answer | ((call: number) => Answer)>) {
  const calls: Record<string, number> = {}
  const fetch = async (url: string) => {
    const path = new URL(url).pathname
    calls[path] = (calls[path] ?? 0) + 1
    const entry = answers[path]
    if (!entry) throw new Error(`unexpected ${path}`)
    const a = typeof entry === "function" ? entry(calls[path]) : entry
    return new Response(a.json === undefined ? "" : JSON.stringify(a.json), { status: a.status, headers: a.location ? { location: a.location } : {} })
  }
  return { fetch, calls }
}

const healthy: Record<string, Answer> = {
  "/api/health": { status: 200, json: { status: "ok", db: "up", commit: "abcdef123456" } },
  "/": { status: 200 },
  "/login": { status: 200 },
  "/dashboard": { status: 307, location: "/login?next=%2Fdashboard" },
  "/api/cron/daily": { status: 401 },
  "/api/health/jobs": { status: 200, json: { status: "ok" } },
}
const failures = (results: Awaited<ReturnType<typeof smokeCheck>>) => results.filter((r) => !r.ok).map((r) => r.name)

describe("smokeCheck", () => {
  it("passes a healthy deployment serving the expected commit", async () => {
    const { fetch } = site(healthy)
    const results = await smokeCheck("https://app.example", { fetch, expectCommit: "abcdef1234567890abcdef1234567890abcdef12" })
    assert.deepEqual(failures(results), [])
    assert.ok(!results.some((r) => r.warning))
  })

  it("fails when the database is down or the cron route errors", async () => {
    const { fetch } = site({ ...healthy, "/api/health": { status: 503, json: { status: "degraded", db: "down" } }, "/api/cron/daily": { status: 500 } })
    assert.deepEqual(failures(await smokeCheck("https://app.example", { fetch })), ["health", "scheduled job locked"])
  })

  it("fails when a signed-out visitor isn't sent to sign in", async () => {
    const { fetch } = site({ ...healthy, "/dashboard": { status: 200 } })
    assert.deepEqual(failures(await smokeCheck("https://app.example", { fetch })), ["signed-out redirect"])
  })

  it("waits for the new commit to go live, then passes", async () => {
    const { fetch, calls } = site({
      ...healthy,
      "/api/health": (call) => ({ status: 200, json: { db: "up", commit: call < 3 ? "oldoldoldold" : "abcdef123456" } }),
    })
    const results = await smokeCheck("https://app.example", { fetch, expectCommit: "abcdef123456ff", waitMs: 1 })
    assert.deepEqual(failures(results), [])
    assert.equal(calls["/api/health"], 3)
  })

  it("fails when the old commit is still served after every try", async () => {
    const { fetch } = site({ ...healthy, "/api/health": { status: 200, json: { db: "up", commit: "oldoldoldold" } } })
    const results = await smokeCheck("https://app.example", { fetch, expectCommit: "abcdef123456", commitTries: 2, waitMs: 1 })
    assert.deepEqual(failures(results), ["health"])
    assert.match(results[0].detail, /serving oldoldoldold, expected abcdef123456/)
  })

  it("only warns about a late scheduled job", async () => {
    const { fetch } = site({ ...healthy, "/api/health/jobs": { status: 503, json: { status: "late" } } })
    const results = await smokeCheck("https://app.example", { fetch })
    assert.deepEqual(failures(results), [])
    assert.deepEqual(results.find((r) => r.name === "scheduled job"), { name: "scheduled job", ok: true, warning: true, detail: "late" })
  })

  it("refuses plain http except locally", async () => {
    await assert.rejects(smokeCheck("http://app.example", { fetch: site(healthy).fetch }), /https/)
    assert.deepEqual(failures(await smokeCheck("http://localhost:3100", { fetch: site(healthy).fetch })), [])
  })
})
