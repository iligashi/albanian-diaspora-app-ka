import "server-only"
import type { z } from "zod"
import { DEFAULT_CURRENCY } from "../domain/money"
import { Offering, Product, User, Vendor, type VendorDoc } from "../models"
import type { offeringSchema, productSchema, vendorProfileSchema } from "../validation"
import { AppError, atVersion, CHANGED_ELSEWHERE, ConflictError, nextVersion, notify, type Editing } from "./core"

export async function getVendorForUser(userId: string) {
  return Vendor.findOne({ user: userId }).lean<VendorDoc>()
}

/** Vendors can only sell once an admin approves them. Used by every vendor write. */
async function approvedVendor(userId: string) {
  const vendor = await getVendorForUser(userId)
  if (!vendor) throw new AppError("Set up your business profile first.")
  if (vendor.status !== "approved") throw new AppError("Your business is waiting for approval.")
  return vendor
}

/** `version` is required once the profile exists: it's the version the form was opened with. */
export async function saveVendorProfile(userId: string, input: z.infer<typeof vendorProfileSchema>, version?: number) {
  const existing = await getVendorForUser(userId)
  if (existing) {
    if (existing.kind !== input.kind) throw new AppError("Contact support to change what your business sells.")
    if (version === undefined) throw new ConflictError(CHANGED_ELSEWHERE("Your business profile", "Reload the page"))
    const res = await Vendor.updateOne({ _id: existing._id, ...atVersion(version) }, nextVersion(input))
    if (res.matchedCount === 0) throw new ConflictError(CHANGED_ELSEWHERE("Your business profile", "Reload the page"))
    return
  }
  await Vendor.create({ ...input, user: userId, status: "pending" })
  const admins = await User.find({ role: "admin", status: "active" }).select("_id").lean()
  await Promise.all(
    admins.map((a) => notify(a._id, "New vendor application", `${input.businessName} (${input.kind}, ${input.city}) is waiting for review.`, "/admin/vendors")),
  )
}

export async function saveProduct(userId: string, input: z.infer<typeof productSchema>, editing?: Editing) {
  const vendor = await approvedVendor(userId)
  if (vendor.kind !== "gifts") throw new AppError("Only gift shops can list products.")
  const data = { name: input.name, category: input.category, priceCents: input.price, description: input.description, active: input.active }
  if (editing) {
    const res = await Product.updateOne({ _id: editing.id, vendor: vendor._id, ...atVersion(editing.version) }, nextVersion(data))
    if (res.matchedCount > 0) return
    if (!(await Product.exists({ _id: editing.id, vendor: vendor._id }))) throw new AppError("Product not found.")
    throw new ConflictError(CHANGED_ELSEWHERE("This product", "Close this window and open it again"))
  }
  // Shops in Kosovo price in euros; the currency is fixed when the item is listed.
  await Product.create({ ...data, currency: DEFAULT_CURRENCY, vendor: vendor._id })
}

export async function saveOffering(userId: string, input: z.infer<typeof offeringSchema>, editing?: Editing) {
  const vendor = await approvedVendor(userId)
  if (vendor.kind !== "services") throw new AppError("Only service providers can list services.")
  const data = {
    title: input.title,
    category: input.category,
    priceCents: input.price,
    durationMinutes: input.durationMinutes,
    description: input.description,
    active: input.active,
  }
  if (editing) {
    const res = await Offering.updateOne({ _id: editing.id, vendor: vendor._id, ...atVersion(editing.version) }, nextVersion(data))
    if (res.matchedCount > 0) return
    if (!(await Offering.exists({ _id: editing.id, vendor: vendor._id }))) throw new AppError("Service not found.")
    throw new ConflictError(CHANGED_ELSEWHERE("This service", "Close this window and open it again"))
  }
  await Offering.create({ ...data, currency: DEFAULT_CURRENCY, vendor: vendor._id })
}
