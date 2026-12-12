import "server-only"
import type { Types } from "mongoose"
import { getBillProvider } from "./domain/catalog"
import { Vendor } from "./models"

type HasVendor = { vendor: Types.ObjectId; vendorName?: string | null }

/**
 * The shop or provider name to show on a list of orders: the name copied onto each
 * order when it was placed (task 14). Orders from before that was recorded fall back
 * to the vendor's current name, looked up in one query only when there are any.
 */
export async function vendorNamesFor(orders: readonly HasVendor[]) {
  const missing = orders.filter((o) => !o.vendorName).map((o) => o.vendor)
  const live = missing.length ? await Vendor.find({ _id: { $in: missing } }).select("businessName").lean() : []
  const current = new Map(live.map((v) => [v._id.toString(), v.businessName]))
  return (order: HasVendor) => order.vendorName || current.get(order.vendor.toString()) || "Deleted shop"
}

/** The name of a bill's provider as it was when the bill was paid, or today's for older bills. */
export function billProviderName(bill: { provider: string; providerName?: string | null }) {
  return bill.providerName || getBillProvider(bill.provider)?.name || bill.provider
}
