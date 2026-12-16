/** Structured logs (DC-014): their shape, the reference they carry, and what they must never contain. */
import { afterEach, beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import { currentRef, log, newRef, scrub, scrubText, withLogContext } from "./log"

type Line = Record<string, unknown>
let lines: { stream: string; line: Line }[] = []

beforeEach(() => {
  lines = []
  for (const stream of ["info", "warn", "error"] as const) {
    // Node may print its own warnings through console too; only our lines are JSON.
    mock.method(console, stream, (text: string) => void (String(text).startsWith("{") && lines.push({ stream, line: JSON.parse(text) as Line })))
  }
})

afterEach(() => {
  mock.restoreAll()
  delete process.env.LOG_LEVEL
})

describe("log lines", () => {
  it("are one JSON object with level, time, scope and message, on the matching stream", () => {
    log.info("outbox", "relayed", { events: 3 })
    log.warn("webhooks", "refused")
    log.error("jobs", "step failed")
    assert.deepEqual(
      lines.map((l) => [l.stream, l.line.level, l.line.scope, l.line.msg]),
      [
        ["info", "info", "outbox", "relayed"],
        ["warn", "warn", "webhooks", "refused"],
        ["error", "error", "jobs", "step failed"],
      ],
    )
    assert.equal(lines[0].line.events, 3)
    assert.match(String(lines[0].line.time), /^\d{4}-\d\d-\d\dT/)
  })

  it("carry the reference of the request or job they were written in", async () => {
    log.info("x", "outside")
    await withLogContext({ ref: "abc", job: "daily" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1))
      log.info("x", "inside, after awaiting")
      assert.equal(currentRef(), "abc")
      withLogContext({ ref: "def" }, () => log.info("x", "nested"))
    })
    assert.deepEqual(
      lines.map((l) => [l.line.msg, l.line.ref, l.line.job]),
      [
        ["outside", undefined, undefined],
        ["inside, after awaiting", "abc", "daily"],
        ["nested", "def", "daily"],
      ],
    )
  })

  it("fields can't overwrite the line's own level, scope or reference", () => {
    withLogContext({ ref: "real" }, () => log.error("x", "m", { level: "info", scope: "other", ref: "fake", msg: "other" }))
    assert.deepEqual([lines[0].line.level, lines[0].line.scope, lines[0].line.ref, lines[0].line.msg], ["error", "x", "real", "m"])
  })

  it("below LOG_LEVEL are dropped; debug is off by default", () => {
    log.debug("x", "hidden")
    process.env.LOG_LEVEL = "warn"
    log.info("x", "hidden too")
    log.warn("x", "shown")
    assert.deepEqual(
      lines.map((l) => l.line.msg),
      ["shown"],
    )
  })

  it("references are short, readable and different each time", () => {
    const refs = new Set(Array.from({ length: 1000 }, () => newRef()))
    assert.equal(refs.size, 1000)
    for (const ref of refs) assert.match(ref, /^[2-9a-hjkmnp-z]{10}$/)
  })
})

describe("never in a log", () => {
  it("values under sensitive keys, at any depth", () => {
    const out = scrub({ password: "p", user: { passwordHash: "h", name: "Ana" }, headers: { authorization: "Bearer x", cookie: "dc_session=y" }, recoveryCodes: ["a"], code: "123456", apiKey: "k", MONGODB_URI: "mongodb://u:p@h" }) as Record<string, unknown>
    assert.deepEqual(out, {
      password: "[redacted]",
      user: { passwordHash: "[redacted]", name: "Ana" },
      headers: { authorization: "[redacted]", cookie: "[redacted]" },
      recoveryCodes: "[redacted]",
      code: "[redacted]",
      apiKey: "[redacted]",
      MONGODB_URI: "[redacted]",
    })
  })

  it("connection strings, bearer tokens and email addresses inside text", () => {
    assert.equal(scrubText("connect mongodb+srv://app:s3cret@cluster0.x.mongodb.net/db failed"), "connect mongodb+srv://[redacted]@cluster0.x.mongodb.net/db failed")
    assert.equal(scrubText("sent Bearer abc.def-123 upstream"), "sent Bearer [redacted] upstream")
    assert.equal(scrubText("no user arben.krasniqi@example.com"), "no user a***@example.com")
  })

  it("an error's secrets, while keeping what's needed to debug it", () => {
    const cause = new Error("auth failed for mongodb://app:pw@host")
    const error = Object.assign(new Error("lookup of ana@demo.test failed", { cause }), { code: 11000 })
    log.error("db", "query failed", { error })
    const logged = lines[0].line.error as Record<string, unknown>
    assert.equal(logged.name, "Error")
    assert.equal(logged.message, "lookup of a***@demo.test failed")
    assert.equal(logged.code, 11000)
    assert.match(String(logged.stack), /log\.test\.ts/)
    assert.equal((logged.cause as Record<string, unknown>).message, "auth failed for mongodb://[redacted]@host")
    assert.ok(!JSON.stringify(lines).includes("pw@") && !JSON.stringify(lines).includes("ana@"))
  })

  it("the message itself is scrubbed too", () => {
    log.warn("auth", "refused bob@demo.test")
    assert.equal(lines[0].line.msg, "refused b***@demo.test")
  })

  it("anything that would break JSON: cycles, depth, ids, dates, big lists", () => {
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    class Id {
      toJSON() {
        return "65f000000000000000000001"
      }
    }
    const out = scrub({ cyclic, id: new Id(), at: new Date(Date.UTC(2026, 0, 1)), bad: new Date(NaN), n: 10n, list: Array.from({ length: 80 }, (_, i) => i), deep: { a: { b: { c: { d: { e: { f: 1 } } } } } } }) as Record<string, unknown>
    assert.deepEqual(out.cyclic, { a: 1, self: "[circular]" })
    assert.equal(out.id, "65f000000000000000000001")
    assert.equal(out.at, "2026-01-01T00:00:00.000Z")
    assert.equal(out.bad, null)
    assert.equal(out.n, "10")
    assert.equal((out.list as unknown[]).length, 50)
    assert.match(JSON.stringify(out.deep), /too deep/)
  })
})
