import { timingSafeEqual } from "node:crypto"
import { connectDB } from "@/lib/db"
import { env } from "@/lib/env"
import { isEnabled } from "@/lib/features"
import { newRef, withLogContext } from "@/lib/log"
import { checkAuditChain } from "@/lib/services/audit"
import { releaseAbandonedBookingHolds } from "@/lib/services/booking-holds"
import { escalateMissedDeadlines } from "@/lib/services/escalations"
import { runJob } from "@/lib/services/job-runs"
import { retryProviderEvents, settlePaymentAttempts } from "@/lib/services/payment-records"
import { runOutbox } from "@/lib/services/outbox"
import { reconcileOrders } from "@/lib/services/reconciliation"
import { runDuePlans } from "@/lib/services/plans"
import { sendBirthdayReminders } from "@/lib/services/reminders"
import { escalateOverdueReplies } from "@/lib/services/support"
import { reconcileWallets, settleWalletFundings } from "@/lib/services/wallet"

export const dynamic = "force-dynamic"

/**
 * Runs recurring plans and birthday reminders, alerts support about gift orders
 * that missed a fulfilment deadline and help-page messages past their reply target, and releases booking slots held by bookings
 * whose placement was interrupted (settled from the payment ledger). It also finishes wallet top-ups that
 * stopped part way and checks every wallet balance against its ledger. Provider events are worked through under leases: ones left unhandled are taken over, failed ones retried with backoff, and ones out of tries dead-lettered with one alert to support. Outbox events are relayed and handled under leases too (orders move on from payments their checkout didn't finish), and the tries of workers that stopped part way are counted. Payment attempts with an answer but no
 * ledger entry get one, and attempts that never got an answer are flagged for support. Orders whose status disagrees with the
 * ledger (paid with no charge, charged but never paid, charged twice or the wrong amount, a refund missing, a paid gift never
 * sent to the shop) are reported to support once each (lib/services/reconciliation.ts). Deadlines fall at any hour, so schedule it at
 * least hourly in production (.github/workflows/scheduled-jobs.yml); a daily run alerts up to a day late. Call it from a scheduler with `Authorization: Bearer $CRON_SECRET`.
 * Running it more often, or twice at once, is safe: plans, provider events and outbox events are claimed atomically, and every
 * reminder and alert is keyed (`dedupeKey`), so it's sent once even when runs overlap or one stops after sending. The one
 * repeat is on purpose: wallets whose balance doesn't match their ledger are reported to support once a day until fixed.
 *
 * Every run is recorded step by step (lib/services/job-runs.ts). A failing step doesn't stop
 * the steps that don't depend on it; support is alerted, and the route answers 500 so the
 * scheduler shows the run as failed. /api/health/jobs says whether runs are keeping up.
 */
export async function GET(request: Request) {
  const secret = env().CRON_SECRET
  const given = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
  const ok = Boolean(secret) && given.length === secret!.length && timingSafeEqual(Buffer.from(given), Buffer.from(secret!))
  if (!ok) return new Response("Unauthorized", { status: 401 })

  return withLogContext({ ref: newRef(), job: "daily", vercelId: request.headers.get("x-vercel-id")?.slice(0, 100) ?? undefined }, () => runDaily())
}

async function runDaily() {
  await connectDB()
  const run = await runJob("daily", [
    { name: "plans", run: () => (isEnabled("plans") ? runDuePlans() : Promise.resolve("disabled")) },
    { name: "reminders", run: () => sendBirthdayReminders() },
    { name: "deadlines", run: () => escalateMissedDeadlines() },
    { name: "supportReplies", run: () => escalateOverdueReplies() },
    // Provider events first, so their answers settle attempts and top-ups before any is given up as unknown;
    // then payments, so bookings below are settled from a complete ledger.
    { name: "providerEvents", run: () => retryProviderEvents() },
    { name: "payments", run: () => settlePaymentAttempts(), after: ["providerEvents"] },
    // Then outbox events: orders whose checkout stopped after the payment's answer move on from it.
    { name: "outbox", run: () => runOutbox(), after: ["payments"] },
    { name: "bookingHolds", run: () => releaseAbandonedBookingHolds(), after: ["payments", "outbox"] },
    // Last of the money steps: orders whose status disagrees with the ledger, once the steps above have had their go.
    { name: "reconciliation", run: () => reconcileOrders(), after: ["payments", "outbox", "bookingHolds"] },
    { name: "walletFundings", run: () => settleWalletFundings(), after: ["providerEvents"] },
    {
      name: "wallets",
      run: async () => {
        const wallets = await reconcileWallets()
        return { checked: wallets.checked, caughtUp: wallets.caughtUp, mismatched: wallets.mismatched.length }
      },
      after: ["walletFundings"],
    },
    // The admin audit log's hash chain; the head it reports ends up in this response, outside the database.
    { name: "auditLog", run: () => checkAuditChain() },
  ])
  // The scheduler prints this in a run log anyone may be able to read: counts, and which step
  // failed, but never an error's text. That's in Operations, the admins' notice and the server log.
  const body = Object.fromEntries(run.steps.map((s) => [s.name, s.outcome === "ok" ? s.result : { [s.outcome]: true }]))
  return Response.json(body, { status: run.ok ? 200 : 500 })
}
