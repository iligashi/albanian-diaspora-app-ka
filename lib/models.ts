import mongoose, { Schema, type InferSchemaType, type Model, type Types } from "mongoose"
import {
  BILL_PROVIDER_IDS,
  CITIES,
  GIFT_CATEGORIES,
  RELATIONSHIPS,
  SERVICE_CATEGORIES,
  TIME_SLOTS,
  VENDOR_KINDS,
} from "./domain/catalog"
import { CURRENCY_CODES, DEFAULT_CURRENCY } from "./domain/money"
import { JOB_RUN_STATUSES, JOB_STEP_OUTCOMES } from "./domain/job-health"
import { PHOTO_CONCERNS } from "./domain/photo-checks"
import { PLAN_INTERVALS } from "./domain/plans"
import { SUPPORT_RETENTION_MS, SUPPORT_TOPICS } from "./domain/support"
import { BILL_STATUSES, BOOKING_STATUSES, FULFILMENT_STATUSES, GIFT_PAYMENT_STATUSES, REFUND_STATUSES, SLOT_HOLDING_BOOKING } from "./domain/workflow"

/**
 * Money fields (`…Cents`) are integer minor units, and every record that holds money
 * stores the `currency` they are in (see lib/domain/money.ts). Orders keep a snapshot
 * of the recipient and line items so history stays correct if those are edited later.
 */
/**
 * The fee rule an order was priced with (lib/domain/pricing.ts), so a later change to
 * the fee never changes how an old order's fee is explained. Absent on orders placed
 * before it was recorded.
 */
const feeRuleSchema = new Schema(
  {
    version: { type: String, required: true, immutable: true },
    basisPoints: { type: Number, required: true, immutable: true },
    minimumCents: { type: Number, required: true, immutable: true },
    maximumCents: { type: Number, required: true, immutable: true },
  },
  { _id: false },
)
const currencyField = { type: String, enum: CURRENCY_CODES, default: DEFAULT_CURRENCY, required: true } as const

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function model<S extends Schema<any, any, any, any, any, any, any, any>>(name: string, schema: S) {
  type Doc = InferSchemaType<S>
  return (mongoose.models[name] ?? mongoose.model(name, schema)) as Model<Doc>
}

export const ROLES = ["customer", "vendor", "admin"] as const
export type Role = (typeof ROLES)[number]

// ---------------------------------------------------------------- users

const userSchema = new Schema(
  {
    firstName: { type: String, required: true, trim: true, maxlength: 60 },
    lastName: { type: String, required: true, trim: true, maxlength: 60 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ROLES, default: "customer", required: true },
    phone: { type: String, trim: true },
    country: { type: String, trim: true },
    status: { type: String, enum: ["active", "disabled"], default: "active", required: true },
    /** The admin who last enabled or disabled the account, and when. */
    statusChangedBy: { type: Schema.Types.ObjectId, ref: "User" },
    statusChangedAt: Date,
    lastLoginAt: Date,
    /** Shareable invite code; both people get wallet credit after the new user's first payment. */
    referralCode: { type: String, unique: true, sparse: true },
    referredBy: { type: Schema.Types.ObjectId, ref: "User" },
    /** When the first successful payment earned the referral reward. Set once. */
    referralRewardedAt: Date,
    /**
     * owed: earned, both credits not yet surely posted · paid: both people credited and told.
     * Set to owed in the same update that sets `referralRewardedAt`. Rewards earned before
     * this was tracked have none, and are left as they are.
     */
    referralRewardStatus: { type: String, enum: ["owed", "paid"] },
    /**
     * Two-step sign-in with an authenticator app (DC-013, lib/services/mfa.ts). Secrets are
     * encrypted and recovery codes keyed hashes (lib/auth/mfa-crypto.ts); none are ever selected
     * unless asked for.
     */
    mfa: {
      /** Set once a code from the app confirmed the secret: from then on sign-in asks for a code. */
      enabledAt: Date,
      secret: { type: String, select: false },
      /** The last time step a code was accepted for; codes for it or earlier are refused (no replays). */
      lastStep: { type: Number, select: false },
      /** Keyed hashes of the unused recovery codes. Each works once. */
      recoveryCodes: { type: [String], select: false, default: undefined },
      /** A secret being set up, until a code from the app confirms it. */
      pendingSecret: { type: String, select: false },
      pendingAt: Date,
    },
  },
  { timestamps: true },
)
export type UserDoc = InferSchemaType<typeof userSchema> & { _id: Types.ObjectId }
export const User = model("User", userSchema)

// ---------------------------------------------------------------- sessions

/** Why a session ended before it expired. */
export const SESSION_END_REASONS = ["signed_out", "signed_out_elsewhere", "password_changed", "account_disabled", "signed_out_by_admin", "mfa_changed"] as const
export type SessionEndReason = (typeof SESSION_END_REASONS)[number]

/**
 * One signed-in browser (DC-013). The session cookie names it (`sid`), and every page and
 * server action checks it is still open, so signing out, changing a password or an admin
 * signing someone out ends it at once, not when the cookie expires. Deleted when it expires.
 */
const sessionSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, immutable: true },
    expiresAt: { type: Date, required: true, immutable: true },
    /** Updated at most every few minutes, so busy pages don't write on every request. */
    lastSeenAt: { type: Date, required: true },
    /** The browser's own description, shortened; to tell sessions apart. No IP address is kept. */
    userAgent: { type: String, maxlength: 200 },
    /** When a two-step code was entered for this session (at sign-in, or on turning two-step sign-in on). */
    mfaVerifiedAt: Date,
    /** When a code was last entered, at sign-in or to confirm a sensitive action (step-up). */
    stepUpAt: Date,
    revokedAt: Date,
    revokedReason: { type: String, enum: SESSION_END_REASONS },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)
sessionSchema.index({ user: 1, revokedAt: 1 })
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
export type SessionDoc = InferSchemaType<typeof sessionSchema> & { _id: Types.ObjectId }
export const Session = model("Session", sessionSchema)

// ---------------------------------------------------------------- recipients (family in Kosovo)

/**
 * Optimistic concurrency for records people edit through forms. The form sends the
 * version it was opened with; the update matches it and increments it. Records saved
 * before this field existed read as version 0.
 */
const versionField = { type: Number, default: 0, min: 0 }

const recipientSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    fullName: { type: String, required: true, trim: true, maxlength: 120 },
    relationship: { type: String, enum: RELATIONSHIPS, required: true },
    phone: { type: String, trim: true },
    city: { type: String, enum: CITIES, required: true },
    addressLine: { type: String, required: true, trim: true, maxlength: 200 },
    notes: { type: String, trim: true, maxlength: 500 },
    /** Month and day only (no year), used for birthday reminders. */
    birthday: {
      month: { type: Number, min: 1, max: 12 },
      day: { type: Number, min: 1, max: 31 },
    },
    /** Bumped by every edit from a form, so a save based on an older copy is refused (lib/services/core.ts, atVersion). */
    version: versionField,
  },
  { timestamps: true },
)
export type RecipientDoc = InferSchemaType<typeof recipientSchema> & { _id: Types.ObjectId }
export const Recipient = model("Recipient", recipientSchema)

const recipientSnapshot = new Schema(
  {
    recipientId: { type: Schema.Types.ObjectId, ref: "Recipient", immutable: true },
    fullName: { type: String, required: true, immutable: true },
    phone: { type: String, immutable: true },
    city: { type: String, required: true, immutable: true },
    addressLine: { type: String, required: true, immutable: true },
    /** The family member's "notes for vendors" (which floor, who to call first) when the order was placed. */
    notes: { type: String, immutable: true },
  },
  { _id: false },
)

const eventSchema = new Schema(
  {
    status: { type: String, required: true },
    /** The status the order moved from; absent on the first event and on events from before it was recorded. */
    from: String,
    actor: { type: String, enum: ["customer", "vendor", "admin", "system"], required: true },
    /** The user who made the change; absent for the system (payment results, scheduled jobs). */
    by: { type: Schema.Types.ObjectId, ref: "User" },
    note: String,
    /** Ties this change to the ledger entries and other events of the same operation, e.g. a cancellation and its refund. */
    correlationId: String,
    /** Which machine the change belongs to (`gift_payment`, `gift_fulfilment`, …); absent on events from before it was recorded. */
    machine: String,
    at: { type: Date, default: () => new Date() },
  },
  { _id: false },
)

// ---------------------------------------------------------------- vendors and their catalog

const vendorSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true, unique: true },
    businessName: { type: String, required: true, trim: true, maxlength: 120 },
    kind: { type: String, enum: VENDOR_KINDS, required: true },
    description: { type: String, trim: true, maxlength: 1000 },
    phone: { type: String, required: true, trim: true },
    city: { type: String, enum: CITIES, required: true },
    serviceCities: [{ type: String, enum: CITIES }],
    status: { type: String, enum: ["pending", "approved", "suspended"], default: "pending", required: true, index: true },
    reviewNote: { type: String, trim: true },
    approvedAt: Date,
    /** The admin who last approved or suspended the business, and when. */
    statusChangedBy: { type: Schema.Types.ObjectId, ref: "User" },
    statusChangedAt: Date,
    ratingAverage: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    /** Bumped by every edit from a form, so a save based on an older copy is refused (lib/services/core.ts, atVersion). */
    version: versionField,
  },
  { timestamps: true },
)
export type VendorDoc = InferSchemaType<typeof vendorSchema> & { _id: Types.ObjectId }
export const Vendor = model("Vendor", vendorSchema)

const productSchema = new Schema(
  {
    vendor: { type: Schema.Types.ObjectId, ref: "Vendor", required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 1000 },
    category: { type: String, enum: GIFT_CATEGORIES, required: true },
    priceCents: { type: Number, required: true, min: 0 },
    currency: currencyField,
    active: { type: Boolean, default: true },
    /** Bumped by every edit from a form, so a save based on an older copy is refused (lib/services/core.ts, atVersion). */
    version: versionField,
  },
  { timestamps: true },
)
productSchema.index({ category: 1, active: 1 })
export type ProductDoc = InferSchemaType<typeof productSchema> & { _id: Types.ObjectId }
export const Product = model("Product", productSchema)

const offeringSchema = new Schema(
  {
    vendor: { type: Schema.Types.ObjectId, ref: "Vendor", required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 1000 },
    category: { type: String, enum: SERVICE_CATEGORIES, required: true },
    priceCents: { type: Number, required: true, min: 0 },
    currency: currencyField,
    durationMinutes: { type: Number, min: 15 },
    active: { type: Boolean, default: true },
    /** Bumped by every edit from a form, so a save based on an older copy is refused (lib/services/core.ts, atVersion). */
    version: versionField,
  },
  { timestamps: true },
)
offeringSchema.index({ category: 1, active: 1 })
export type OfferingDoc = InferSchemaType<typeof offeringSchema> & { _id: Types.ObjectId }
export const Offering = model("Offering", offeringSchema)

// ---------------------------------------------------------------- orders

/**
 * What an order was placed for: who, what, from whom and at what price. These
 * fields are copied onto the order when it is created and never change after, so
 * editing a product, renaming a shop or moving a family member never rewrites an
 * order. Mongoose drops any update to them (`immutable`), including nested ones
 * such as `recipient.city`, which is why each field of the snapshot sub-documents
 * is marked too. Status, events, proof photos and reviews are the parts of an
 * order that do change.
 */
const fixed = { immutable: true } as const

/** Name of the index that gives each open booking its own slot; a duplicate-key error naming it means the slot is taken. */
export const BOOKING_SLOT_INDEX = "one_open_booking_per_slot"

/** Name of the index that lets one checkout place one order; a duplicate-key error naming it means the checkout was already placed. */
export const CHECKOUT_KEY_INDEX = "one_order_per_checkout"

/** Finds documents with events still to relay; sparse, so documents without any aren't indexed. */
function withOutbox(schema: Schema) {
  schema.index({ "outbox.id": 1 }, { sparse: true })
}

/** Each customer's checkout key places at most one order of each kind. Partial: older orders and plan orders have no key. */
function oneOrderPerCheckout(schema: Schema) {
  schema.index({ customer: 1, idempotencyKey: 1 }, { name: CHECKOUT_KEY_INDEX, unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } })
}
const orderCurrency = { ...currencyField, ...fixed }

/**
 * The refund an order owes after a cancellation, rejection or decline (task 25,
 * refundMachine in lib/domain/workflow.ts, run by lib/services/refunds.ts). Absent on
 * orders that never owed one, and on orders from before refunds were tracked.
 */
const refundFields = {
  refundStatus: { type: String, enum: REFUND_STATUSES },
  /** Failed tries since the refund was opened or support last retried it. */
  refundTries: Number,
  /** Why the last try failed, for support. Never shown to the customer. */
  refundError: String,
}

/** Finds refunds that aren't completed; sparse, so orders that never owed one aren't indexed. */
function withRefund(schema: Schema) {
  schema.index({ refundStatus: 1 }, { sparse: true })
}

/** A product as it was when ordered. */
const giftItemSnapshot = new Schema(
  {
    product: { type: Schema.Types.ObjectId, ref: "Product", required: true, ...fixed },
    name: { type: String, required: true, ...fixed },
    category: { type: String, enum: GIFT_CATEGORIES, ...fixed },
    description: { type: String, ...fixed },
    unitPriceCents: { type: Number, required: true, ...fixed },
    quantity: { type: Number, required: true, min: 1, max: 20, ...fixed },
  },
  { _id: false },
)

const billSchema = new Schema(
  {
    reference: { type: String, required: true, unique: true, ...fixed },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true, ...fixed },
    recipient: { type: recipientSnapshot, required: true, ...fixed },
    provider: { type: String, enum: BILL_PROVIDER_IDS, required: true, ...fixed },
    /** The provider's name when the bill was paid; absent on bills from before it was recorded. */
    providerName: { type: String, ...fixed },
    accountNumber: { type: String, required: true, trim: true, ...fixed },
    period: { type: String, trim: true, ...fixed },
    amountCents: { type: Number, required: true, min: 1, ...fixed },
    currency: orderCurrency,
    feeCents: { type: Number, required: true, min: 0, ...fixed },
    feeRule: { type: feeRuleSchema, ...fixed },
    totalCents: { type: Number, required: true, min: 1, ...fixed },
    status: { type: String, enum: BILL_STATUSES, required: true, index: true },
    settlementReference: String,
    settledAt: Date,
    ...refundFields,
    plan: { type: Schema.Types.ObjectId, ref: "Plan" },
    /** The checkout's idempotency key (task 21): a resubmission of the same checkout returns this order. Absent on orders from before then and on plan orders. */
    idempotencyKey: { type: String, ...fixed },
    /** Fingerprint of what that checkout asked for (lib/domain/idempotency.ts), so the key can't be reused for a different order. */
    requestHash: { type: String, ...fixed },
    /**
     * Transactional outbox (task 23): events written in the same update as the change
     * they describe, so neither can happen without the other. Relayed to `outboxevents`
     * (lib/services/outbox.ts) and then removed. Not read with the order.
     */
    outbox: { type: [Schema.Types.Mixed], default: undefined, select: false },
    events: [eventSchema],
  },
  { timestamps: true },
)
oneOrderPerCheckout(billSchema)
withOutbox(billSchema)
withRefund(billSchema)
// The reconciliation checks read recent bills and bookings (lib/services/reconciliation.ts).
billSchema.index({ createdAt: 1 })
export type BillDoc = InferSchemaType<typeof billSchema> & { _id: Types.ObjectId }
export const Bill = model("Bill", billSchema)

const giftOrderSchema = new Schema(
  {
    reference: { type: String, required: true, unique: true, ...fixed },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true, ...fixed },
    vendor: { type: Schema.Types.ObjectId, ref: "Vendor", required: true, index: true, ...fixed },
    /** The shop's name when the order was placed; absent on orders from before it was recorded. */
    vendorName: { type: String, ...fixed },
    recipient: { type: recipientSnapshot, required: true, ...fixed },
    items: { type: [giftItemSnapshot], ...fixed },
    subtotalCents: { type: Number, required: true, ...fixed },
    currency: orderCurrency,
    feeCents: { type: Number, required: true, ...fixed },
    feeRule: { type: feeRuleSchema, ...fixed },
    totalCents: { type: Number, required: true, ...fixed },
    message: { type: String, trim: true, maxlength: 500, ...fixed },
    deliveryDate: { type: Date, required: true, ...fixed },
    voiceNote: { type: Schema.Types.ObjectId, ref: "Media" },
    proofPhotos: [{ type: Schema.Types.ObjectId, ref: "Media" }],
    plan: { type: Schema.Types.ObjectId, ref: "Plan" },
    /** What happened to the money (lib/domain/workflow.ts, giftPaymentMachine). */
    paymentStatus: { type: String, enum: GIFT_PAYMENT_STATUSES, required: true, index: true },
    /** What the shop is doing (giftFulfilmentMachine). Absent until the order is paid. */
    fulfilmentStatus: { type: String, enum: FULFILMENT_STATUSES, index: true },
    ...refundFields,
    /** Deadlines support has been alerted about, at most once each (lib/services/escalations.ts). */
    escalations: [
      new Schema(
        {
          deadline: { type: String, enum: ["acceptance", "dispatch", "delivery"], required: true },
          /** When the missed deadline was first recorded. */
          at: { type: Date, default: () => new Date() },
          /** When a run last claimed sending the alerts; a stale claim without `notifiedAt` is retried. */
          alertingAt: Date,
          /** When the alerts went out. */
          notifiedAt: Date,
        },
        { _id: false },
      ),
    ],
    /** The admin looking after it (lib/services/order-owners.ts); absent until someone takes it. Kept while the order is open, even once it's back with the shop. */
    assignedTo: { type: Schema.Types.ObjectId, ref: "User" },
    assignedAt: Date,
    /** The checkout's idempotency key (task 21): a resubmission of the same checkout returns this order. Absent on orders from before then and on plan orders. */
    idempotencyKey: { type: String, ...fixed },
    /** Fingerprint of what that checkout asked for (lib/domain/idempotency.ts), so the key can't be reused for a different order. */
    requestHash: { type: String, ...fixed },
    /**
     * Transactional outbox (task 23): events written in the same update as the change
     * they describe, so neither can happen without the other. Relayed to `outboxevents`
     * (lib/services/outbox.ts) and then removed. Not read with the order.
     */
    outbox: { type: [Schema.Types.Mixed], default: undefined, select: false },
    events: [eventSchema],
  },
  { timestamps: true },
)
/** The metrics page reads orders by when they were placed (lib/services/metrics.ts). */
giftOrderSchema.index({ createdAt: 1 })
/** An admin's own orders (/admin/orders?view=mine); most orders never have one. */
giftOrderSchema.index({ assignedTo: 1 }, { sparse: true })
oneOrderPerCheckout(giftOrderSchema)
withOutbox(giftOrderSchema)
withRefund(giftOrderSchema)
export type GiftOrderDoc = InferSchemaType<typeof giftOrderSchema> & { _id: Types.ObjectId }
export const GiftOrder = model("GiftOrder", giftOrderSchema)

const bookingSchema = new Schema(
  {
    reference: { type: String, required: true, unique: true, ...fixed },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true, ...fixed },
    vendor: { type: Schema.Types.ObjectId, ref: "Vendor", required: true, index: true, ...fixed },
    /** The provider's name when the booking was made; absent on bookings from before it was recorded. */
    vendorName: { type: String, ...fixed },
    offering: { type: Schema.Types.ObjectId, ref: "Offering", required: true, ...fixed },
    offeringTitle: { type: String, required: true, ...fixed },
    offeringDescription: { type: String, ...fixed },
    category: { type: String, enum: SERVICE_CATEGORIES, required: true, ...fixed },
    recipient: { type: recipientSnapshot, required: true, ...fixed },
    date: { type: Date, required: true, ...fixed },
    timeSlot: { type: String, enum: TIME_SLOTS, required: true, ...fixed },
    notes: { type: String, trim: true, maxlength: 1000, ...fixed },
    priceCents: { type: Number, required: true, ...fixed },
    currency: orderCurrency,
    feeCents: { type: Number, required: true, ...fixed },
    feeRule: { type: feeRuleSchema, ...fixed },
    totalCents: { type: Number, required: true, ...fixed },
    status: { type: String, enum: BOOKING_STATUSES, required: true, index: true },
    ...refundFields,
    proofPhotos: [{ type: Schema.Types.ObjectId, ref: "Media" }],
    /** Short visit report from the provider, e.g. after a wellbeing check-in. */
    reportNote: { type: String, trim: true, maxlength: 1000 },
    plan: { type: Schema.Types.ObjectId, ref: "Plan" },
    /** The checkout's idempotency key (task 21): a resubmission of the same checkout returns this booking. Absent on bookings from before then and on plan bookings. */
    idempotencyKey: { type: String, ...fixed },
    /** Fingerprint of what that checkout asked for (lib/domain/idempotency.ts), so the key can't be reused for a different booking. */
    requestHash: { type: String, ...fixed },
    review: {
      rating: { type: Number, min: 1, max: 5 },
      comment: { type: String, trim: true, maxlength: 1000 },
      createdAt: Date,
    },
    /**
     * Transactional outbox (task 23): events written in the same update as the change
     * they describe, so neither can happen without the other. Relayed to `outboxevents`
     * (lib/services/outbox.ts) and then removed. Not read with the order.
     */
    outbox: { type: [Schema.Types.Mixed], default: undefined, select: false },
    events: [eventSchema],
  },
  { timestamps: true },
)
/**
 * One open booking per provider, day and time slot (roadmap task 18). A database
 * invariant rather than a check in code, so two requests at once can't both get the
 * slot. Dates are stored as 12:00 UTC on the Kosovo day (kosovoDay), so the same day
 * always compares equal. Partial: ended and unpaid bookings don't hold the slot.
 * Needs MongoDB 6.0+ ($in in a partial filter).
 */
bookingSchema.index(
  { vendor: 1, date: 1, timeSlot: 1 },
  { name: BOOKING_SLOT_INDEX, unique: true, partialFilterExpression: { status: { $in: [...SLOT_HOLDING_BOOKING] } } },
)
oneOrderPerCheckout(bookingSchema)
withOutbox(bookingSchema)
withRefund(bookingSchema)
bookingSchema.index({ createdAt: 1 })
export type BookingDoc = InferSchemaType<typeof bookingSchema> & { _id: Types.ObjectId }
export const Booking = model("Booking", bookingSchema)

// ---------------------------------------------------------------- money movements

export const SUBJECT_KINDS = ["bill", "gift", "booking"] as const
export type SubjectKind = (typeof SUBJECT_KINDS)[number]

const transactionSchema = new Schema(
  {
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    subjectKind: { type: String, enum: SUBJECT_KINDS, required: true },
    subjectId: { type: Schema.Types.ObjectId, required: true },
    /** The operation that created this entry; matches the order event it belongs to. */
    correlationId: { type: String, index: true },
    subjectReference: { type: String, required: true },
    description: { type: String, required: true },
    type: { type: String, enum: ["charge", "refund"], required: true },
    amountCents: { type: Number, required: true },
    currency: currencyField,
    /** "test" for cards, or "wallet". */
    provider: { type: String, required: true },
    providerReference: String,
    wallet: { type: Schema.Types.ObjectId, ref: "Wallet" },
    status: { type: String, enum: ["succeeded", "failed"], required: true },
    failureReason: String,
    /** The attempt this entry records. Unique: an attempt is written to the ledger once. */
    attempt: { type: Schema.Types.ObjectId, ref: "PaymentAttempt" },
  },
  { timestamps: true },
)
transactionSchema.index({ subjectKind: 1, subjectId: 1 })
transactionSchema.index({ attempt: 1 }, { unique: true, partialFilterExpression: { attempt: { $exists: true } } })
export type TransactionDoc = InferSchemaType<typeof transactionSchema> & { _id: Types.ObjectId }
export const Transaction = model("Transaction", transactionSchema)

/**
 * pending: written, provider called (or about to be) and no answer recorded yet ·
 * succeeded / failed: the provider's answer · unknown: stayed pending too long, so
 * nobody knows if money moved; support checks the provider for its key.
 */
export const PAYMENT_ATTEMPT_STATUSES = ["pending", "succeeded", "failed", "unknown"] as const
export type PaymentAttemptStatus = (typeof PAYMENT_ATTEMPT_STATUSES)[number]

/**
 * One call to move money for an order: a charge, or a refund of one. Written before the
 * provider is called and given its answer before the `Transaction` ledger entry, so a
 * crash anywhere leaves a record of what was asked and, if known, what happened.
 */
const paymentAttemptSchema = new Schema(
  {
    type: { type: String, enum: ["charge", "refund"], required: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    subjectKind: { type: String, enum: SUBJECT_KINDS, required: true },
    subjectId: { type: Schema.Types.ObjectId, required: true },
    subjectReference: { type: String, required: true },
    description: { type: String, required: true },
    correlationId: String,
    amountCents: { type: Number, required: true, min: 1 },
    currency: currencyField,
    /** "card" goes through the payment provider; "wallet" through the wallet ledger. */
    method: { type: String, enum: ["card", "wallet"], required: true },
    /** Provider name, e.g. "test", or "wallet". */
    provider: { type: String, required: true },
    wallet: { type: Schema.Types.ObjectId, ref: "Wallet" },
    /** Sent to the provider with the request, so a retry of this same attempt can't move money twice. */
    idempotencyKey: { type: String, required: true, unique: true },
    status: { type: String, enum: PAYMENT_ATTEMPT_STATUSES, required: true, default: "pending" },
    providerReference: String,
    failureReason: String,
    /** For a refund: the charge attempt it reverses. */
    refundOf: { type: Schema.Types.ObjectId, ref: "PaymentAttempt" },
    /**
     * For a refund: the charge's ledger entry (`Transaction`) whose remaining amount it
     * reserves. Unique, so at most one refund per charge is in flight or done; a failed
     * refund gives the reservation back (unset in the same update that stores the failure).
     */
    openRefundFor: { type: Schema.Types.ObjectId, ref: "Transaction" },
    completedAt: Date,
    /** When support was told about an `unknown` attempt. Unset until the alert went out, so a failed one is retried. */
    alertedAt: Date,
    /** When the attempt was given up as `unknown`. Kept once it's settled, so support can be told how it ended. */
    flaggedUnknownAt: Date,
    /** When support was told how a once-unknown attempt ended. Unset until sent, so a failed alert is retried. */
    resolvedAlertAt: Date,
    /**
     * Transactional outbox (task 23): events written in the same update as the change
     * they describe, so neither can happen without the other. Relayed to `outboxevents`
     * (lib/services/outbox.ts) and then removed. Not read with the order.
     */
    outbox: { type: [Schema.Types.Mixed], default: undefined, select: false },
  },
  { timestamps: true },
)
paymentAttemptSchema.index({ subjectKind: 1, subjectId: 1, createdAt: 1 })
paymentAttemptSchema.index({ status: 1, createdAt: 1 })
paymentAttemptSchema.index({ type: 1, createdAt: 1 })
export const ONE_REFUND_PER_CHARGE_INDEX = "one_refund_per_charge"
paymentAttemptSchema.index({ openRefundFor: 1 }, { name: ONE_REFUND_PER_CHARGE_INDEX, unique: true, partialFilterExpression: { openRefundFor: { $type: "objectId" } } })
paymentAttemptSchema.index({ provider: 1, providerReference: 1 }, { partialFilterExpression: { providerReference: { $exists: true } } })
export type PaymentAttemptDoc = InferSchemaType<typeof paymentAttemptSchema> & { _id: Types.ObjectId }
withOutbox(paymentAttemptSchema)
export const PaymentAttempt = model("PaymentAttempt", paymentAttemptSchema)

/**
 * received: stored, not handled yet · processed: handled · ignored: nothing to do
 * (unknown type or reference) · failed: handling threw; `lastError` says why, and it can
 * be replayed.
 */
/**
 * received: stored, not handled yet. processing: a worker holds it, until `leaseUntil`.
 * processed: applied (or already true). ignored: an event type nothing acts on, or about
 * no payment of ours. failed: handling threw; it's tried again from `nextAttemptAt`.
 * needs_review: the provider and our records disagree; support decides. dead_letter: out
 * of tries; kept for support and never tried again by itself.
 */
export const PROVIDER_EVENT_STATUSES = ["received", "processing", "processed", "ignored", "failed", "needs_review", "dead_letter"] as const
export type ProviderEventStatus = (typeof PROVIDER_EVENT_STATUSES)[number]

/**
 * A notification from a payment provider (a webhook), stored as received before it is
 * acknowledged or acted on. Unique per provider and event id, so a redelivered event
 * is recognised and handled once. The raw payload is kept for audit.
 */
const providerEventSchema = new Schema(
  {
    provider: { type: String, required: true },
    eventId: { type: String, required: true },
    /** The provider's own event type, kept as sent (e.g. "payment_intent.succeeded"). */
    type: { type: String, required: true },
    /** The provider payment or refund the event is about, when it names one. */
    providerReference: String,
    payload: { type: Schema.Types.Mixed, required: true },
    /** Whether the signature was checked against the raw body. Unverified events are never acted on. */
    signatureVerified: { type: Boolean, required: true },
    status: { type: String, enum: PROVIDER_EVENT_STATUSES, required: true, default: "received" },
    /**
     * Times a worker claimed it, and the last error if one failed. The count is also the
     * claim's identity: only the latest claim may renew the lease or record the outcome.
     */
    attempts: { type: Number, required: true, default: 0, min: 0 },
    lastError: String,
    /** Not tried before this time: a failed event backs off before it's tried again. */
    nextAttemptAt: { type: Date, required: true, default: () => new Date() },
    /**
     * While `processing`: until when the worker handling it may do so undisturbed. The
     * worker renews it as it goes; once it has passed, that worker stopped, and the
     * next one takes the event over.
     */
    leaseUntil: Date,
    processedAt: Date,
    /** The attempt the event was matched to, once handled. */
    attempt: { type: Schema.Types.ObjectId, ref: "PaymentAttempt" },
    /** When support was told about this event (needs review, or dead-lettered). */
    alertedAt: Date,
  },
  { timestamps: true },
)
providerEventSchema.index({ provider: 1, eventId: 1 }, { unique: true })
providerEventSchema.index({ status: 1, nextAttemptAt: 1 })
providerEventSchema.index({ provider: 1, providerReference: 1 }, { partialFilterExpression: { providerReference: { $exists: true } } })
export type ProviderEventDoc = InferSchemaType<typeof providerEventSchema> & { _id: Types.ObjectId }
export const ProviderEvent = model("ProviderEvent", providerEventSchema)

// ---------------------------------------------------------------- notifications

const notificationSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    title: { type: String, required: true },
    body: { type: String, required: true },
    href: String,
    readAt: Date,
    /** Set by senders that may retry (outbox consumers): the same key is only ever delivered once. */
    dedupeKey: String,
  },
  { timestamps: true },
)
notificationSchema.index({ user: 1, createdAt: -1 })
notificationSchema.index({ dedupeKey: 1 }, { unique: true, partialFilterExpression: { dedupeKey: { $type: "string" } } })
export type NotificationDoc = InferSchemaType<typeof notificationSchema> & { _id: Types.ObjectId }
export const Notification = model("Notification", notificationSchema)

// ---------------------------------------------------------------- support messages

/**
 * A message sent from the help page (/help). Signed-in senders are linked to their account,
 * and their name and email are taken from it, not from the form. Open until an admin marks
 * it done. MongoDB removes them once SUPPORT_RETENTION_MS has passed (a year after sending
 * if still open, a year after being marked done), so personal details aren't kept for
 * longer than support needs them.
 */
const supportMessageSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: "User" },
    name: { type: String, required: true, maxlength: 120 },
    email: { type: String, required: true, maxlength: 200 },
    topic: { type: String, enum: SUPPORT_TOPICS, required: true },
    /** An order reference or error reference the sender gave, as typed. */
    reference: { type: String, maxlength: 64 },
    message: { type: String, required: true, maxlength: 2000 },
    status: { type: String, enum: ["open", "done"], default: "open", required: true },
    /** The admin looking after it; absent until someone takes it. */
    assignedTo: { type: Schema.Types.ObjectId, ref: "User" },
    assignedAt: Date,
    /**
     * When support first replied. Not a status of its own: an answered message is still
     * open, and stays under the same retention rule.
     */
    respondedAt: Date,
    respondedBy: { type: Schema.Types.ObjectId, ref: "User" },
    /** When admins were alerted that it was past its reply target (escalateOverdueReplies). */
    overdueAlertedAt: Date,
    doneAt: Date,
    doneBy: { type: Schema.Types.ObjectId, ref: "User" },
    /**
     * Transactional outbox: the `support_message.received` event is written with the
     * message, and `support_message.assigned` with a new owner, so admins are told (and
     * told again on retry) even if telling them fails at first (lib/services/outbox.ts).
     * Not read with the message.
     */
    outbox: { type: [Schema.Types.Mixed], default: undefined, select: false },
  },
  { timestamps: true },
)
withOutbox(supportMessageSchema)
supportMessageSchema.index({ status: 1, createdAt: 1 })
supportMessageSchema.index({ doneAt: 1 }, { expireAfterSeconds: SUPPORT_RETENTION_MS.done / 1000 })
/** Open messages are bounded too; the filter leaves done ones to the index above. */
supportMessageSchema.index({ createdAt: 1 }, { expireAfterSeconds: SUPPORT_RETENTION_MS.open / 1000, partialFilterExpression: { status: "open" } })
export type SupportMessageDoc = InferSchemaType<typeof supportMessageSchema> & { _id: Types.ObjectId }
export const SupportMessage = model("SupportMessage", supportMessageSchema)

/**
 * A problem on the admin problems page (lib/services/problems.ts) that support has dealt
 * with, saying how. Keyed by the problem's own key, so it stays hidden however often
 * it's found again; a different problem on the same order has a different key. Kept for
 * good: it's the record of who decided what about money that didn't add up.
 */
const problemResolutionSchema = new Schema(
  {
    key: { type: String, required: true, unique: true, maxlength: 200 },
    note: { type: String, required: true, maxlength: 500 },
    by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    /** What the problem was and who dealt with it, as they read then, so the record stays readable if those change. */
    title: { type: String, maxlength: 200 },
    reference: { type: String, maxlength: 40 },
    byName: { type: String, maxlength: 120 },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
)
export type ProblemResolutionDoc = InferSchemaType<typeof problemResolutionSchema> & { _id: Types.ObjectId; createdAt: Date }
export const ProblemResolution = model("ProblemResolution", problemResolutionSchema)

/**
 * - pending: waiting to be handled, from `nextAttemptAt` (a new event, a retry, or a consumer waiting for its time);
 * - processing: a worker holds it under a lease (lib/services/outbox.ts);
 * - done: every consumer has handled it;
 * - failed: out of tries (MAX_OUTBOX_ATTEMPTS), left to support, who are alerted once.
 */
export const OUTBOX_EVENT_STATUSES = ["pending", "processing", "done", "failed"] as const

/**
 * Events relayed from the outboxes on orders and payment attempts (task 23), the
 * envelope of roadmap §6.2. A worker handles one under a lease (task 24), and each
 * consumer that handled it is recorded on it, so a retry only runs the ones still
 * owed: consumers deduplicate here, and must also be safe to run twice. Kept 90 days
 * after they're done.
 */
const outboxEventSchema = new Schema(
  {
    _id: { type: String, required: true },
    type: { type: String, required: true },
    version: { type: Number, required: true },
    occurredAt: { type: Date, required: true },
    producer: { type: String, required: true },
    aggregate: { type: { type: String, required: true }, id: { type: String, required: true } },
    correlationId: { type: String, required: true },
    causationId: String,
    data: { type: Schema.Types.Mixed, default: {} },
    status: { type: String, enum: OUTBOX_EVENT_STATUSES, required: true, default: "pending" },
    /** Consumers that have handled it. */
    consumed: { type: [String], default: [] },
    /** Tries that failed, or stopped part way (the worker's lease ran out). A consumer that only waits uses none. */
    attempts: { type: Number, required: true, default: 0, min: 0 },
    /** Not handled before this time: retries back off, and a consumer may ask to wait. */
    nextAttemptAt: { type: Date, required: true, default: () => new Date() },
    /** While processing: the lease, renewed by the worker holding it. Once it has run out, that try counts as stopped. */
    leaseUntil: Date,
    /** While processing: names the claim, so only that worker can renew the lease or record the outcome. */
    leaseToken: String,
    lastError: String,
    completedAt: Date,
    alertedAt: Date,
  },
  { timestamps: true, _id: false },
)
// Due events (pending, by nextAttemptAt), and stopped tries (processing).
outboxEventSchema.index({ status: 1, nextAttemptAt: 1 })
outboxEventSchema.index({ "aggregate.type": 1, "aggregate.id": 1, occurredAt: 1 })
outboxEventSchema.index({ completedAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60, partialFilterExpression: { status: "done" } })
export type OutboxEventDoc = InferSchemaType<typeof outboxEventSchema> & { _id: string }
export const OutboxEvent = model("OutboxEvent", outboxEventSchema)

// ---------------------------------------------------------------- wallets (shared family budget)

const walletSchema = new Schema(
  {
    /** Every user has one personal wallet (referral credit); family wallets are shared between relatives abroad. */
    kind: { type: String, enum: ["personal", "family"], required: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    owner: { type: Schema.Types.ObjectId, ref: "User", required: true },
    members: [
      {
        _id: false,
        user: { type: Schema.Types.ObjectId, ref: "User", required: true },
        joinedAt: { type: Date, default: () => new Date() },
      },
    ],
    /**
     * Always the `balanceAfterCents` of entry number `seq`. Only `postToWallet` moves
     * it, in the same write that commits that entry as `lastEntry`.
     */
    balanceCents: { type: Number, required: true, default: 0, min: 0 },
    /** Number of ledger entries applied to `balanceCents`. Wallets from before the ledger was numbered have none (0). */
    seq: { type: Number, default: 0, min: 0 },
    /** The entry committed with the latest change, kept until its `WalletEntry` row is surely written. */
    lastEntry: Schema.Types.Mixed,
    currency: currencyField,
  },
  { timestamps: true },
)
walletSchema.index({ "members.user": 1 })
walletSchema.index({ owner: 1, kind: 1 })
/** One personal wallet per user, however many requests create it at once. */
export const ONE_PERSONAL_WALLET_INDEX = "one_personal_wallet_per_user"
walletSchema.index({ owner: 1 }, { name: ONE_PERSONAL_WALLET_INDEX, unique: true, partialFilterExpression: { kind: "personal" } })
export type WalletDoc = InferSchemaType<typeof walletSchema> & { _id: Types.ObjectId }
export const Wallet = model("Wallet", walletSchema)

export const WALLET_ENTRY_TYPES = ["top_up", "payment", "refund", "bonus"] as const
export const WALLET_LEDGER_INDEX = "one_entry_per_ledger_position"
export const WALLET_FUNDING_INDEX = "one_entry_per_funding"
export const WALLET_OPERATION_INDEX = "one_entry_per_operation"
export type WalletEntryType = (typeof WALLET_ENTRY_TYPES)[number]

const walletEntrySchema = new Schema(
  {
    wallet: { type: Schema.Types.ObjectId, ref: "Wallet", required: true },
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    type: { type: String, enum: WALLET_ENTRY_TYPES, required: true },
    /** Signed: positive adds to the balance, negative spends from it. */
    amountCents: { type: Number, required: true },
    currency: currencyField,
    balanceAfterCents: { type: Number, required: true },
    description: { type: String, required: true },
    subjectKind: { type: String, enum: ["bill", "gift", "booking"] },
    subjectId: Schema.Types.ObjectId,
    /** Card payment reference for top-ups. */
    providerReference: String,
    /** The top-up this entry posts. Unique, so a top-up can never be credited twice. */
    funding: { type: Schema.Types.ObjectId, ref: "WalletFunding" },
    /**
     * The financial operation this entry posts: a payment attempt's idempotency key for
     * wallet payments and refunds. Unique, so retrying an operation (after a crash, or
     * from two places) finds its entry instead of moving the money again.
     */
    operation: String,
    /** Position in the wallet's ledger, from 1. Entries written before the ledger was numbered have none. */
    seq: { type: Number, min: 1 },
  },
  { timestamps: true },
)
walletEntrySchema.index({ wallet: 1, createdAt: -1 })
/** One entry per position: two writers can't both post on top of the same balance. */
walletEntrySchema.index({ wallet: 1, seq: 1 }, { name: WALLET_LEDGER_INDEX, unique: true, partialFilterExpression: { seq: { $exists: true } } })
walletEntrySchema.index({ funding: 1 }, { name: WALLET_FUNDING_INDEX, unique: true, partialFilterExpression: { funding: { $exists: true } } })
walletEntrySchema.index({ operation: 1 }, { name: WALLET_OPERATION_INDEX, unique: true, partialFilterExpression: { operation: { $type: "string" } } })
export type WalletEntryDoc = InferSchemaType<typeof walletEntrySchema> & { _id: Types.ObjectId }
export const WalletEntry = model("WalletEntry", walletEntrySchema)

/**
 * pending: recorded, card not charged yet (or the outcome never came back) ·
 * charged: the provider took the money, not yet in the wallet · posted: in the ledger ·
 * failed: declined, nothing moved · unknown: stuck in pending; support checks the provider.
 */
export const WALLET_FUNDING_STATUSES = ["pending", "charged", "posted", "failed", "unknown"] as const
export type WalletFundingStatus = (typeof WALLET_FUNDING_STATUSES)[number]

/** One attempt to add money to a wallet, written before the card is charged so no outcome goes unrecorded. */
const walletFundingSchema = new Schema(
  {
    wallet: { type: Schema.Types.ObjectId, ref: "Wallet", required: true },
    /** Who paid. They own the money they put in, even if they later leave the wallet. */
    user: { type: Schema.Types.ObjectId, ref: "User", required: true },
    amountCents: { type: Number, required: true, min: 1 },
    currency: currencyField,
    /** Sent to the provider as the charge reference, so a retried charge can be matched to this attempt. */
    reference: { type: String, required: true, unique: true },
    method: { type: String, enum: ["card"], required: true, default: "card" },
    provider: { type: String, required: true },
    providerReference: String,
    status: { type: String, enum: WALLET_FUNDING_STATUSES, required: true, default: "pending" },
    failureReason: String,
    entry: { type: Schema.Types.ObjectId, ref: "WalletEntry" },
    /** When the payer and support were told about an `unknown` top-up. Unset until sent, so a failed alert is retried. */
    alertedAt: Date,
  },
  { timestamps: true },
)
walletFundingSchema.index({ status: 1, createdAt: 1 })
walletFundingSchema.index({ wallet: 1, createdAt: -1 })
export type WalletFundingDoc = InferSchemaType<typeof walletFundingSchema> & { _id: Types.ObjectId }
export const WalletFunding = model("WalletFunding", walletFundingSchema)

const walletInviteSchema = new Schema(
  {
    wallet: { type: Schema.Types.ObjectId, ref: "Wallet", required: true },
    email: { type: String, required: true, lowercase: true, trim: true },
    invitedBy: { type: Schema.Types.ObjectId, ref: "User", required: true },
    status: { type: String, enum: ["pending", "accepted", "declined", "revoked"], default: "pending", required: true },
  },
  { timestamps: true },
)
walletInviteSchema.index({ email: 1, status: 1 })
walletInviteSchema.index({ wallet: 1, email: 1 })
export type WalletInviteDoc = InferSchemaType<typeof walletInviteSchema> & { _id: Types.ObjectId }
export const WalletInvite = model("WalletInvite", walletInviteSchema)

// ---------------------------------------------------------------- media (delivery photos, voice notes)

const mediaSchema = new Schema(
  {
    owner: { type: Schema.Types.ObjectId, ref: "User", required: true },
    kind: { type: String, enum: ["photo", "voice"], required: true },
    contentType: { type: String, required: true },
    size: { type: Number, required: true },
    /** GridFS file id in the "media" bucket. */
    file: { type: Schema.Types.ObjectId, required: true },
    subjectKind: { type: String, enum: ["gift", "booking"], required: true },
    subjectId: { type: Schema.Types.ObjectId, required: true },
    /** Photos only, from task 26 (lib/domain/photo-checks.ts): the EXIF capture date, read before it is stripped. */
    takenAt: Date,
    /** Photos only: difference hash of the re-encoded picture, to spot one used on another order. */
    hash: String,
    /** What support should look at; empty when nothing looked wrong. */
    concerns: { type: [{ type: String, enum: PHOTO_CONCERNS }], default: undefined },
    /** For a `reused` concern: the earlier photo it matches. */
    similarTo: {
      type: new Schema({ media: Schema.Types.ObjectId, subjectKind: { type: String, enum: ["gift", "booking"] }, subjectId: Schema.Types.ObjectId }, { _id: false }),
      default: undefined,
    },
  },
  { timestamps: true },
)
// The reuse check reads an uploader's recent photo hashes.
mediaSchema.index({ owner: 1, kind: 1, createdAt: -1 })
export type MediaDoc = InferSchemaType<typeof mediaSchema> & { _id: Types.ObjectId }
export const Media = model("Media", mediaSchema)

// ---------------------------------------------------------------- recurring plans


const planSchema = new Schema(
  {
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true, index: true },
    kind: { type: String, enum: ["bill", "gift", "booking"], required: true },
    title: { type: String, required: true },
    recipientId: { type: Schema.Types.ObjectId, ref: "Recipient", required: true },
    interval: { type: String, enum: PLAN_INTERVALS, required: true },
    /** "card" or a wallet id; access is re-checked on every run. */
    payWith: { type: String, required: true, default: "card" },
    /** Next date the bill is paid, the gift arrives or the service happens. */
    nextOccurrence: { type: Date, required: true },
    /** When the runner creates the next order (the occurrence minus a lead time). */
    nextRunAt: { type: Date, required: true },
    status: { type: String, enum: ["active", "paused", "cancelled"], default: "active", required: true },
    bill: { provider: String, providerName: String, accountNumber: String, amountCents: Number },
    /** Currency of the amounts this plan pays; every order it places is in it. */
    currency: currencyField,
    gift: { productId: Schema.Types.ObjectId, quantity: Number, message: String },
    booking: { offeringId: Schema.Types.ObjectId, timeSlot: String, notes: String },
    runs: { type: Number, default: 0 },
    consecutiveFailures: { type: Number, default: 0 },
    lastRunAt: Date,
    lastResult: String,
    /** When the customer last resumed the plan: failures before it don't count toward pausing it again. */
    resumedAt: Date,
    /**
     * Failures in a row from before occurrences were recorded as runs, carried into the
     * count until a run succeeds or the plan is resumed. Captured once, before the plan's
     * first run; 0 for plans that never had a count of their own.
     */
    carriedFailures: Number,
    /** The run whose failures paused the plan, so finishing that run again tells the customer the same thing. */
    pausedByRun: { type: Schema.Types.ObjectId, ref: "PlanRun" },
    /** Idempotency key of the checkout that set the plan up, so retrying that checkout can't make a second plan. */
    checkoutKey: String,
  },
  { timestamps: true },
)
planSchema.index({ status: 1, nextRunAt: 1 })
planSchema.index({ customer: 1, checkoutKey: 1 }, { name: "one_plan_per_checkout", unique: true, partialFilterExpression: { checkoutKey: { $type: "string" } } })
export type PlanDoc = InferSchemaType<typeof planSchema> & { _id: Types.ObjectId }
export const Plan = model("Plan", planSchema)

/**
 * claimed: its order is being placed, or will be once its lease is free ·
 * recorded: the outcome is known; the plan and the customer not yet surely updated · done.
 */
export const PLAN_RUN_STATUSES = ["claimed", "recorded", "done"] as const
export const PLAN_RUN_OUTCOMES = ["placed", "failed", "skipped"] as const
export const ONE_RUN_PER_OCCURRENCE_INDEX = "one_run_per_occurrence"

/**
 * One occurrence of a recurring plan (review finding DC-003), recorded before the plan
 * moves on to its next date, so an occurrence can't be skipped by a run that stops part
 * way: a later run finishes it. The order it places carries the run's key
 * (`plan_run_<id>`), so finishing it again finds that order instead of placing a second.
 */
const planRunSchema = new Schema(
  {
    plan: { type: Schema.Types.ObjectId, ref: "Plan", required: true },
    customer: { type: Schema.Types.ObjectId, ref: "User", required: true },
    /** The date the order is for. One run per plan and occurrence. */
    occurrence: { type: Date, required: true },
    status: { type: String, enum: PLAN_RUN_STATUSES, default: "claimed", required: true },
    /**
     * Until when the runner working on it may do so undisturbed. A run still unfinished
     * after this stopped part way, and the next runner takes it over.
     */
    leaseUntil: { type: Date, required: true },
    /** Times a runner took it on. Also fences off a runner whose lease ran out: only the latest may record the outcome. */
    attempts: { type: Number, default: 0 },
    outcome: { type: String, enum: PLAN_RUN_OUTCOMES },
    /** The order placed (a bill, gift order or booking, by the plan's kind). */
    order: Schema.Types.ObjectId,
    reference: String,
    error: String,
    recordedAt: Date,
    completedAt: Date,
  },
  { timestamps: true },
)
planRunSchema.index({ plan: 1, occurrence: 1 }, { name: ONE_RUN_PER_OCCURRENCE_INDEX, unique: true })
planRunSchema.index({ status: 1, leaseUntil: 1 })
export type PlanRunDoc = InferSchemaType<typeof planRunSchema> & { _id: Types.ObjectId }
export const PlanRun = model("PlanRun", planRunSchema)

// ---------------------------------------------------------------- audit log

/** What an admin did or looked at (DC-013). Names are "subject.verb". */
export const AUDIT_ACTIONS = [
  "bill.settle",
  "bill.refund",
  "vendor.set_status",
  "gift.update",
  "gift.assign",
  "booking.update",
  "refund.retry",
  "user.set_status",
  "user.sign_out_everywhere",
  "user.reset_mfa",
  "jobs.run",
  "gift.view",
  "booking.view",
  "users.list",
  "orders.list",
  "bills.list",
  "refunds.list",
  "vendors.list",
  "support.list",
  "support.assign",
  "support.answer",
  "support.done",
  "support.reopen",
  "problem.resolve",
  "gift.send_to_shop",
] as const
export type AuditAction = (typeof AUDIT_ACTIONS)[number]
/**
 * "requested" is written before a change is attempted (if it can't be written, the change
 * doesn't happen); its outcome follows as a separate entry pointing back at it ("of").
 */
export const AUDIT_OUTCOMES = ["requested", "succeeded", "failed", "denied", "viewed"] as const
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number]
export const AUDIT_TARGET_KINDS = ["bill", "vendor", "gift", "booking", "user", "job", "list", "support", "problem"] as const
/** Long enough for a problem's key (kind plus a payment or event id). */
export const AUDIT_TARGET_ID_MAX = 200
export type AuditTargetKind = (typeof AUDIT_TARGET_KINDS)[number]

/**
 * The admin audit log: append-only and hash-chained. Each entry carries the keyed hash of
 * the one before it (lib/services/audit.ts), so editing, removing or reordering entries
 * directly in the database breaks the chain, which the daily job checks. Through the app,
 * entries can only be added: every update and delete is refused below. Never expires.
 */
const auditEventSchema = new Schema(
  {
    seq: { type: Number, required: true, min: 1 },
    at: { type: Date, required: true },
    actor: {
      type: new Schema(
        {
          id: { type: Schema.Types.ObjectId, ref: "User", required: true },
          role: { type: String, enum: ROLES, required: true },
          /** Name and email when it happened, so the entry still reads right if they change. */
          name: { type: String, maxlength: 120 },
          email: { type: String, maxlength: 200 },
          sessionId: { type: String, maxlength: 64 },
          ip: { type: String, maxlength: 64 },
        },
        { _id: false },
      ),
      required: true,
    },
    action: { type: String, enum: AUDIT_ACTIONS, required: true },
    outcome: { type: String, enum: AUDIT_OUTCOMES, required: true },
    target: {
      type: new Schema(
        {
          kind: { type: String, enum: AUDIT_TARGET_KINDS, required: true },
          id: { type: String, maxlength: AUDIT_TARGET_ID_MAX },
        },
        { _id: false },
      ),
      required: true,
    },
    /** For an outcome: the seq of the "requested" entry it answers. */
    of: Number,
    /** The reason or note the admin gave. */
    reason: { type: String, maxlength: 300 },
    /** Small facts: the new status, a count, an error message. */
    details: Schema.Types.Mixed,
    /** Which key made the hash ("a" for AUDIT_KEY, "s" for SESSION_SECRET). */
    keyId: { type: String, enum: ["a", "s"], required: true },
    prevHash: { type: String, required: true },
    hash: { type: String, required: true },
  },
  { timestamps: false, versionKey: false, minimize: false },
)
auditEventSchema.index({ seq: 1 }, { unique: true })
auditEventSchema.index({ "actor.id": 1, seq: -1 })
auditEventSchema.index({ "target.id": 1, seq: -1 })

const AUDIT_IS_APPEND_ONLY = "The audit log is append-only: entries can't be changed or removed."
for (const op of ["updateOne", "updateMany", "findOneAndUpdate", "findOneAndReplace", "replaceOne", "deleteOne", "deleteMany", "findOneAndDelete"] as const) {
  auditEventSchema.pre(op, { document: false, query: true }, () => {
    throw new Error(AUDIT_IS_APPEND_ONLY)
  })
}
auditEventSchema.pre("deleteOne", { document: true, query: false }, () => {
  throw new Error(AUDIT_IS_APPEND_ONLY)
})
auditEventSchema.pre("save", function () {
  if (!this.isNew) throw new Error(AUDIT_IS_APPEND_ONLY)
})
auditEventSchema.pre("bulkWrite", () => {
  throw new Error(AUDIT_IS_APPEND_ONLY)
})
export type AuditEventDoc = InferSchemaType<typeof auditEventSchema> & { _id: Types.ObjectId }
export const AuditEvent = model("AuditEvent", auditEventSchema)

/**
 * How far the audit log had got when it was last found intact: one document, which only
 * moves forward (`moveCheckpoint` in lib/services/audit.ts). It's kept apart from the job
 * runs because those expire. Never expires.
 */
const auditCheckpointSchema = new Schema(
  {
    _id: { type: String, required: true },
    entries: { type: Number, required: true, min: 1 },
    /** The hash of entry number `entries`, or its first 16 characters if carried over from a job run. */
    head: { type: String, required: true },
    /** When a check last found the log intact. */
    checkedAt: { type: Date, required: true },
  },
  { timestamps: false, versionKey: false },
)
export const AuditCheckpoint = model("AuditCheckpoint", auditCheckpointSchema)

// ---------------------------------------------------------------- rate limits

/**
 * One fixed window of a rate limit (lib/rate-limit.ts), shared by every server. The id is a
 * keyed hash of the limit's key, so emails and IP addresses aren't stored. Removed by
 * MongoDB once the window is over.
 */
const rateLimitSchema = new Schema(
  {
    _id: { type: String, required: true },
    count: { type: Number, required: true },
    resetAt: { type: Date, required: true },
  },
  { timestamps: false, versionKey: false },
)
rateLimitSchema.index({ resetAt: 1 }, { expireAfterSeconds: 0 })
export const RateLimit = model("RateLimit", rateLimitSchema)

// ---------------------------------------------------------------- scheduled jobs

/**
 * One call of a scheduled job (app/api/cron/daily), step by step, so support can see when
 * it last ran and what failed (/admin, /api/health/jobs). Kept for 90 days.
 */
const jobRunSchema = new Schema(
  {
    job: { type: String, required: true },
    status: { type: String, enum: JOB_RUN_STATUSES, default: "running", required: true },
    startedAt: { type: Date, required: true },
    finishedAt: Date,
    steps: [
      new Schema(
        {
          name: { type: String, required: true },
          outcome: { type: String, enum: JOB_STEP_OUTCOMES, required: true },
          ms: Number,
          /** What the step reported (counts), or why it failed or was skipped. */
          result: Schema.Types.Mixed,
          error: String,
        },
        { _id: false },
      ),
    ],
  },
  { timestamps: false },
)
jobRunSchema.index({ job: 1, startedAt: -1 })
jobRunSchema.index({ startedAt: 1 }, { expireAfterSeconds: 90 * 24 * 60 * 60 })
export type JobRunDoc = InferSchemaType<typeof jobRunSchema> & { _id: Types.ObjectId }
export const JobRun = model("JobRun", jobRunSchema)
