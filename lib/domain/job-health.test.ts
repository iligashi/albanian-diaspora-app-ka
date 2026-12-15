import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { jobState, stepAlertKey, type RunSummary } from "./job-health"

const now = new Date("2026-12-15T12:00:00Z")
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000)
const run = (status: RunSummary["status"], startedMinutesAgo: number): RunSummary => ({ status, startedAt: ago(startedMinutesAgo), finishedAt: status === "running" ? null : ago(startedMinutesAgo - 1) })

describe("jobState", () => {
  it("is never when the job has no runs", () => {
    assert.equal(jobState(null, null, now, 60), "never")
  })

  it("is ok after a recent clean run", () => {
    const latest = run("ok", 30)
    assert.equal(jobState(latest, latest, now, 60), "ok")
  })

  it("is late once two intervals and the grace pass without a run", () => {
    assert.equal(jobState(run("ok", 135), run("ok", 135), now, 60), "ok")
    assert.equal(jobState(run("ok", 136), run("ok", 136), now, 60), "late")
    // A daily schedule tolerates a day's gap.
    assert.equal(jobState(run("ok", 1500), run("ok", 1500), now, 1440), "ok")
  })

  it("is late when the latest run has been running too long", () => {
    assert.equal(jobState(run("running", 200), run("ok", 260), now, 60), "late")
  })

  it("is failing when the latest finished run failed, even while a new run is going", () => {
    const failed = run("failed", 50)
    assert.equal(jobState(failed, failed, now, 60), "failing")
    assert.equal(jobState(run("running", 2), failed, now, 60), "failing")
  })

  it("reads a later clean run over an earlier failure", () => {
    assert.equal(jobState(run("running", 2), run("ok", 50), now, 60), "ok")
  })
})

describe("stepAlertKey", () => {
  it("is one key per job, step and UTC day", () => {
    assert.equal(stepAlertKey("daily", "outbox", new Date("2026-12-15T00:30:00Z")), stepAlertKey("daily", "outbox", new Date("2026-12-15T23:30:00Z")))
    assert.notEqual(stepAlertKey("daily", "outbox", now), stepAlertKey("daily", "payments", now))
    assert.notEqual(stepAlertKey("daily", "outbox", now), stepAlertKey("daily", "outbox", new Date("2026-12-16T00:00:01Z")))
  })
})
