import { timingSafeEqual } from "node:crypto"
import { connectDB } from "@/lib/db"
import { env } from "@/lib/env"
import { isEnabled } from "@/lib/features"
import { releaseAbandonedBookingHolds } from "@/lib/services/booking-holds"
import { escalateMissedDeadlines } from "@/lib/services/escalations"
import { retryProviderEvents, settlePaymentAttempts } from "@/lib/services/payment-records"
import { runOutbox } from "@/lib/services/outbox"
import { runDuePlans } from "@/lib/services/plans"
import { sendBirthdayReminders } from "@/lib/services/reminders"
import { reconcileWallets, settleWalletFundings } from "@/lib/services/wallet"

/**
 * Runs recurring plans and birthday reminders, alerts support about gift orders
 * that missed a fulfilment deadline, and releases booking slots held by bookings
 * whose placement was interrupted (settled from the payment ledger). It also finishes wallet top-ups that
 * stopped part way and checks every wallet balance against its ledger. Provider events are worked through under leases: ones left unhandled are taken over, failed ones retried with backoff, and ones out of tries dead-lettered with one alert to support. Outbox events are relayed and handled under leases too (orders move on from payments their checkout didn't finish), and the tries of workers that stopped part way are counted. Payment attempts with an answer but no
 * ledger entry get one, and attempts that never got an answer are flagged for support. Deadlines fall at any hour, so schedule it at
 * least hourly in production; a daily run alerts up to a day late. Call it from a scheduler (Vercel
 * Cron, GitHub Actions, crontab) with `Authorization: Bearer $CRON_SECRET`.
 * Running it more often, or twice at once, is safe: plans, provider events and outbox events are claimed atomically, and every
 * reminder and alert is keyed (`dedupeKey`), so it's sent once even when runs overlap or one stops after sending. The one
 * repeat is on purpose: wallets whose balance doesn't match their ledger are reported to support once a day until fixed.
 */
export async function GET(request: Request) {
  const secret = env().CRON_SECRET
  const given = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
  const ok = Boolean(secret) && given.length === secret!.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret!))
  if (!ok) return new Response("Unauthorized", { status: 401 })

  await connectDB()
  const plans = isEnabled("plans") ? await runDuePlans() : "disabled"
  const reminders = await sendBirthdayReminders()
  const deadlines = await escalateMissedDeadlines()
  // Provider events first, so their answers settle attempts before any is given up as unknown;
  // then payments, so bookings below are settled from a complete ledger.
  const providerEvents = await retryProviderEvents()
  const payments = await settlePaymentAttempts()
  // Then outbox events: orders whose checkout stopped after the payment's answer move on from it.
  const outbox = await runOutbox()
  const bookingHolds = await releaseAbandonedBookingHolds()
  const walletFundings = await settleWalletFundings()
  const wallets = await reconcileWallets()
  return Response.json({ plans, reminders, deadlines, providerEvents, payments, outbox, bookingHolds, walletFundings, wallets: { checked: wallets.checked, caughtUp: wallets.caughtUp, mismatched: wallets.mismatched.length } })
}
