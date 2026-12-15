import "server-only"
import { createHash, randomBytes } from "node:crypto"
import { Types } from "mongoose"
import { DEFAULT_CURRENCY, format, money, negate, type Currency, type Money } from "../domain/money"
import {
  User,
  Wallet,
  WalletEntry,
  WalletFunding,
  WalletInvite,
  type SubjectKind,
  type WalletDoc,
  type WalletEntryDoc,
  type WalletEntryType,
  type WalletFundingDoc,
} from "../models"
import { paymentProvider, type ChargeResult } from "../payments"
import { AppError, assertCanPay, ConflictError, currencyOf, notify, notifyAdmins } from "./core"

/**
 * Wallets let relatives abroad pool money for the family back home. A wallet is
 * a payment method like a card: orders paid from it are refunded back into it.
 * Balances only change through the wallet's ledger (see `postToWallet`), so
 * two siblings spending at once can never take the wallet below zero, and a crash
 * can't leave a balance its entries don't explain.
 */

export const MAX_FAMILY_WALLETS = 5
export const MAX_WALLET_MEMBERS = 12
/** Credit both people get when someone joins with an invite. */
export const REFERRAL_BONUS = money(500, DEFAULT_CURRENCY)
/** Below this, members of a family wallet are told to top it up. */
const LOW_BALANCE = money(2000, DEFAULT_CURRENCY)

const oid = (id: string | Types.ObjectId) => (typeof id === "string" ? new Types.ObjectId(id) : id)

/**
 * Matches wallets holding `currency`. Wallets created before currencies were stored
 * have no currency field and hold the default one.
 */
const holding = (currency: Currency) => (currency === DEFAULT_CURRENCY ? { $in: [currency, null] } : currency)

export async function personalWallet(userId: string | Types.ObjectId) {
  const owner = oid(userId)
  const existing = await Wallet.findOne({ owner, kind: "personal" }).lean<WalletDoc>()
  if (existing) return existing
  try {
    const created = await Wallet.create({ kind: "personal", name: "My wallet", owner, members: [{ user: owner }], balanceCents: 0, currency: DEFAULT_CURRENCY })
    return created.toObject() as WalletDoc
  } catch (error) {
    // Created by someone else meanwhile (unique `one_personal_wallet_per_user`): use that one.
    if ((error as { code?: number }).code !== 11000) throw error
    return (await Wallet.findOne({ owner, kind: "personal" }).lean<WalletDoc>())!
  }
}

export async function walletsFor(userId: string) {
  await personalWallet(userId)
  return Wallet.find({ "members.user": oid(userId) }).sort({ kind: -1, createdAt: 1 }).lean<WalletDoc[]>()
}

/** The wallet, if the user belongs to it. Same error as "not found" so ids can't be probed. */
export async function memberWallet(userId: string, walletId: string) {
  if (!Types.ObjectId.isValid(walletId)) throw new AppError("Wallet not found.")
  const wallet = await Wallet.findOne({ _id: walletId, "members.user": oid(userId) }).lean<WalletDoc>()
  if (!wallet) throw new AppError("Wallet not found.")
  return wallet
}

export async function createFamilyWallet(userId: string, name: string) {
  const count = await Wallet.countDocuments({ owner: oid(userId), kind: "family" })
  if (count >= MAX_FAMILY_WALLETS) throw new AppError(`You can create up to ${MAX_FAMILY_WALLETS} family wallets.`)
  return Wallet.create({ kind: "family", name, owner: userId, members: [{ user: userId }], balanceCents: 0, currency: DEFAULT_CURRENCY })
}

// ------------------------------------------------------------------ members

export async function inviteToWallet(userId: string, walletId: string, email: string) {
  const wallet = await memberWallet(userId, walletId)
  if (wallet.kind !== "family") throw new AppError("Only family wallets can be shared.")
  if (wallet.members.length >= MAX_WALLET_MEMBERS) throw new AppError(`A wallet can have up to ${MAX_WALLET_MEMBERS} members.`)

  const invitee = await User.findOne({ email }).select("_id role firstName").lean()
  if (invitee && wallet.members.some((m) => m.user.equals(invitee._id))) throw new AppError("They're already in this wallet.")
  if (invitee && invitee.role !== "customer") throw new AppError("Only customer accounts can join a family wallet.")
  if (await WalletInvite.exists({ wallet: wallet._id, email, status: "pending" })) throw new AppError("An invitation is already waiting for them.")

  await WalletInvite.create({ wallet: wallet._id, email, invitedBy: userId })
  // People without an account see the invitation as soon as they sign up with this email.
  if (invitee) await notify(invitee._id, "You're invited to a family wallet", `Join "${wallet.name}" to share family costs.`, "/wallet")
}

export async function pendingInvitesFor(email: string) {
  return WalletInvite.find({ email, status: "pending" }).populate<{ wallet: WalletDoc }>("wallet").populate("invitedBy", "firstName lastName").lean()
}

export async function respondToInvite(user: { id: string; email: string }, inviteId: string, accept: boolean) {
  const invite = await WalletInvite.findOneAndUpdate(
    { _id: inviteId, email: user.email, status: "pending" },
    { $set: { status: accept ? "accepted" : "declined" } },
    { new: true },
  ).lean()
  if (!invite) throw new AppError("This invitation is no longer available.")
  if (!accept) return null

  const joined = await Wallet.findOneAndUpdate(
    { _id: invite.wallet, "members.user": { $ne: oid(user.id) }, [`members.${MAX_WALLET_MEMBERS - 1}`]: { $exists: false } },
    { $push: { members: { user: oid(user.id), joinedAt: new Date() } } },
    { new: true },
  ).lean<WalletDoc>()
  if (!joined) throw new AppError("You couldn't be added to this wallet. It may be full.")
  const others = joined.members.filter((m) => !m.user.equals(oid(user.id)))
  await Promise.all(others.map((m) => notify(m.user, "New wallet member", `Someone joined "${joined.name}".`, `/wallet/${joined._id}`)))
  return joined
}

export async function leaveWallet(userId: string, walletId: string) {
  const wallet = await memberWallet(userId, walletId)
  if (wallet.kind === "personal") throw new AppError("You can't leave your personal wallet.")
  if (wallet.owner.equals(oid(userId))) throw new AppError("The person who created the wallet can't leave it.")
  await Wallet.updateOne({ _id: wallet._id }, { $pull: { members: { user: oid(userId) } } })
}

// ------------------------------------------------------------------ money

/**
 * The ledger is the record of truth. Every balance change is a `WalletEntry` with the
 * wallet's next number (`seq`) and the balance it leaves (`balanceAfterCents`).
 *
 * The commit point is one compare-and-set on the wallet document: it matches the
 * position read (`seq`) together with every guard (membership, currency), and in the
 * same write moves the balance, advances `seq` and stores the new entry as
 * `lastEntry`. So authorization, the funds check and the balance change are atomic:
 * a member who leaves, or another spend landing first, makes the write match nothing
 * and the writer re-reads. The `WalletEntry` row is then written from `lastEntry`
 * (unique on `{wallet, seq}`); if a crash stops that, the next writer or
 * `reconcileWallets` writes it, so no committed change goes without its entry.
 */
/** Writers that lose the race re-read and try again, backing off a little more each time. */
const MAX_POST_ATTEMPTS = 25
const backOff = (attempt: number) => new Promise((resolve) => setTimeout(resolve, Math.random() * 5 * Math.min(attempt, 10)))

type Draft = {
  user: Types.ObjectId
  type: WalletEntryType
  amount: Money
  description: string
  /** The top-up this posts. */
  funding?: Types.ObjectId
  /** The financial operation this posts (a payment attempt's idempotency key). */
  operation?: string
  extra?: Record<string, unknown>
}
type Posted = { ok: true; entry: WalletEntryDoc; wallet: WalletDoc } | { ok: false; reason: "not_found" | "insufficient_funds" }
type CommittedWallet = WalletDoc & { lastEntry?: WalletEntryDoc | null }

const atSeq = (seq: number) => (seq === 0 ? { $in: [0, null] } : seq)

/** Writes the ledger row for the wallet's last committed change, if a crash left it unwritten. Safe to repeat. */
async function writeLastEntry(wallet: CommittedWallet): Promise<boolean> {
  const last = wallet.lastEntry
  if (!last || (await WalletEntry.exists({ _id: last._id }))) return false
  try {
    await WalletEntry.collection.insertOne(last)
    return true
  } catch (error) {
    if ((error as { code?: number }).code === 11000) return false // written meanwhile
    throw error
  }
}

/**
 * Writes the ledger row of the wallet's last committed change, if a crash left it only
 * on the wallet. Call before treating a missing entry as proof that no money moved.
 */
export async function flushWalletLedger(walletId: string | Types.ObjectId) {
  const wallet = await Wallet.findById(oid(walletId)).lean<CommittedWallet>()
  if (wallet) await writeLastEntry(wallet)
}

/**
 * Appends a change to a wallet's ledger and moves its balance. `guard` narrows which
 * wallet qualifies (membership, currency) and is re-checked in the committing write.
 * Spending refuses to go below zero.
 *
 * A top-up (`draft.funding`) or operation (`draft.operation`) is posted only once:
 * posting it again returns the entry already posted. That check is reliable because
 * every commit first writes the previous commit's entry (`writeLastEntry`) and commits
 * are compare-and-set on `seq`, so of two concurrent posts of the same operation one
 * commits and the other re-reads and finds its entry.
 */
async function postToWallet(walletId: Types.ObjectId, guard: Record<string, unknown>, draft: Draft): Promise<Posted> {
  const filter = { _id: walletId, ...guard }
  for (let attempt = 0; attempt < MAX_POST_ATTEMPTS; attempt++) {
    if (attempt > 0) await backOff(attempt)
    const wallet = await Wallet.findOne(filter).lean<CommittedWallet>()
    if (!wallet) return { ok: false, reason: "not_found" }
    await writeLastEntry(wallet)

    if (draft.funding || draft.operation) {
      const posted = await WalletEntry.findOne(draft.funding ? { funding: draft.funding } : { operation: draft.operation }).lean<WalletEntryDoc>()
      if (posted) return { ok: true, entry: posted, wallet }
    }

    const seq = wallet.seq ?? 0
    const balanceAfter = wallet.balanceCents + draft.amount.amount
    if (balanceAfter < 0) return { ok: false, reason: "insufficient_funds" }
    const now = new Date()
    const entry = {
      _id: new Types.ObjectId(),
      wallet: wallet._id,
      user: draft.user,
      type: draft.type,
      amountCents: draft.amount.amount,
      currency: draft.amount.currency,
      balanceAfterCents: balanceAfter,
      description: draft.description,
      seq: seq + 1,
      ...(draft.funding ? { funding: draft.funding } : {}),
      ...(draft.operation ? { operation: draft.operation } : {}),
      ...draft.extra,
      createdAt: now,
      updatedAt: now,
    } as WalletEntryDoc

    const committed = await Wallet.updateOne({ ...filter, seq: atSeq(seq) }, { $set: { balanceCents: balanceAfter, seq: seq + 1, lastEntry: entry } })
    if (!committed.modifiedCount) continue // someone else committed first, or a guard stopped holding: re-read
    await writeLastEntry({ ...wallet, lastEntry: entry })
    return { ok: true, entry, wallet }
  }
  throw new ConflictError("This wallet is busy right now. Please try again in a moment.")
}

function assertWalletCurrency(wallet: WalletDoc, amount: Money) {
  if (currencyOf(wallet) !== amount.currency) throw new AppError(`This wallet holds ${currencyOf(wallet)}, not ${amount.currency}.`)
}

/** How long a top-up may sit in `pending` (card charge in flight) before support is asked to check it. */
export const STUCK_FUNDING_AFTER_MS = 15 * 60_000

/**
 * Adds money to a wallet by charging the member's card, in three recorded steps:
 *
 * 1. a `WalletFunding` is written as `pending` before the card is charged;
 * 2. the charge outcome moves it to `charged` or `failed`;
 * 3. a charged top-up is posted to the ledger once (unique on the funding) and marked `posted`.
 *
 * Whatever stops it part way, the record says what happened: `settleWalletFundings`
 * posts charged ones and flags pending ones for support. Stored value is a regulated
 * product, so top-ups only run against the test provider until that's cleared.
 */
export async function topUp(userId: string, walletId: string, amount: Money) {
  assertCanPay()
  const card = paymentProvider()
  if (!card.isTest) throw new AppError("Wallet top-ups aren't available yet.")
  const wallet = await memberWallet(userId, walletId)
  assertWalletCurrency(wallet, amount)

  const funding = await WalletFunding.create({
    wallet: wallet._id,
    user: oid(userId),
    amountCents: amount.amount,
    currency: amount.currency,
    reference: `WT-${randomBytes(5).toString("hex").toUpperCase()}`,
    provider: card.name,
  })
  let result: ChargeResult
  try {
    result = await card.charge({ amount, description: `Top-up: ${wallet.name}`, reference: funding.reference, customerId: userId, idempotencyKey: funding.reference })
  } catch {
    throw new AppError(`We couldn't confirm your payment (${funding.reference}). If your card was charged, the money will be added or refunded.`)
  }
  if (!result.ok) {
    await WalletFunding.updateOne({ _id: funding._id, status: { $in: ["pending", "unknown"] } }, { $set: { status: "failed", failureReason: result.reason } })
    throw new AppError(`Your card was declined: ${result.reason}`)
  }
  // A late answer (after the scheduled job marked it unknown) still counts: the provider's word settles it.
  await WalletFunding.updateOne({ _id: funding._id, status: { $in: ["pending", "unknown"] } }, { $set: { status: "charged", providerReference: result.providerReference } })
  await postFunding(funding._id)

  if (wallet.kind === "family") {
    const others = wallet.members.filter((m) => !m.user.equals(oid(userId)))
    await Promise.all(others.map((m) => notify(m.user, `${format(amount)} added to "${wallet.name}"`, "A family member topped up your shared wallet.", `/wallet/${wallet._id}`)))
  }
  return (await Wallet.findById(wallet._id).lean<WalletDoc>())!
}

/**
 * Credits a charged top-up to its wallet and marks it posted. Safe to repeat: the
 * entry is unique per funding. Membership isn't re-checked: the money was paid in
 * while they were a member, so it lands even if they've left since.
 */
async function postFunding(fundingId: Types.ObjectId) {
  const funding = await WalletFunding.findOne({ _id: fundingId, status: { $in: ["charged", "posted"] } }).lean<WalletFundingDoc>()
  if (!funding || funding.status === "posted") return
  const amount = money(funding.amountCents, currencyOf(funding))
  const posted = await postToWallet(
    funding.wallet,
    { currency: holding(amount.currency) },
    { user: funding.user, type: "top_up", amount, description: "Top-up by card", funding: funding._id, extra: { providerReference: funding.providerReference } },
  )
  if (!posted.ok) throw new AppError(`Top-up ${funding.reference} was charged but its wallet is gone. Support has the record.`)
  await WalletFunding.updateOne({ _id: funding._id, status: "charged" }, { $set: { status: "posted", entry: posted.entry._id } })
}

/**
 * Finishes top-ups that stopped part way. Charged ones are posted to their wallet.
 * Pending ones older than STUCK_FUNDING_AFTER_MS never heard back from the card, so
 * nobody knows if money moved: they're marked `unknown` and support is asked to check
 * the provider for the reference. Nothing is credited or refunded on a guess.
 */
export async function settleWalletFundings(now = new Date()) {
  const summary = { posted: 0, unknown: 0 }
  for (const funding of await WalletFunding.find({ status: "charged" }).select("_id").lean()) {
    await postFunding(funding._id)
    summary.posted++
  }
  const flagged = await WalletFunding.updateMany({ status: "pending", createdAt: { $lte: new Date(now.getTime() - STUCK_FUNDING_AFTER_MS) } }, { $set: { status: "unknown" } })
  summary.unknown = flagged.modifiedCount
  // Alerts are tracked apart from the status, so one that failed to send goes out on the next run.
  // Keyed by funding, so a run that overlaps this one, or follows one that stopped before
  // `alertedAt` was written, can't tell anyone twice.
  for (const funding of await WalletFunding.find({ status: "unknown", alertedAt: { $exists: false } }).lean<WalletFundingDoc[]>()) {
    const key = `wallet-funding:${funding._id}`
    await notify(funding.user, `Top-up ${funding.reference} needs checking`, "We couldn't confirm your card payment. If you were charged, the money will be added or refunded.", `/wallet/${funding.wallet}`, `${key}:customer`)
    await notifyAdmins(`Check top-up ${funding.reference}`, `A wallet top-up of ${format(money(funding.amountCents, currencyOf(funding)))} never recorded its card outcome. Check the payment provider for this reference, then credit or refund it.`, key)
    await WalletFunding.updateOne({ _id: funding._id, alertedAt: { $exists: false } }, { $set: { alertedAt: new Date() } })
  }
  return summary
}

/**
 * Checks every wallet's balance against its ledger. A ledger row a crash left
 * unwritten is written from the wallet's `lastEntry`; any other difference is
 * reported to support and left alone, since a balance must never be changed without
 * an entry that explains it.
 *
 * The report is a reminder, on purpose: while the same wallets stay mismatched, support
 * hears about them once per day (UTC), however often or concurrently the job runs. A
 * different set of mismatched wallets is reported again at once.
 */
export async function reconcileWallets(now = new Date()) {
  const summary = { checked: 0, caughtUp: 0, mismatched: [] as string[] }
  const wallets = await Wallet.find().select("_id balanceCents seq lastEntry").lean<CommittedWallet[]>()
  for (const wallet of wallets) if (await writeLastEntry(wallet)) summary.caughtUp++
  const sums = new Map(
    (await WalletEntry.aggregate<{ _id: Types.ObjectId; total: number }>([{ $group: { _id: "$wallet", total: { $sum: "$amountCents" } } }])).map((s) => [s._id.toString(), s.total]),
  )
  for (const wallet of wallets) {
    summary.checked++
    if ((sums.get(wallet._id.toString()) ?? 0) !== wallet.balanceCents) summary.mismatched.push(wallet._id.toString())
  }
  if (summary.mismatched.length) {
    await notifyAdmins(
      "Wallet balances don't match their ledger",
      `${summary.mismatched.length} wallet(s) hold a balance their entries don't add up to: ${summary.mismatched.join(", ")}. Investigate before anyone spends from them.`,
      mismatchKey(summary.mismatched, now),
    )
  }
  return summary
}

/** One reminder per set of mismatched wallets per UTC day. */
function mismatchKey(walletIds: string[], now: Date) {
  const set = createHash("sha256").update([...walletIds].sort().join(",")).digest("hex").slice(0, 16)
  return `wallet-mismatch:${now.toISOString().slice(0, 10)}:${set}`
}

type Subject = { kind: SubjectKind; id: Types.ObjectId; description: string }

/**
 * Spends from a wallet. Fails cleanly (no partial state) when the balance is too low,
 * the wallet holds another currency, or the user isn't a member.
 */
export async function debitWallet(walletId: string | Types.ObjectId, userId: string | Types.ObjectId, amount: Money, subject: Subject, operation?: string) {
  const posted = await postToWallet(
    oid(walletId),
    { "members.user": oid(userId), currency: holding(amount.currency) },
    { user: oid(userId), type: "payment", amount: negate(amount), description: subject.description, operation, extra: { subjectKind: subject.kind, subjectId: subject.id } },
  )
  if (!posted.ok) {
    if (posted.reason === "insufficient_funds") return { ok: false as const, reason: "Not enough money in the wallet" }
    const wallet = await Wallet.findOne({ _id: oid(walletId), "members.user": oid(userId) }).select("currency").lean()
    if (!wallet) return { ok: false as const, reason: "Wallet not available" }
    return { ok: false as const, reason: `This wallet holds ${currencyOf(wallet)}, not ${amount.currency}` }
  }
  await warnIfLow(posted.wallet, posted.entry.balanceAfterCents)
  return { ok: true as const, providerReference: posted.entry._id.toString() }
}

export async function creditWallet(walletId: string | Types.ObjectId, userId: string | Types.ObjectId, amount: Money, type: "refund" | "bonus", description: string, subject?: Subject, operation?: string) {
  const posted = await postToWallet(
    oid(walletId),
    { currency: holding(amount.currency) },
    { user: oid(userId), type, amount, description, operation, extra: subject ? { subjectKind: subject.kind, subjectId: subject.id } : {} },
  )
  if (!posted.ok) return { ok: false as const, reason: "Wallet not found" }
  return { ok: true as const, providerReference: posted.entry._id.toString() }
}

async function warnIfLow(wallet: WalletDoc, balanceCents: number) {
  if (wallet.kind !== "family" || currencyOf(wallet) !== LOW_BALANCE.currency || balanceCents >= LOW_BALANCE.amount) return
  const left = format(money(balanceCents, currencyOf(wallet)))
  await Promise.all(wallet.members.map((m) => notify(m.user, `"${wallet.name}" is running low`, `Only ${left} left. Top it up so family payments keep going.`, `/wallet/${wallet._id}`)))
}

/** Who put how much into a shared wallet: the end of "I always pay, you never do". */
export async function contributions(walletId: Types.ObjectId) {
  return WalletEntry.aggregate<{ _id: Types.ObjectId; toppedUp: number; spent: number }>([
    { $match: { wallet: walletId } },
    {
      $group: {
        _id: "$user",
        toppedUp: { $sum: { $cond: [{ $eq: ["$type", "top_up"] }, "$amountCents", 0] } },
        spent: { $sum: { $cond: [{ $eq: ["$type", "payment"] }, { $multiply: ["$amountCents", -1] }, 0] } },
      },
    },
  ])
}

// ------------------------------------------------------------------ referrals

export async function ensureReferralCode(userId: string) {
  const user = await User.findById(userId).select("referralCode firstName").lean()
  if (!user) throw new AppError("User not found.")
  if (user.referralCode) return user.referralCode
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = `${user.firstName.replace(/[^a-z]/gi, "").slice(0, 6).toUpperCase() || "FAM"}${randomBytes(2).toString("hex").toUpperCase()}`
    try {
      const updated = await User.findOneAndUpdate({ _id: userId, referralCode: { $exists: false } }, { $set: { referralCode: code } }, { new: true }).lean()
      return updated?.referralCode ?? (await User.findById(userId).select("referralCode").lean())!.referralCode!
    } catch {
      // Code collision on the unique index: try another one.
    }
  }
  throw new AppError("Couldn't create an invite code. Please try again.")
}

/**
 * After a referred user's first successful payment, both people get wallet credit
 * (review finding DC-004). Run by the outbox consumer of `payment.succeeded`
 * (lib/services/outbox.ts), so it's retried until it completes, then escalated.
 *
 * The reward is one durable operation: earning it sets `referralRewardedAt` and
 * `referralRewardStatus: owed` in one update, once per user. Each credit and notice has
 * its own fixed key, so running this again, after a partial failure or from two places
 * at once, posts and sends only what's missing. It ends `paid` only when both people are
 * credited and told. A credit that can't be posted throws, so the consumer retries it.
 */
export async function rewardReferral(customerId: Types.ObjectId | string) {
  const owed = { _id: oid(customerId), referredBy: { $exists: true } }
  // Earned once: the first successful payment claims it.
  await User.updateOne({ ...owed, referralRewardedAt: { $exists: false } }, { $set: { referralRewardedAt: new Date(), referralRewardStatus: "owed" } })
  const user = await User.findOne({ ...owed, referralRewardStatus: "owed" }).select("firstName referredBy").lean()
  if (!user?.referredBy) return

  const [mine, theirs] = await Promise.all([personalWallet(user._id), personalWallet(user.referredBy)])
  const credits = [
    creditWallet(mine._id, user._id, REFERRAL_BONUS, "bonus", "Welcome bonus for joining with an invite", undefined, referralKey(user._id, "welcome")),
    creditWallet(theirs._id, user.referredBy, REFERRAL_BONUS, "bonus", `Thank you: ${user.firstName} joined with your invite`, undefined, referralKey(user._id, "thanks")),
  ]
  // Both are let finish before a failure is reported, so nothing is left running when the consumer retries.
  for (const posted of await Promise.allSettled(credits)) {
    if (posted.status === "rejected") throw posted.reason
    if (!posted.value.ok) throw new AppError(`Couldn't post the referral credit for ${user._id}: ${posted.value.reason}`)
  }
  await notify(user.referredBy, `You earned ${format(REFERRAL_BONUS)}`, `${user.firstName} made their first payment. The credit is in your wallet.`, "/wallet", referralKey(user._id, "thanks"))
  await notify(user._id, `${format(REFERRAL_BONUS)} welcome credit`, "Thanks for joining with an invite. The credit is in your wallet.", "/wallet", referralKey(user._id, "welcome"))
  await User.updateOne({ _id: user._id, referralRewardStatus: "owed" }, { $set: { referralRewardStatus: "paid" } })
}

/** The fixed identity of one half of a referral reward: its wallet entry's operation and its notice's dedupe key. */
const referralKey = (referredUser: Types.ObjectId, half: "welcome" | "thanks") => `referral_${half}_${referredUser}`
