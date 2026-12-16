import "server-only"
import { jobState, stepAlertKey, type JobState, type JobStepOutcome } from "../domain/job-health"
import { JobRun } from "../models"
import { notifyAdmins } from "./core"
import { log } from "../log"

export type JobStep = {
  name: string
  run: () => Promise<unknown>
  /**
   * Steps that must have succeeded in this run first. When one failed or was skipped this
   * step is skipped too, e.g. bookings aren't released from a payment ledger that a failed
   * step left incomplete. The next run tries again.
   */
  after?: string[]
}

type StepRecord = { name: string; outcome: JobStepOutcome; ms: number; result?: unknown; error?: string }

/** Short, single-line reason, so a stack trace or a huge message doesn't land in the database. */
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0].slice(0, 500)

/**
 * Runs a scheduled job's steps in order and records the run. A failing step no longer stops
 * the steps that don't depend on it; it's logged, recorded and alerted to support (once a day
 * per step), and the run counts as failed. Returns every step's outcome.
 */
export async function runJob(job: string, steps: JobStep[], now = () => new Date()) {
  const run = await JobRun.create({ job, status: "running", startedAt: now() })
  const records: StepRecord[] = []
  const outcomeOf = new Map<string, JobStepOutcome>()

  for (const step of steps) {
    const blockedBy = step.after?.find((name) => outcomeOf.get(name) !== "ok")
    if (blockedBy) {
      records.push({ name: step.name, outcome: "skipped", ms: 0, error: `Skipped: ${blockedBy} didn't succeed` })
      outcomeOf.set(step.name, "skipped")
      continue
    }
    const started = Date.now()
    try {
      const result = await step.run()
      records.push({ name: step.name, outcome: "ok", ms: Date.now() - started, result })
      outcomeOf.set(step.name, "ok")
    } catch (error) {
      log.error("jobs", "step failed", { job, step: step.name, error })
      records.push({ name: step.name, outcome: "failed", ms: Date.now() - started, error: reason(error) })
      outcomeOf.set(step.name, "failed")
    }
  }

  const failed = records.filter((r) => r.outcome === "failed")
  await JobRun.updateOne({ _id: run._id }, { status: failed.length ? "failed" : "ok", finishedAt: now(), steps: records })
  for (const step of failed) {
    await notifyAdmins(
      `Scheduled job step failed: ${step.name}`,
      `The ${job} job's "${step.name}" step failed: ${step.error}. Steps that depend on it were skipped. It's retried on the next run; see Operations for the latest runs.`,
      stepAlertKey(job, step.name, now()),
    ).catch((error: unknown) => log.error("jobs", "couldn't alert support about a failed step", { job, step: step.name, error }))
  }
  return { ok: failed.length === 0, steps: records }
}

export type JobHealth = {
  state: JobState
  lastStartedAt: Date | null
  lastFinishedAt: Date | null
  /** Steps that failed or were skipped in the latest finished run. */
  problems: Array<{ name: string; outcome: JobStepOutcome; error?: string }>
}

/** Whether `job` is keeping up: for the admin home page and /api/health/jobs. */
export async function jobHealth(job: string, intervalMinutes: number, now = new Date()): Promise<JobHealth> {
  const [latest, latestFinished] = await Promise.all([
    JobRun.findOne({ job }).sort({ startedAt: -1 }).lean(),
    JobRun.findOne({ job, status: { $ne: "running" } }).sort({ startedAt: -1 }).lean(),
  ])
  return {
    state: jobState(latest, latestFinished, now, intervalMinutes),
    lastStartedAt: latest?.startedAt ?? null,
    lastFinishedAt: latestFinished?.finishedAt ?? null,
    problems: (latestFinished?.steps ?? [])
      .filter((s) => s.outcome !== "ok")
      .map((s) => ({ name: s.name, outcome: s.outcome, error: s.error ?? undefined })),
  }
}
