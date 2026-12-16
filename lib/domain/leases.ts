/**
 * Leases for workers that claim work stored in the database (provider events, outbox
 * events). A claim holds its item until a time; the worker renews it as it goes, so the
 * lease only runs out when that worker stopped (a crash or a timeout), and only then
 * may the item be taken from it.
 */
import { log } from "../log"

/** The time now. A worker reads it at each step: handling an item, or a whole run, takes a while. */
export type Clock = () => Date

/** A clock that reads `now` at first and then moves on in real time (tests start it ahead). */
export function clockFrom(now: Date, realNow: () => number = Date.now): Clock {
  const startedAt = realNow()
  return () => new Date(now.getTime() + realNow() - startedAt)
}

/**
 * Runs `work` while renewing its lease every third of the lease's length, so work that
 * runs long isn't taken for a stopped worker. `renew` must never shorten the lease, and
 * must change nothing once the claim has been overtaken. A renewal that fails is logged,
 * not thrown: the work carries on, and at worst the item is taken from it.
 */
export async function holdLease<T>(lease: { ms: number; of: string; renew: () => Promise<unknown> }, work: () => Promise<T>): Promise<T> {
  const renewal = setInterval(() => {
    lease.renew().catch((error: unknown) => log.error("leases", "couldn't renew a lease", { of: lease.of, error }))
  }, lease.ms / 3)
  try {
    return await work()
  } finally {
    clearInterval(renewal)
  }
}
