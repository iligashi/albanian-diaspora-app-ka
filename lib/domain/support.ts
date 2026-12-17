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
