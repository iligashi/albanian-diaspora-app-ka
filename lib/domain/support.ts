/** What a help-page message is about (lib/services/support.ts). Pure, so the form can use it too. */
export const SUPPORT_TOPICS = ["order", "payment", "account", "shop", "other"] as const
export type SupportTopic = (typeof SUPPORT_TOPICS)[number]

export const SUPPORT_TOPIC_LABELS: Record<SupportTopic, string> = {
  order: "An order or booking",
  payment: "A payment or refund",
  account: "Signing in or my account",
  shop: "Selling on DiasporaConnect",
  other: "Something else",
}

/** Messages one sender can send in a window, so the form can't be used to flood support. */
export const SUPPORT_LIMIT = { perIp: 5, perAccount: 5, windowMs: 60 * 60 * 1000 } as const

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS

/** The queues on /admin/support. A message is open until it's done; an open one is answered once someone replied. */
export const SUPPORT_VIEWS = ["waiting", "answered", "mine", "done"] as const
export type SupportView = (typeof SUPPORT_VIEWS)[number]

/** Time between two moments in one rounded-down unit: "under an hour", "3 hours", "2 days". */
export function describeWait(from: Date, to: Date) {
  const ms = to.getTime() - from.getTime()
  if (ms < HOUR_MS) return "under an hour"
  const [n, unit] = ms < 2 * DAY_MS ? [Math.floor(ms / HOUR_MS), "hour"] : [Math.floor(ms / DAY_MS), "day"]
  return `${n} ${unit}${n === 1 ? "" : "s"}`
}

/**
 * How long a message is kept, from when it was sent (open) or marked done. Open ones are
 * bounded too, so an unanswered message doesn't keep someone's details forever; at that
 * age it's long past any reply (docs/architecture/data-ownership.md, "Support messages").
 */
export const SUPPORT_RETENTION_MS = { open: 365 * DAY_MS, done: 365 * DAY_MS } as const
