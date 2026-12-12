"use server"

import { revalidatePath } from "next/cache"
import { z } from "zod"
import { parseForm, runAction, type ActionState } from "@/lib/actions"
import { requireUser } from "@/lib/auth/session"
import { assertFeature } from "@/lib/features"
import { BOOKING_STATUSES, FULFILMENT_STATUSES } from "@/lib/domain/workflow"
import { updateBooking, updateGiftOrder } from "@/lib/services/orders"
import { saveOffering, saveProduct, saveVendorProfile } from "@/lib/services/vendor"
import { addProof, readUpload } from "@/lib/services/media"
import { idSchema, offeringSchema, productSchema, proofSchema, vendorProfileSchema, versionSchema } from "@/lib/validation"

const note = z.string().trim().max(300).optional()

export async function saveVendorProfileAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser("vendor")
    const input = parseForm(vendorProfileSchema, formData, ["serviceCities"])
    // Service providers can't join while bookings are switched off.
    if (input.kind === "services") assertFeature("bookings")
    const version = formData.has("version") ? versionSchema.parse(formData.get("version")) : undefined
    try {
      await saveVendorProfile(user.id, input, version)
    } finally {
      // Also after a refused save, so a reload shows what's stored now.
      revalidatePath("/", "layout")
    }
    return { ok: true, message: "Business profile saved" }
  })
}

/** The item an edit form saves, with the version it was opened with; undefined when adding. */
function editing(id: string | undefined, formData: FormData) {
  return id ? { id: idSchema.parse(id), version: versionSchema.parse(formData.get("version")) } : undefined
}

/** Checkbox inputs only submit when ticked, so map presence to a boolean before validating. */
function withActive(formData: FormData) {
  const copy = new FormData()
  for (const [k, v] of formData.entries()) if (k !== "active") copy.append(k, v)
  return { data: copy, active: formData.get("active") === "on" }
}

export async function saveProductAction(productId: string | undefined, _: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser("vendor")
    const { data, active } = withActive(formData)
    const input = parseForm(productSchema.omit({ active: true }), data)
    try {
      await saveProduct(user.id, { ...input, active }, editing(productId, formData))
    } finally {
      revalidatePath("/vendor/catalog")
    }
    return { ok: true, message: productId ? "Product updated" : "Product added" }
  })
}

export async function saveOfferingAction(offeringId: string | undefined, _: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bookings")
    const user = await requireUser("vendor")
    const { data, active } = withActive(formData)
    if (!data.get("durationMinutes")) data.delete("durationMinutes")
    const input = parseForm(offeringSchema.omit({ active: true }), data)
    try {
      await saveOffering(user.id, { ...input, active }, editing(offeringId, formData))
    } finally {
      revalidatePath("/vendor/catalog")
    }
    return { ok: true, message: offeringId ? "Service updated" : "Service added" }
  })
}

export async function vendorGiftAction(orderId: string, to: string, reason?: string): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser("vendor")
    await updateGiftOrder({ id: user.id, role: "vendor" }, idSchema.parse(orderId), z.enum(FULFILMENT_STATUSES).parse(to), note.parse(reason))
    revalidatePath("/vendor", "layout")
    return { ok: true, message: "Order updated. The customer has been notified." }
  })
}

export async function vendorBookingAction(bookingId: string, to: string, reason?: string): Promise<ActionState> {
  return runAction(async () => {
    assertFeature("bookings")
    const user = await requireUser("vendor")
    await updateBooking({ id: user.id, role: "vendor" }, idSchema.parse(bookingId), z.enum(BOOKING_STATUSES).parse(to), note.parse(reason))
    revalidatePath("/vendor", "layout")
    return { ok: true, message: "Booking updated. The customer has been notified." }
  })
}

export async function uploadProofAction(_: ActionState, formData: FormData): Promise<ActionState> {
  return runAction(async () => {
    const user = await requireUser("vendor")
    const input = parseForm(proofSchema, formData)
    if (input.kind === "booking") assertFeature("bookings")
    const photo = await readUpload(formData.get("photo"), "photo")
    if (!photo) return { fieldErrors: { photo: "Choose a photo" } }
    await addProof({ id: user.id, role: "vendor" }, input.kind, input.orderId, photo, input.note)
    revalidatePath("/vendor", "layout")
    return { ok: true, message: "Photo shared with the family" }
  })
}
