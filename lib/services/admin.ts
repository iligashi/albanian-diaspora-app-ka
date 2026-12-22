import "server-only"
import { billProviderName } from "../order-names"
import { billMachine } from "../domain/workflow"
import { Bill, Booking, GiftOrder, User, Vendor, type BillDoc, type Role } from "../models"
import { OPEN_BOOKING, OPEN_GIFT } from "../queries"
import { recordView, type AuditActor } from "./audit"
import { AppError, ConflictError, notify, notifyAdmins, transition } from "./core"
import { refundNow } from "./refunds"
import { endUserSessions } from "./sessions"

/**
 * The admin users page: up to 100 people with a role, newest first, optionally matching a
 * name or email. Recorded in the audit log, since it lists names and email addresses: for a
 * search, that there was one and whom it found, not the text (often a name or email, and
 * the log is kept for good).
 */
export async function findUsers(viewer: AuditActor, role: Role, q?: string, ip?: string) {
  const search = q?.trim().slice(0, 60) || undefined
  const escaped = search?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const users = await User.find({
    role,
    ...(escaped ? { $or: [{ email: new RegExp(escaped, "i") }, { firstName: new RegExp(escaped, "i") }, { lastName: new RegExp(escaped, "i") }] } : {}),
  })
    .sort({ createdAt: -1 })
    .limit(100)
    .lean()
  const details = { role, shown: users.length, ...(search && { searched: true, found: users.slice(0, 20).map((u) => u._id.toString()) }) }
  await recordView({ actor: viewer, action: "users.list", target: { kind: "list", id: "users" }, details, ip })
  return { users, search }
}

export async function settleBill(billId: string, settlementReference: string, by?: string) {
  const bill = await Bill.findById(billId).lean<BillDoc>()
  if (!bill) throw new AppError("Bill not found.")
  await transition({
    model: Bill,
    machine: billMachine,
    doc: bill,
    to: "settled",
    actor: "admin",
    by,
    note: settlementReference,
    set: { settlementReference, settledAt: new Date() },
  })
  const provider = billProviderName(bill)
  await notify(bill.customer, `Bill ${bill.reference} paid`, `${provider} confirmed the payment. Receipt: ${settlementReference}.`, `/bills/${bill._id}`)
}

/**
 * Support gives up on paying a bill and refunds it. The refund is opened with the
 * change and tried at once (lib/services/refunds.ts), and it has its own notice once
 * the money is back. Returns the bill after that first try.
 */
export async function refundBill(billId: string, reason: string, by?: string) {
  const bill = await Bill.findById(billId).lean<BillDoc>()
  if (!bill) throw new AppError("Bill not found.")
  await transition({ model: Bill, machine: billMachine, doc: bill, to: "refunded", actor: "admin", by, note: reason })
  const updated = await refundNow<BillDoc>(Bill, bill._id)
  await notify(bill.customer, `Bill ${bill.reference} refunded`, `We couldn't pay this bill: ${reason}. You'll be refunded in full.`, `/bills/${bill._id}`)
  return updated
}

/**
 * Approves or suspends a vendor. Suspending doesn't touch open orders: the vendor
 * can no longer act on them, and admins are told which ones need a decision.
 * Returns how many open orders the vendor had.
 */
export async function setVendorStatus(adminId: string, vendorId: string, status: "approved" | "suspended", note?: string) {
  const now = new Date()
  // Conditional on actually changing the status, so two admins (or a double click)
  // can't both apply it, notify the shop twice and alert about open orders twice.
  const vendor = await Vendor.findOneAndUpdate(
    { _id: vendorId, status: { $ne: status } },
    { $set: { status, reviewNote: note, statusChangedBy: adminId, statusChangedAt: now, ...(status === "approved" ? { approvedAt: now } : {}) } },
    { new: true },
  )
  if (!vendor) {
    if (!(await Vendor.exists({ _id: vendorId }))) throw new AppError("Vendor not found.")
    throw new ConflictError(`This business is already ${status}. Refresh to see its current status.`)
  }
  await notify(
    vendor.user,
    status === "approved" ? "Your business is live" : "Your business was suspended",
    status === "approved" ? "Families can now find and order from you." : note || "Contact support for details.",
    "/vendor",
  )
  if (status !== "suspended") return 0

  const [gifts, bookings] = await Promise.all([
    GiftOrder.find({ vendor: vendor._id, ...OPEN_GIFT }).select("reference").lean(),
    Booking.find({ vendor: vendor._id, status: { $in: OPEN_BOOKING } }).select("reference").lean(),
  ])
  const open = [...gifts, ...bookings].map((o) => o.reference)
  if (open.length > 0) {
    await notifyAdmins(
      `${open.length} open order(s) need a decision`,
      `${vendor.businessName} was suspended with open orders: ${open.join(", ")}. Reassign or cancel them.`,
      `vendor-suspended:${vendor._id}:${now.getTime()}`,
      "/admin/vendors?view=suspended",
    )
  }
  return open.length
}

/** Signs a person out on every browser (e.g. a lost phone or a suspected break-in). An admin keeps their own current session. */
export async function signOutEverywhere(admin: { id: string; sessionId: string }, userId: string) {
  if (!(await User.exists({ _id: userId }))) throw new AppError("User not found.")
  return endUserSessions(userId, "signed_out_by_admin", { keep: admin.id === userId ? admin.sessionId : undefined })
}

export async function setUserStatus(adminId: string, userId: string, status: "active" | "disabled") {
  if (adminId === userId) throw new AppError("You can't disable your own account.")
  // Conditional on actually changing it, so the record of who changed it and when isn't overwritten by a repeat.
  const now = new Date()
  const target = await User.findOneAndUpdate({ _id: userId, status: { $ne: status } }, { $set: { status, statusChangedBy: adminId, statusChangedAt: now } }).select("role firstName lastName").lean()
  // Ending the sessions too means re-enabling the account later doesn't revive old cookies.
  if (status === "disabled") await endUserSessions(userId, "account_disabled")
  if (target) {
    if (target.role === "admin") {
      await notifyAdmins(`An admin account was ${status === "active" ? "re-enabled" : "disabled"}`, `${target.firstName} ${target.lastName}'s account. If you didn't expect this, look in the audit log for who did it.`, `admin-status:${userId}:${now.getTime()}`, "/admin/audit")
    }
    return
  }
  if (!(await User.exists({ _id: userId }))) throw new AppError("User not found.")
  throw new ConflictError(`This account is already ${status}. Refresh to see its current status.`)
}
