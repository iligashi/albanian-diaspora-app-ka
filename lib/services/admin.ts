import "server-only"
import { billProviderName } from "../order-names"
import { billMachine } from "../domain/workflow"
import { Bill, Booking, GiftOrder, User, Vendor, type BillDoc } from "../models"
import { OPEN_BOOKING, OPEN_GIFT } from "../queries"
import { AppError, notify, refund, transition } from "./core"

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

export async function refundBill(billId: string, reason: string, by?: string) {
  const bill = await Bill.findById(billId).lean<BillDoc>()
  if (!bill) throw new AppError("Bill not found.")
  const { correlationId } = await transition({ model: Bill, machine: billMachine, doc: bill, to: "refunded", actor: "admin", by, note: reason })
  await refund("bill", bill._id, correlationId)
  await notify(bill.customer, `Bill ${bill.reference} refunded`, `We couldn't pay this bill: ${reason}. You've been refunded in full.`, `/bills/${bill._id}`)
}

/**
 * Approves or suspends a vendor. Suspending doesn't touch open orders: the vendor
 * can no longer act on them, and admins are told which ones need a decision.
 * Returns how many open orders the vendor had.
 */
export async function setVendorStatus(adminId: string, vendorId: string, status: "approved" | "suspended", note?: string) {
  const now = new Date()
  const vendor = await Vendor.findByIdAndUpdate(
    vendorId,
    { $set: { status, reviewNote: note, statusChangedBy: adminId, statusChangedAt: now, ...(status === "approved" ? { approvedAt: now } : {}) } },
    { new: true },
  )
  if (!vendor) throw new AppError("Vendor not found.")
  await notify(
    vendor.user,
    status === "approved" ? "Your business is live" : "Your business was suspended",
    status === "approved" ? "Families can now find and order from you." : note || "Contact support for details.",
    "/vendor",
  )
  if (status !== "suspended") return 0

  const [gifts, bookings] = await Promise.all([
    GiftOrder.find({ vendor: vendor._id, status: { $in: OPEN_GIFT } }).select("reference").lean(),
    Booking.find({ vendor: vendor._id, status: { $in: OPEN_BOOKING } }).select("reference").lean(),
  ])
  const open = [...gifts, ...bookings].map((o) => o.reference)
  if (open.length > 0) {
    const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()
    await Promise.all(
      admins.map((a) =>
        notify(a._id, `${open.length} open order(s) need a decision`, `${vendor.businessName} was suspended with open orders: ${open.join(", ")}. Reassign or cancel them.`, "/admin/vendors?view=suspended"),
      ),
    )
  }
  return open.length
}

export async function setUserStatus(adminId: string, userId: string, status: "active" | "disabled") {
  if (adminId === userId) throw new AppError("You can't disable your own account.")
  const res = await User.updateOne({ _id: userId }, { $set: { status, statusChangedBy: adminId, statusChangedAt: new Date() } })
  if (res.matchedCount === 0) throw new AppError("User not found.")
}
