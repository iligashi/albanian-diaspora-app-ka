/**
 * Whether a scheduled job (app/api/cron/daily) is keeping up, from its latest runs.
 * Pure, so the rules are unit-tested; lib/services/job-runs.ts records the runs.
 */

export const JOB_RUN_STATUSES = ["running", "ok", "failed"] as const
export type JobRunStatus = (typeof JOB_RUN_STATUSES)[number]

export const JOB_STEP_OUTCOMES = ["ok", "failed", "skipped"] as const
export type JobStepOutcome = (typeof JOB_STEP_OUTCOMES)[number]

/** How often the scheduler is expected to call the job, unless CRON_INTERVAL_MINUTES says otherwise. */
export const DEFAULT_JOB_INTERVAL_MINUTES = 60
/** Leeway on top of one missed run before a job counts as late: schedulers start a few minutes off. */
const LATE_GRACE_MS = 15 * 60_000

export type JobState = "ok" | "late" | "failing" | "never"

export type RunSummary = { status: JobRunStatus; startedAt: Date; finishedAt?: Date | null }

/**
 * ok: the latest run finished cleanly and recently enough.
 * failing: the latest finished run had a step fail (each step is alerted on separately).
 * late: no run has started within two intervals plus the grace, or the latest run has
 *   been running that long (it stopped part way, e.g. the function timed out).
 * never: the job has never run here, typically because no scheduler calls it yet.
 */
export function jobState(latest: RunSummary | null, latestFinished: RunSummary | null, now: Date, intervalMinutes: number): JobState {
  if (!latest) return "never"
  const lateAfter = 2 * intervalMinutes * 60_000 + LATE_GRACE_MS
  if (now.getTime() - latest.startedAt.getTime() > lateAfter) return "late"
  if (latestFinished?.status === "failed") return "failing"
  return "ok"
}

/** One alert per job, step and UTC day: a step failing every hour doesn't page support every hour. */
export function stepAlertKey(job: string, step: string, at: Date) {
  return `job-failed:${job}:${step}:${at.toISOString().slice(0, 10)}`
}
