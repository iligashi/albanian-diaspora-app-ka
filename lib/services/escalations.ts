import "server-only"
import { missedDeadline, type Deadline } from "../domain/deadlines"
import { GiftOrder, User, Vendor } from "../models"
import { lateCandidates } from "./admin-orders"
import { notify } from "./core"

const WHAT_WAS_MISSED: Record<Deadline, string> = {
  acceptance: "hasn't been accepted by the shop in time",
  dispatch: "isn't out for delivery yet",
  delivery: "hasn't been marked delivered",
}

/**
 * Alerts support about gift orders that have missed a fulfilment deadline
 * (lib/domain/deadlines.ts). Each (order, deadline) pair is recorded on the order
 * and alerted at most once, so the job is safe to run as often as you like.
 *
 * It changes nothing else: missing a deadline never cancels or refunds an order on
 * its own (roadmap §4.3). Support picks it up from the "Needs attention" queue and
 * chases the shop, reports a problem, or cancels and refunds.
 */
export async function escalateMissedDeadlines(now = new Date()) {
  const candidates = await GiftOrder.find(lateCandidates(now))
    .select("reference vendor fulfilmentStatus deliveryDate createdAt events.status events.at escalations")
    .lean()
  const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()

  let escalated = 0
  for (const order of candidates) {
    const deadline = missedDeadline(order, now)
    if (!deadline || order.escalations?.some((e) => e.deadline === deadline)) continue
    // Conditional on the step and on no earlier alert, so concurrent runs alert once
    // and an order that moved on in the meantime isn't flagged for a step it left.
    const claimed = await GiftOrder.updateOne(
      { _id: order._id, fulfilmentStatus: order.fulfilmentStatus, "escalations.deadline": { $ne: deadline } },
      { $push: { escalations: { deadline, at: now } } },
    )
    if (claimed.modifiedCount === 0) continue
    escalated++

    const href = `/admin/orders/${order._id}`
    await Promise.all(admins.map((a) => notify(a._id, `Late: ${order.reference}`, `This order ${WHAT_WAS_MISSED[deadline]}.`, href)))
    if (deadline === "acceptance") {
      const vendor = await Vendor.findById(order.vendor).select("user").lean()
      if (vendor) await notify(vendor.user, `Please answer ${order.reference}`, "The acceptance deadline has passed. Accept or reject the order so the family knows.", `/vendor/orders/${order._id}`)
    }
  }
  return { checked: candidates.length, escalated }
}
