import { z } from "zod"
import {
  BILL_PROVIDER_IDS,
  CITIES,
  GIFT_CATEGORIES,
  RELATIONSHIPS,
  SERVICE_CATEGORIES,
  TIME_SLOTS,
  VENDOR_KINDS,
} from "./domain/catalog"
import { parseMoneyToCents } from "./money"
import { PLAN_INTERVALS } from "./domain/plans"
import { MAX_GIFT_QUANTITY } from "./domain/pricing"
import { SUPPORT_TOPICS } from "./domain/support"

/** Input schemas shared by server actions. Form values arrive as strings. */

// Length limits without their own message read as plain words, not zod's
// "String must contain at most 500 character(s)".
z.setErrorMap((issue, ctx) => {
  if (issue.code === z.ZodIssueCode.too_big && issue.type === "string") return { message: `Keep this to ${issue.maximum} characters or fewer` }
  if (issue.code === z.ZodIssueCode.too_small && issue.type === "string") {
    return { message: issue.minimum === 1 ? "This is required" : `Use at least ${issue.minimum} characters` }
  }
  return { message: ctx.defaultError }
})

const trimmed = (max: number) => z.string().trim().max(max)
const required = (label: string, max = 200) => trimmed(max).min(1, `${label} is required`)
const optional = (max: number) =>
  trimmed(max)
    .optional()
    .transform((v) => (v ? v : undefined))
const objectId = z.string().regex(/^[a-f\d]{24}$/i, "Invalid id")
const phone = z
  .string()
  .trim()
  .regex(/^\+?[\d\s()-]{6,20}$/, "Enter a valid phone number")
const money = (label: string) =>
  z
    .string()
    .transform((v, ctx) => {
      const cents = parseMoneyToCents(v)
      if (cents === null || cents <= 0) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `${label} must be a positive amount, e.g. 24.50` })
        return z.NEVER
      }
      return cents
    })
    .pipe(z.number().max(500_000, `${label} can't exceed €5,000`))
const futureDate = (label: string, minDaysAhead: number) =>
  z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, `Choose a ${label.toLowerCase()}`)
    .transform((v) => new Date(`${v}T12:00:00Z`))
    .refine((d) => {
      const earliest = new Date()
      earliest.setUTCHours(0, 0, 0, 0)
      earliest.setUTCDate(earliest.getUTCDate() + minDaysAhead)
      return d >= earliest
    }, minDaysAhead === 0 ? `${label} can't be in the past` : `${label} must be at least ${minDaysAhead === 1 ? "1 day" : `${minDaysAhead} days`} from today`)
    .refine((d) => d.getTime() - Date.now() < 1000 * 60 * 60 * 24 * 120, `${label} must be within the next 4 months`)

/** "card" or the id of a wallet; ownership is checked by the service. */
const payWith = z
  .string()
  .optional()
  .transform((v) => v || "card")
  .refine((v) => v === "card" || /^[a-f\d]{24}$/i.test(v), "Choose how you want to pay")
const repeat = z.enum(["once", ...PLAN_INTERVALS]).default("once")
/** Made by the checkout form when it's shown (CheckoutKeyInput), so submitting it twice places one order. */
const idempotencyKey = z.string({ message: "This form has expired. Reload the page and try again." }).regex(/^[A-Za-z0-9_-]{16,64}$/, "This form has expired. Reload the page and try again.")
const birthdayPart = (max: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v ? Number(v) : undefined))
    .pipe(z.number().int().min(1).max(max).optional())

const password = z
  .string()
  .min(10, "Use at least 10 characters, with both letters and numbers")
  .max(128)
  .refine((v) => /[a-zA-Z]/.test(v) && /\d/.test(v), "Use both letters and numbers")

export const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email("Enter a valid email"),
  password: z.string().min(1, "Enter your password").max(128),
})

export const registerSchema = z.object({
  accountType: z.enum(["customer", "vendor"]),
  firstName: required("First name", 60),
  lastName: required("Last name", 60),
  email: z.string().trim().toLowerCase().email("Enter a valid email"),
  password,
  country: optional(60),
  ref: optional(20),
})

export const vendorProfileSchema = z.object({
  businessName: required("Business name", 120),
  kind: z.enum(VENDOR_KINDS),
  phone,
  city: z.enum(CITIES, { message: "Choose a city" }),
  serviceCities: z.array(z.enum(CITIES)).min(1, "Choose at least one city you deliver to or work in"),
  description: optional(1000),
})

export const recipientSchema = z.object({
  fullName: required("Full name", 120),
  relationship: z.enum(RELATIONSHIPS, { message: "Choose a relationship" }),
  phone: phone.optional().or(z.literal("").transform(() => undefined)),
  city: z.enum(CITIES, { message: "Choose a city" }),
  addressLine: required("Address", 200),
  notes: optional(500),
  birthdayMonth: birthdayPart(12),
  birthdayDay: birthdayPart(31),
})

export const billSchema = z
  .object({
    recipientId: objectId,
    provider: z.enum(BILL_PROVIDER_IDS, { message: "Choose a provider" }),
    /** The provider's name when it isn't in the list ("Other provider"), so support knows whom to pay. */
    otherProvider: optional(80),
    accountNumber: required("Account number", 60),
    period: optional(40),
    amount: money("Amount"),
    payWith,
    repeat,
    idempotencyKey,
  })
  .superRefine((bill, ctx) => {
    if (bill.provider === "other" && !bill.otherProvider) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["otherProvider"], message: "Enter the provider's name" })
  })

export const giftOrderSchema = z.object({
  productId: objectId,
  quantity: z.coerce.number().int().min(1).max(MAX_GIFT_QUANTITY),
  recipientId: objectId,
  deliveryDate: futureDate("Delivery date", 1),
  message: optional(500),
  payWith,
  repeat,
  idempotencyKey,
})

export const bookingSchema = z.object({
  offeringId: objectId,
  recipientId: objectId,
  date: futureDate("Date", 1),
  timeSlot: z.enum(TIME_SLOTS, { message: "Choose a time slot" }),
  notes: optional(1000),
  payWith,
  repeat,
  idempotencyKey,
})

export const reviewSchema = z.object({
  bookingId: objectId,
  rating: z.coerce.number().int().min(1, "Choose a rating").max(5),
  comment: optional(1000),
})

export const productSchema = z.object({
  name: required("Name", 120),
  category: z.enum(GIFT_CATEGORIES, { message: "Choose a category" }),
  price: money("Price"),
  description: optional(1000),
  active: z.boolean(),
})

export const offeringSchema = z.object({
  title: required("Title", 120),
  category: z.enum(SERVICE_CATEGORIES, { message: "Choose a category" }),
  price: money("Price"),
  durationMinutes: z.coerce.number().int().min(15).max(24 * 60).optional(),
  description: optional(1000),
  active: z.boolean(),
})

export const profileSchema = z.object({
  firstName: required("First name", 60),
  lastName: required("Last name", 60),
  phone: phone.optional().or(z.literal("").transform(() => undefined)),
  country: optional(60),
})

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, "Enter your current password").max(128),
    newPassword: password,
    confirmPassword: z.string(),
  })
  .refine((v) => v.newPassword === v.confirmPassword, { message: "Passwords don't match", path: ["confirmPassword"] })

export const currentPasswordSchema = z.object({ currentPassword: z.string().min(1, "Enter your current password").max(128) })

/** A code from an authenticator app (6 digits) or a recovery code (XXXXX-XXXXX); spaces allowed. */
export const mfaCodeSchema = z.object({
  code: z
    .string()
    .trim()
    .min(6, "Enter the 6-digit code from your app, or a recovery code")
    .max(20, "Enter the 6-digit code from your app, or a recovery code"),
})

export const settleBillSchema = z.object({
  billId: objectId,
  settlementReference: required("Provider receipt number", 80),
})

export const idSchema = objectId

/**
 * The version an edit form was opened with (a hidden field). Required, and never
 * defaulted: a missing version must not quietly match an old record.
 */
export const versionSchema = z.string().regex(/^\d{1,9}$/, "Refresh the page and try again.").transform(Number)

export const walletNameSchema = z.object({ name: required("Wallet name", 80) })
export const walletInviteSchema = z.object({ walletId: objectId, email: z.string().trim().toLowerCase().email("Enter a valid email") })
export const topUpSchema = z.object({ walletId: objectId, amount: money("Amount").pipe(z.number().min(500, "Top up at least €5")) })
/** The help page's contact form, signed in: name and email come from the account (lib/services/support.ts). */
export const supportMessageSchema = z.object({
  topic: z.enum(SUPPORT_TOPICS, { errorMap: () => ({ message: "Choose what it's about" }) }),
  reference: optional(64),
  message: trimmed(2000).min(10, "Tell us a little more, at least 10 characters"),
  name: optional(120),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(200)
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(z.string().email("Enter a valid email").optional()),
})
export type SupportMessageInput = z.infer<typeof supportMessageSchema>
/** Signed out, we need a name and an email to reply to. */
export const signedOutSupportMessageSchema = supportMessageSchema.extend({
  name: required("Your name", 120),
  email: z.string().trim().toLowerCase().max(200).email("Enter an email we can reply to"),
})

export const proofSchema = z.object({ kind: z.enum(["gift", "booking"]), orderId: objectId, note: optional(1000) })
