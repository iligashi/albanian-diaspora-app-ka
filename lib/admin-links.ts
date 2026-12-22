/**
 * The admin page where support works on one order, for links and alerts. Undefined for a
 * bill: bills are worked on in a queue (/admin/bills), not on a page of their own.
 */
export function adminOrderHref(kind: string | null | undefined, id: unknown): string | undefined {
  if (kind === "gift") return `/admin/orders/${id}`
  if (kind === "booking") return `/admin/bookings/${id}`
  return undefined
}
