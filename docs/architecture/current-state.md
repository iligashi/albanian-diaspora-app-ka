# Current state of the system

> Baseline for roadmap task 1. Written from the code on `main` at `67a468f` (v1.2.0).
> Everything here was read from the repository. Anything about the live deployment is
> marked **Not verified**: it has to be checked against the real environment, not inferred
> from code.

Related documents:

- [Route map](route-map.md): every route, server action and handler, mapped to its use case and target module.
- [Data ownership](data-ownership.md): every collection, its owner, who writes to it, and its indexes.

## 1. Summary

DiasporaConnect is a single Next.js 15 (App Router) application backed by MongoDB through
Mongoose. It has three roles (customer, vendor, admin) and three order types:

- bill payments
- gift orders
- service bookings

On top of those it has recurring plans, shared family wallets with referral credit, and
delivery-proof media.

The code is already in a fairly good place on some roadmap principles:

- Money is integer minor units with an explicit `currency` on every record, computed through the `Money` value object (`lib/domain/money.ts`).
- Orders snapshot the recipient (with their notes for vendors), the line items (name, category, description, price), the shop or provider name and the pricing. Those fields are immutable after creation (task 14).
- Order lifecycles are explicit state machines with compare-and-set transitions.
- Wallet balances are a projection of a numbered, append-only ledger; top-ups are recorded before the card is charged (task 19).
- Plans are claimed atomically.
- Media is served only to the parties on the order.

Its main gaps against the roadmap:

- There is no real payment integration.
- Order creation and charging are not idempotent.
- Card refunds have no database-enforced invariants. Booking slots have one since task 18, wallet ledgers since task 19.
- Side effects run inline instead of through an outbox.
- Authorization is role checks plus per-query scoping, not a policy layer.

## 2. Runtime and stack

| Concern | Today |
|---|---|
| Framework | Next.js 15.5 App Router, React 19, Server Components and Server Actions |
| Language | TypeScript strict |
| Database | MongoDB through Mongoose 8. `MONGODB_URI=memory` starts mongodb-memory-server with seed data (refused when `NODE_ENV=production`). |
| Validation | zod schemas in `lib/validation.ts`, applied by `parseForm` in every server action |
| Auth | Custom: bcrypt (12 rounds) plus an HS256 JWT in the `dc_session` cookie (httpOnly, `SameSite=Lax`, secure in production, 7 days; an admin's session ends after 12 hours) |
| Payments | `lib/payments.ts` interface with one implementation, `test`, which approves everything |
| Files | MongoDB GridFS bucket `media` |
| Jobs | `GET /api/cron/daily` (bearer `CRON_SECRET`) runs plans, reminders, deadline alerts and payment/outbox recovery as separate steps (`lib/services/job-runs.ts`). Each run is recorded in `jobruns`; a failed step skips only the steps that depend on it, alerts admins once a day per step, and makes the route answer 500. `.github/workflows/scheduled-jobs.yml` calls it hourly. `/api/health/jobs` and the admin home page say whether it is keeping up. |
| Rate limiting | Fixed window in MongoDB (`ratelimits`), shared by every instance |
| Observability | Structured JSON logs (`lib/log.ts`, DC-014): level, scope, message and a reference per action, scheduled run and webhook; secrets and emails scrubbed. Unexpected errors show people a reference to quote; page errors show Next's digest, logged by `instrumentation.ts`. Business metrics on admin → Metrics (`lib/services/metrics.ts`): gift orders placed and paid, delivery on time, median times to accept and deliver, sales and fees kept, payment failures, new and repeat customers, busiest shops and support's backlog, over 7, 30 or 90 days against the period before, by Kosovo day. Read live from the database; no events or warehouse. No error tracker or tracing yet; `/api/health` pings the DB and reports the deployed commit; `/api/health/jobs` reports the scheduled job; `.github/workflows/deploy-check.yml` smoke-checks every production deploy (`lib/ops/smoke.ts`) |
| Backups | `npm run db:backup` / `db:restore` (`lib/ops/backup.ts`): logical, checksummed, GridFS included. No managed backups on the free tier; see `docs/operations/backups-and-recovery.md` |
| CI | GitHub Actions: lint, typecheck, unit tests, integration tests (memory DB), build |
| Tests | 22 unit tests (`*.test.ts`) and 25 integration tests (`*.itest.ts`). There are no E2E tests. |

## 3. Code structure today

```text
app/                    routes, layouts, pages, server actions (per area)
  (auth)/               login, register and their actions
  (app)/                signed-in area; customer, vendor, admin pages and actions
  api/cron/daily        scheduled job entry point
  api/health            liveness / DB ping, deployed commit
  api/health/jobs       is the scheduled job keeping up
  media/[id]            authorised media streaming
  signout               clears a stale session cookie
lib/
  domain/               pure rules: workflow state machines, plans, catalog constants, occasions
  services/             use cases plus persistence: orders, wallet, plans, media, vendor, admin, reminders, core
  models.ts             all Mongoose schemas in one file
  queries.ts, vendor-queries.ts, catalog-queries.ts, report.ts   read models for pages
  auth/                 session, token, password, redirect
  payments.ts, money.ts, env.ts, db.ts, actions.ts, rate-limit.ts, validation.ts
middleware.ts           coarse role gate per URL prefix
```

`lib/domain` is already free of Next and Mongoose imports. `lib/services` mixes application
logic with persistence and imports models from other areas directly. No module boundaries
are enforced.

## 4. Authentication and sessions

- **Login** (`app/(auth)/actions.ts`):
  - Rate limited at 8 attempts per 15 minutes per IP and email, 40 per IP across emails, and 50 an hour per account from browsers that haven't signed in to it before (the `dc_device` cookie, 180 days, says which have; it grants nothing else). Shared by every instance (DC-013). IPv6 addresses count by /64.
  - Unknown emails are checked against a dummy hash, so timing doesn't reveal which emails exist.
  - `next` is validated by `safeRedirectPath`.
- **Session:**
  - A signed JWT holding `sub`, `sid`, `role` and `name`. `sid` names a server-side record in `sessions` (`lib/services/sessions.ts`, DC-013) with the browser's user agent (no IP), last activity and expiry (deleted by a TTL index).
  - `getCurrentUser` re-reads the user from the DB on every request and checks the session is still open, so a disabled account or an ended session loses access at once.
  - Sessions end on sign-out, on "Sign out" or "Sign out everywhere else" in Settings, for every other browser when the password changes, for every browser when an admin disables the account or uses "Sign out everywhere" (admin → Users). Tokens without `sid` (issued before DC-013) sign nobody in.
  - `requireUser(...roles)` uses the role from the DB, not the role in the token.
- **Two-step sign-in** (DC-013, `lib/services/mfa.ts`): authenticator-app codes (TOTP, `lib/auth/totp.ts`) plus 10 single-use recovery codes, set up in Settings by scanning a QR code (drawn on our own server by `lib/auth/qr.ts`, so the secret never goes to an outside QR service) or typing the key. Secrets are AES-256-GCM encrypted and recovery codes HMAC-hashed with keys from `MFA_KEY` (or `SESSION_SECRET` until it's set). Codes can't be replayed (last accepted time step is stored), and each person gets 10 tries per 15 minutes and 50 wrong codes a day; hitting either limit warns them. Setup asks for the current password first. With it on, sign-in asks for a code after the password (`/login/verify`, via a 5-minute challenge cookie). Admins must have it, entered for the session, outside local development; sensitive admin actions need a code from the last 15 minutes (`requireStepUp`). When one is refused for that, the page asks for a code in place and then runs the same action again, keeping what was typed, such as a reason (`components/shared/step-up.tsx`); closing the prompt leaves a link to `/confirm`. Another admin can reset it for a lost phone.
- **Help and contact** (`/help`, `lib/services/support.ts`): a public page of answers drawn from the app's own rules (deadlines, fees, order steps; answers for switched-off features are hidden) and a contact form that works signed out, for people who can't sign in. Messages go to Admin → Support messages. Every admin is notified through the outbox (`support.announce-message`): the message is stored with its event, so the sender is done once it's stored, and a notice that fails is retried, then alerted like any failed event. A signed-in sender's name and email come from their account. Limited to 5 messages an hour per address and per account, plus a hidden field that catches bots. Admins work through queues (needs a reply, answered, mine, done): one takes a message or gives it to another, replies by email, and marks it answered, then done; a done message can be reopened. Each step stores who and when, and the page shows how long the reply and the resolution took. Two admins can't take the same message: a change is refused if the owner isn't the one the page showed. Every step is step-up and audited, and so is opening a queue. Each topic has a reply target (`SUPPORT_REPLY_TARGET_HOURS`; [escalation plan](../operations/escalation-plan.md)): a message past it is marked on the page, and the scheduled job's `supportReplies` step alerts every admin once. Messages are deleted a year after they're sent if still open, or a year after they're marked done (`SUPPORT_RETENTION_MS`; data-ownership.md).
- **Audit log** (DC-013, `lib/services/audit.ts`, admin → Audit log): every admin change is recorded before it runs (if the entry can't be written, the change doesn't happen) and again with how it ended (succeeded, denied for want of a fresh code, or failed); opening a page with customers' or shops' personal data is recorded too (a search without its text). Entries name the admin, their session and IP, the record and the reason. They are numbered and chained with an HMAC keyed from `AUDIT_KEY` (or `SESSION_SECRET` until it's set), the app refuses every update and delete, and the daily job re-checks the whole chain and alerts support if anything was edited, removed, reordered or copied in, or the newest entries are gone. `npm run audit:verify` checks it by hand ([steps](../operations/audit-log-verification.md)).
- **Middleware** gates URL prefixes by the role in the token. This is only a first line of defence; every page and action calls `requireUser` again.
- **Not present yet:**
  - email verification
  - password reset
  - suspicious-login monitoring
- **CSRF:** Server Actions rely on Next's built-in Origin check. Cron uses a bearer secret with a constant-time compare.

## 5. Authorization

There are two mechanisms:

1. **Role gate:** `requireUser("customer" | "vendor" | "admin")` at the top of each page and action.
2. **Resource scoping in queries.** Each list and detail query filters on the current user:
   - customer queries filter by `customer: user.id` or `owner: user.id`;
   - vendor queries resolve the vendor from `user` and filter by `vendor: vendor._id`;
   - wallets go through `memberWallet()`;
   - order mutations go through `assertOrderAccess()`.

   A missing resource and a forbidden one return the same response, so ids can't be probed.

Gaps:

- There is no capability or policy layer. The rules are spread across pages and services, and there are no dedicated tests for cross-account access (horizontal escalation).
- `assertOrderAccess` for vendors doesn't check `vendor.status`. **A suspended vendor can still accept, fulfil and add proof to their existing orders.** New writes to their catalogue are blocked.
- Admin is a single all-powerful role, behind two-step sign-in and step-up for sensitive actions (DC-013). Every admin change and look at customers' personal data goes into an append-only, hash-chained audit log (DC-013). It has no reason codes beyond a free-text refund note.

## 6. Domain workflows

### 6.1 Order state machines (`lib/domain/workflow.ts`)

| Machine | States | Terminal states | Transitions that refund |
|---|---|---|---|
| Bill | awaiting_payment → paid / payment_failed → settled / refunded | settled, refunded | paid → refunded (admin) |
| Gift payment (`paymentStatus`) | awaiting_payment → paid / payment_failed → paid → refunded (system only) | refunded | none (it records the refund) |
| Gift fulfilment (`fulfilmentStatus`, from payment) | pending_acceptance → accepted → preparing → ready → dispatched → delivered; pending_acceptance → rejected / cancelled; accepted…ready → cancelled (admin); accepted…dispatched → exception → preparing / dispatched / delivered / cancelled (admin) | delivered, rejected, cancelled | rejected, cancelled |
| Booking | awaiting_payment → requested / payment_failed → confirmed → in_progress → completed; requested → declined / cancelled; confirmed → cancelled | completed, declined, cancelled | declined, cancelled |

The full transition tables and diagrams are generated into [state-machines.md](state-machines.md).

- `validateMachine` checks each machine when it is defined:
  - only the system moves an unpaid order;
  - terminal states have no way out;
  - every state is reachable and can still finish;
  - refunds end the order, and a shop or support refund needs a reason.
- `transition()` in `lib/services/core.ts` checks the rule, the reason and any guard (a gift needs a delivery photo before `delivered`). It then runs `findOneAndUpdate({_id, <field>: expected, ...where})`. That compare-and-set means concurrent transitions can't both win. Gift fulfilment changes also require `paymentStatus: "paid"`.
- Refusals throw a `TransitionError` with a stable `code`: `not_allowed`, `reason_required`, `guard_failed` or `stale_state`. Server actions return it as `ActionState.code`.
- Each transition appends `{machine, from, status, actor, by, note, correlationId, at}` to an embedded `events` array. The charge or refund it causes carries the same `correlationId` in the ledger.
- Fulfilment deadlines (accept, out for delivery, delivered; `lib/domain/deadlines.ts`) drive the support queue. `escalateMissedDeadlines` (run by `/api/cron/daily`) records each missed deadline on the order once (`escalations`) and alerts support. It never cancels or refunds.
- Every (from, to, actor) combination is tested against a hand-written spec (`lib/domain/order-machines.test.ts`). Races between two actors are tested against a real database (`lib/services/order-transitions.itest.ts`).
- Gift orders from before task 16 have a single `status`; `npm run backfill:fulfilment` splits it. Their old events keep the old status names.

### 6.1a How payments work today (roadmap DC-00)

Every way money moves is labelled as one of four capabilities (`paymentCapabilities` in `lib/domain/card-payments.ts`), and the app never shows a payment as live unless it is. Admins see the current list on the admin overview under "Payments on this deployment".

| What | Today | Labelled where |
|---|---|---|
| Card payments at checkout | **Simulated** outside production (the test provider approves at once; no money moves). **Unavailable** in production until a real provider exists: checkout refuses card orders. **Live** only in production with a provider that moves real money. | The checkout card option ("Simulated: approved at once, no money moves" / "Not available yet"), the note under it, the banner on staging and demo, the admin overview |
| Refunds to card | The same as card payments: they reverse the provider's own charges | The admin overview |
| Wallet top-ups (feature off for the pilot) | The same as card payments | The wallet page note, the admin overview |
| Paying bills to providers (feature off for the pilot) | **Manual**: support pays each provider by hand and records their receipt; nothing is paid automatically | The admin overview and bill queue |

Charges and refunds by a provider that moves no money (`isSimulatedProvider`) are tagged "Simulated, no money moved" on the customer's Payments page and in an order's money movements for admins, and the admin "Payment volume" says so.

### 6.2 Order placement (`lib/services/orders.ts`)

Bills, gifts and bookings all follow the same sequence:

0. If the checkout sent an idempotency key (every checkout form does, since task 21) and this customer already placed an order with it, return that order: same status, no new charge. The action still makes the plan and attaches the voice note if the order is paid, in case the first submission failed before them; both happen once per checkout (unique `{customer, checkoutKey}` on plans, conditional voice note update). Opening the checkout again is a new checkout with a new key. A key reused for a different request (its fingerprint, `requestHash`, differs) is refused. Two submissions at the same moment are settled by the unique index `one_order_per_checkout`: the loser gets the winner's order. Plan orders have no key: each occurrence is already claimed once (6.4).
1. Validate ownership of the recipient and that the product or offering is active and the vendor approved.
2. `create` the order in `awaiting_payment`, with recipient and item snapshots and the subtotal, fee, total and fee rule from the quote in `lib/domain/pricing.ts` (the same function the checkout form uses).
3. Charge synchronously with `charge()`, using the card provider or a wallet debit. Since task 20 it first writes a `PaymentAttempt` (`pending`, with a fresh idempotency key that is sent to the provider), stores the answer on it (`succeeded` / `failed`), then writes the `Transaction` linked to it (unique per attempt).
4. Transition to `requested` or `paid` (a gift's payment, which also starts its fulfilment at `pending_acceptance`), or to `payment_failed`.
5. Notify the vendor or the admins inline.

### 6.3 Refunds

- `refund()` finds the succeeded charge, subtracts any succeeded refunds, and refunds the rest to the card provider or credits the wallet. Like a charge, it is recorded as a `PaymentAttempt` (`type: refund`, `refundOf` the charge attempt) before the provider is called, then as a `Transaction`.
- **One refund per charge, even under concurrency (review finding DC-001).** The refund attempt reserves the charge in the same insert that creates it: `openRefundFor` is the charge's `Transaction` id, unique (`one_refund_per_charge`). So at most one refund per charge is ever in flight or done.
  - A caller that loses the race, or calls again after a crash, resumes the open refund with its own idempotency key. The provider, or the wallet ledger (DC-002), moves the money once however often it's asked.
  - A failed refund gives the reservation back in the same update that stores the failure, so it can be tried again.
  - A refund from before reservations that is still open blocks a new one until it's settled.
  - The amount left is read from the ledger, so `refund()` first writes any ledger row a crash kept out of it: a charge or refund that stored its answer but not its `Transaction` (one row per attempt, so this can't double one).
  - Tested by `refund-reservation.itest.ts`, including a randomised check: over bursts of concurrent refunds with random provider failures, a charge is refunded at most once, and fully once a refund succeeds.
- `settlePaymentAttempts` in the scheduled job writes the `Transaction` for any attempt that has an answer but lost its ledger write, and marks attempts still `pending` after 15 minutes as `unknown`, alerting support to check the provider for the key. The alert is tracked separately (`alertedAt`), so one that fails to send is retried. An answer that arrives after an attempt was marked `unknown` still settles it, and the ledger is always written from the stored answer. Wallet top-ups follow the same rules. It runs before bookings are released, so they're settled from a complete ledger.
- Provider notifications have a home: `ProviderEvent`, unique on `{provider, eventId}`, stored by `recordProviderEvent` before anything acts on it (a redelivery comes back as a duplicate). Unverified events are kept as `ignored`.
- Since task 22, `POST /api/webhooks/[provider]` is the inbox (`app/api/webhooks/[provider]/route.ts`, adapters in `lib/webhooks.ts`):
  - The signature (HMAC-SHA256 over `timestamp.rawBody`, 5-minute window, `lib/domain/webhook-signature.ts`) is checked on the raw body before it's parsed. A request that fails gets 401 and nothing is stored. Bodies over 64 KB get 413; the body is read in chunks and reading stops at the limit, even when no length is declared.
  - The event is stored once, then handled by `processProviderEvent`. A redelivery is acknowledged as a duplicate and not handled again.
  - Handling settles a pending or `unknown` attempt with the provider's answer (writing the ledger once). When an attempt support was told was `unknown` gets settled, by a webhook or a late answer, support is told how it ended; that alert is tracked on the attempt (`flaggedUnknownAt`, `resolvedAlertAt`) and retried by the scheduled job, and marks an event that agrees with our records `processed`.
  - It never applies an event that disagrees on outcome, amount, currency, kind or reference: that goes to `needs_review` and support is alerted. Events about no payment of ours, or of types nothing acts on, are `ignored`.
  - Each event is handled under a lease (review finding DC-007). A worker claims it atomically (`claimEvent`): status `processing`, `leaseUntil` a minute ahead, `attempts` up by one. So the webhook and the scheduled job never handle the same event at once, and concurrent scheduled runs share due events out.
    - The worker renews its lease while it works, so slow handling isn't mistaken for a stopped worker. A lease that runs out means the worker stopped (a crash or a timeout), and the next run takes the event over.
    - The claim's number (`attempts`) fences off a worker whose lease ran out: only the latest claim can renew the lease or record the outcome.
  - If handling throws, the event is still acknowledged, and becomes `failed`. `retryProviderEvents` in the scheduled job tries it again after a backoff (1, 2, 4, 8 minutes, with jitter). After 5 tries it's `dead_letter`: kept for support and never tried again by itself, as is an event whose last try stopped part way.
  - Support is alerted about `needs_review` and `dead_letter` events with notices keyed per event and admin, so concurrent runs, and retries after a stop between sending and marking sent, can't send one twice. The payment alerts (an attempt left `unknown`, and how it ended) are keyed the same way.
  - `webhooks.itest.ts` tests this with real races: a gate holds one worker inside handling while others try. Another worker or a scheduled run can't claim the event; a stopped worker's event is taken over only after its lease runs out; an overtaken worker can't overwrite the outcome; long handling keeps its lease; backoff, dead-lettering, and one alert per admin.
  - Only the test provider has an adapter today, and only with `TEST_WEBHOOK_SECRET` set where the app takes test payments, never in production. Moving an order on from an event is the outbox's job (tasks 23–24).
- **A refund is a process of its own (task 25, fixes R6).** `refundStatus` on bills, gift orders and bookings, run by `refundMachine` (`lib/domain/workflow.ts`) and `lib/services/refunds.ts`:
  - **Opened with the change, in the same update.** A transition marked *refund* (`transition()` in `core.ts`) sets `refund_pending`, records the refund's first event and writes a `<order>.refund_pending` event to the outbox. So a refund is owed exactly when the order ended, even if the process stops right after.
  - **Tried at once, then retried.** The request handles that event right away (`refundNow`, through `dispatchSoon`); the outbox consumer `payments.settle-refund` runs `tryRefund`. A failed try is counted on the order (`refundTries`, `refundError`) and thrown, so the outbox worker retries it with backoff. A try that got no answer is asked again with the same idempotency key, so the money moves once (DC-001).
  - **Completed only when the money is back.** `refund_completed`; a gift's payment becomes `refunded` in the same update. The customer gets one notice (`refund-completed:<order>`). The change's own notice says "You'll be refunded in full", never that it's done.
  - **Failed after 3 tries** (`MAX_REFUND_TRIES`). `refund_failed`: the customer is told it's delayed and each admin is alerted, once each, keyed by the refund request (the change that opened it, or support's retry), so a retry that fails again alerts again. Nothing retries a failed refund by itself, since support may have refunded the customer another way.
  - **Support retries it** from `/admin/refunds` (all order kinds) or the gift order page, saying why (`retryRefund`, kept on the history with who did it). That reopens it with fresh tries and a new request id.
  - **Orders from before task 25** have no refund status. `npm run backfill:refunds` reads the ledger: refunded already → `refund_completed`; still owed → `refund_failed` for support. It moves no money and only touches orders without a status.
  - Tested by `refunds.itest.ts`: opened and completed at once, a refused try retried later, a try without an answer asked again with the same key, failing after its tries with one notice and one alert each, support's retry (reason required, fresh tries, a second failure alerting again), bookings and bills, support and the scheduled job trying at once (one refund, one notice), and the backfill.

### 6.4 Recurring plans (`lib/services/plans.ts`)

- **Every occurrence is recorded before the plan moves on (review finding DC-003).** For each due plan, `runDuePlans`:
  1. records the occurrence as a `PlanRun` (unique `one_run_per_occurrence` on `{plan, occurrence}`);
  2. moves the plan on to its next date (compare-and-set on `nextRunAt`, once);
  3. carries the run out under a 10-minute lease (`PLAN_RUN_LEASE_MS`): it places the order with the run's key (`plan_run_<id>`, the checkout idempotency key from task 21), records the outcome (`claimed` → `recorded`), updates the plan and tells the customer (→ `done`).
- **A run that stops part way is finished, never skipped or doubled.** Each invocation first carries out runs left `claimed` or `recorded` whose lease is free.
  - An order an earlier attempt placed is found by its key instead of being placed again.
  - If nothing was placed and the customer paused or cancelled the plan meanwhile, the run ends `skipped`.
  - Only the holder of the latest lease (`attempts`) can record the outcome.
  - An error in one run is left for a later invocation and doesn't stop the others.
- **Each run is counted and announced once.** The plan's `consecutiveFailures` is worked out from its runs, newest first, since it was last resumed (`resumedAt`), not incremented. A streak that reaches back past the plan's first run continues the count the plan had before runs were recorded (`carriedFailures`, captured once and dropped on resume), so a plan already failing before this change still pauses on time. A pause records the run that caused it (`pausedByRun`), so finishing that run again sends the same message, and the notice is keyed by run (`dedupeKey`).
- Overlapping runners can't place the same occurrence twice: the unique run, its lease and the order's key each prevent it. This is tested, including crashes before and after the order is placed.
- A plan auto-pauses after 3 consecutive failures.
- Resuming a plan skips occurrences that were missed.

### 6.5 Wallets and referrals (`lib/services/wallet.ts`)

- **Wallet types:**
  - Every user has a personal wallet, which holds referral credit.
  - A user can create up to 5 shared family wallets, each with up to 12 members, joined by email invite.
- **Ledger first (task 19).** Every balance change is a `WalletEntry` with the wallet's next number (`seq`) and the balance it leaves (unique on `{wallet, seq}`).
  - The commit point is one compare-and-set on the wallet: it matches the `seq` that was read plus every guard (membership, currency), and in the same write moves `balanceCents`, advances `seq` and stores the entry as `lastEntry`. Authorization, the funds check and the balance change are therefore atomic: a member who leaves, or another spend landing first, makes it match nothing and the writer re-reads.
  - The `WalletEntry` row is written from `lastEntry` right after. If a crash stops that, the next writer, or `reconcileWallets` in the scheduled job, writes it first.
  - `reconcileWallets` also checks each balance against the sum of its entries and alerts support about any difference, without changing the balance. Nothing changes a balance except an entry.
- **Top-ups** (`topUp`) are a `WalletFunding` written as `pending` before the card is charged, with its reference (`WT-…`) sent to the provider. The outcome moves it to `charged` or `failed`; a charged one is posted once (unique index `one_entry_per_funding`) and marked `posted`.
  - `settleWalletFundings` in the scheduled job posts charged top-ups that stopped before posting. Pending ones older than 15 minutes never heard back from the card, so they become `unknown` and support is asked to check the provider. Nothing is credited or refunded on a guess.
  - The payer is recorded on the funding and the entry. Their money lands even if they left the wallet in between.
  - Stored value is treated as regulated (roadmap §5.7): top-ups are refused unless the payment provider is the test provider, and wallets stay behind `FEATURES`. A real provider also needs confirmed charges (tasks 20 and 22) before this changes.
- **Payments and refunds from a wallet** each have one durable identity: the payment attempt's idempotency key, stored on the wallet entry that posts it (`operation`, unique index `one_entry_per_operation`). Posting the same operation again, after a crash or from two places at once, returns the entry already posted instead of moving the money again. This holds under concurrency because every commit first writes the previous commit's entry and commits are compare-and-set on `seq`.
  - `settleWalletAttempts` (scheduled job, through `settlePaymentAttempts`) settles wallet attempts that never stored their answer after 15 minutes, from the ledger, with no person involved. It first writes any entry a crash left only on the wallet (`flushWalletLedger`), so a debit that happened is never mistaken for one that didn't: an entry exists → succeeded; a payment with no entry → failed (the order then moves to `payment_failed` through the outbox); a refund with no entry → posted now, once. Entries from before they were keyed are matched by wallet, order, type and amount.
- **Referrals:** after a referred user's first successful charge, both users get €5. The reward is one durable operation (review finding DC-004):
  - It's paid by the outbox consumer `wallet.reward-referral` of the payment's `payment.succeeded` event, not inside checkout, so a reward that fails can't fail the payment and is retried until it's paid (then escalated, like any event).
  - Earning it sets `referralRewardedAt` and `referralRewardStatus: owed` in one compare-and-set, once per user.
  - Each half has a fixed key (`referral_welcome_<user>`, `referral_thanks_<user>`) used as its wallet entry's `operation` and its notice's `dedupeKey`, so a retry posts and sends only what's missing, even when two runs overlap. A credit that can't be posted throws, so it's retried rather than skipped.
  - It ends `paid` only when both people are credited and told. Rewards earned before this was tracked have no status and are never paid again.
  - One personal wallet per user is enforced by a unique index (`one_personal_wallet_per_user`), so concurrent first credits can't create two.

### 6.6 Media (`lib/services/media.ts`, `app/media/[id]`)

- Uploads are typed by magic bytes. The size limit is 6 MB for photos and 3 MB for voice notes.
- Photos are re-encoded as JPEG (`lib/services/photos.ts`, task 26), after the access checks so a stranger can't make the server decode images. Only the pixels survive: no EXIF, so no GPS position of the recipient's home, no camera serial. The picture is turned upright first; inputs over 50 megapixels are refused.
- Proof photos are checked (`lib/domain/photo-checks.ts`): taken more than 12 hours before the order was placed (EXIF date, read before it is stripped), or matching (difference hash) a photo the same uploader added to another order. A match doesn't block the upload; admins get one alert per photo and the admin order page lists it.
- Files go into GridFS with a `Media` metadata document.
- Files are streamed only to the order's customer, its vendor and admins.
- Responses use `Cache-Control: private` and a sandboxing CSP.
- Missing: private object storage with signed short-lived URLs, malware scanning, and an access audit. Voice notes aren't re-encoded (that needs a media transcoder).

### 6.7 Concurrent writes (roadmap §3.4, task 17)

Every write that two people, two tabs or a person and a background job can make at once is conditional. If the condition no longer holds, the write changes nothing and the person is told, rather than one change silently undoing another. A refused write throws `ConflictError` (`lib/services/core.ts`); server actions return its message with the code `stale_state`, the same code as a refused status change.

| Write | Guard |
|---|---|
| Order status changes (`transition()`) | Compare-and-set on the current status (see 6.1). |
| Edits from a form: product, service, business profile, family member | Explicit `version` field. The form sends the version it was opened with (pinned when the form opens); the update matches it and increments it. A stale save is refused with "changed somewhere else… open it again". Records from before the field existed count as version 0. A missing version is rejected, never defaulted. |
| Shop approve/suspend, account enable/disable (admin) | Applies only if the status actually changes, so a repeat doesn't notify twice or overwrite who made the change and when. |
| Plan pause/resume/cancel (customer) | Allowed moves only (cancelled is final), and compare-and-set on the status read. The runner pauses a failing plan only while it is still active, so it can't revive a plan the customer cancelled meanwhile. |
| Plan runs | Claimed with a conditional update that also advances the next run (6.4). |
| Provider events (webhook inbox) | Claimed atomically under a renewed lease, with the claim's number fencing off a worker whose lease ran out; support alerts keyed per event and admin (6.3, DC-007). |
| Refunds | Opened in the update that ends the order; completed or failed by compare-and-set from `refund_pending`, so one try wins; tries counted with `$inc` on the order; notices keyed per order (completed) and per refund request (failed) (6.3, task 25). |
| Outbox events | Claimed atomically under a renewed lease, with a token per claim fencing off a worker whose lease ran out; that stopped try counts toward the event's 8; support alerts keyed per event and admin (6.8, task 24). |
| Delivery and job photos | The step and the 6-photo limit are checked again in the write, after the upload. A refused upload's file is deleted. |
| Booking rating recount | Written only if its review count isn't lower than the stored one, so a slower recount can't overwrite a newer one. |
| Wallet balance changes | Numbered ledger entries, unique per position; the balance projection moves by compare-and-set (6.5). |
| Wallet invites, joins; referral rewards | Conditional updates (6.5). |
| Deadline alerts | Claimed per (order, deadline), retried if not sent (6.1). Each notice is also keyed per (order, deadline) and person, so a run that takes over a claim gone stale (the first run stopped or stalled after sending) can't send it again. |
| Scheduled job notices | Every notice `GET /api/cron/daily` sends has a `dedupeKey`, so two runs at once, or a run after one that stopped before recording it, send it once. Admin alerts go through `notifyAdmins` in `core.ts` (keyed per admin). Birthday reminders: per recipient and birthday. Top-ups marked unknown: per funding. Released bookings: per booking (the status compare-and-set already lets only one run send). The wallet-ledger mismatch is a reminder on purpose: once per day (UTC) per set of mismatched wallets, and at once for a new set. Tested in `cron-notices.itest.ts`. |
| Booking slots | Partial unique index `one_open_booking_per_slot` on `{vendor, date, timeSlot}` for bookings that hold a slot (`SLOT_HOLDING_BOOKING`: from creation, while being paid, until they end). Dates are stored as 12:00 UTC on the Kosovo day (`kosovoDay`), so one day always compares equal. A clash returns "That time slot was just taken" before anyone is charged; a booking that would move back into a taken slot is refused with `stale_state`. Needs MongoDB 6.0+. A booking whose placement was interrupted (still awaiting payment after 15 minutes) is settled from the ledger by `releaseAbandonedBookingHolds` in the scheduled job: a succeeded charge goes ahead (the provider is told by `orders.announce-paid`, from the move's own `booking.requested` event), a failed one is released, and one with no charge recorded is released with an alert to support to check the provider. The customer and support are told by `bookings.announce-released-hold`, from the move's `booking.payment_failed` event (DC-009), so a stop right after the release can't lose the notices. Nothing is refunded automatically. |
| Uniqueness (one shop per user, order references, emails) | Unique indexes. |

### 6.8 Outbox (`lib/services/outbox.ts`, tasks 23–24; roadmap §6.1–6.3)

- **Written with the change.** Every order status change (`transition()`) and every stored payment answer (`completeAttempt()`) pushes an event onto the document's embedded `outbox` in the same single-document update, so the change and its event exist together or not at all. Single-document writes are atomic without MongoDB transactions, which local development and the tests don't have.
- **Envelope (§6.2).** `{id, type, version, occurredAt, producer, aggregate, correlationId, data}`, built by `lib/domain/outbox.ts`. Types are `<aggregate>.<fact>`: `gift_order.paid`, `booking.requested`, `payment.succeeded`, `refund.failed`. Data holds ids, references, statuses and amounts: no names, addresses, phone numbers or gift messages.
- **Relayed exactly once.** `relayOutboxOf` inserts each entry into `outboxevents` by its event id, then pulls it from the document. A crash in between leaves an entry that's relayed again and refused as a duplicate. It runs right after the write (best effort) and for every outbox in the scheduled job.
- **Consumed once per consumer.** Each consumer that finished is recorded on the event (`consumed`), so a retry only runs those still owed. Consumers are independent: one waiting for its time or failing doesn't hold up the others.
- **One worker at a time, under a lease (task 24).** A worker claims a due event atomically: it becomes `processing` with `leaseUntil` and a random `leaseToken`. The scheduled job, checkout's own dispatch (`dispatchSoon`) and any other worker pass a held event by. The worker renews the lease as it goes (`holdLease`, every third of its 60 seconds), and its renewals and outcome are conditional on the token.
  - **A worker that stopped** (a crash or a timeout) leaves its lease to run out. The scheduled job then counts that try as failed, and the event is tried again. A late write from the stopped worker matches nothing, so it can't overwrite what came after.
  - **Tries.** A claim isn't a try: a consumer may only wait for its time (`orders.settle-payment` waits 2 minutes), and that fails nothing. `attempts` counts tries that failed or stopped. Each backs off from when it failed (1, 2, 4… minutes, up to an hour, with jitter). After 8 the event is `failed`.
  - **Alerts.** Support is alerted at once when an event fails, keyed per event and admin (`notifyAdmins` in `core.ts`), so two runs at once, or a run that stopped before marking the alert sent, can't repeat it. An alert that couldn't be sent goes out on the next run.
  - **Tests.** `outbox.itest.ts` covers a held event being passed by, two runs at once, a stopped worker, a worker that's overtaken, lease renewal, backoff from the failure, a stopped last try, and alerts sent once. The lease helpers (`lib/domain/leases.ts`) are shared with the webhook inbox.
- Consumers must still be safe to run twice: a worker can stop after a consumer finished and before that was recorded.
- **`orders.settle-payment`.** On `payment.succeeded` / `payment.failed`, it moves the order on (paid, or `requested` for a booking, or `payment_failed`) unless that already happened, using the same compare-and-set functions as checkout (`settleBillPayment`, `settleGiftPayment`, `settleBookingPayment`). It waits 2 minutes after the payment so checkout finishes its own orders. A late success also lifts an order that was given up as `payment_failed`. If a booking's slot was taken meanwhile, support is asked to refund instead.
- **`orders.announce-paid`** sends the notices a paid order owes (the shop for a gift or booking, support for a bill) on `gift_order.paid`, `booking.requested` and `bill.paid`. The event is written with the status, so a notice that fails after the status write is retried instead of lost. Each notice has a `dedupeKey` (unique), so a retry never sends it twice. Checkout handles these events right after the change (`dispatchSoon`, under the same leases), so notices aren't delayed until the scheduled job.
- **`bookings.announce-released-hold`** (DC-009) tells the customer that a booking the scheduled job released wasn't placed, and alerts support when no payment was recorded. It acts only on `booking.payment_failed` events that `releaseAbandonedBookingHolds` marked `releasedHold` (a failure in checkout is shown to the customer there). Notices are keyed per booking, so retries send each once.
- **`support.announce-message`** tells every admin about a message from `/help`, and a signed-in sender that it arrived, on `support_message.received`. The message is stored with its event, so a notice that fails is retried rather than shown to the sender as an error. Notices are keyed per message and admin.
- **`support.announce-assignment`** tells an admin that another one gave them a support message, on `support_message.assigned`, written with the new owner. It's skipped if the message has moved on or is done. Keyed per event.
- **`orders.announce-assignment`** does the same for a gift order, on `gift_order.assigned`. It's skipped if the order has a new owner or is finished.
- **`wallet.reward-referral`** pays the referral reward a payment earns (6.5). A payment's events are handled right after its answer is stored (`dispatchSoon`), so the reward is paid at once while `orders.settle-payment` waits.
- Other events have no consumers yet; they're marked done and kept 90 days (TTL on `completedAt`) as a record of what happened.

Left as last-write-wins, on purpose: a person's own account profile and notification read state. Both are edited only by their owner and hold nothing another person depends on.

### 6.9 Metrics and older records (`lib/services/metrics.ts`, roadmap DC-00)

The admin metrics page reads older records the way their backfills would have written them, so its numbers don't depend on whether a backfill has run in production. `metrics.itest.ts` checks each of these with records written in the old shapes.

| Older shape | From before | Read as |
|---|---|---|
| Gift order with one `status`, no `paymentStatus` / `fulfilmentStatus` | task 16 (`scripts/backfill-gift-fulfilment.ts`) | The same split as the backfill (`LEGACY_GIFT_SPLIT`, `lib/domain/gift-status-migration.ts`). An old cancelled or rejected order counts as paid, not refunded, because only the ledger can say it was refunded, and the backfill asks it. |
| Order history with `placed` where payment went through, and `out_for_delivery` | task 16 (events are history and are never rewritten) | `placed` marks payment, for the time to accept and to deliver (`LEGACY_PAID_EVENT`). |
| Money record with no `currency` | task 12 (`scripts/backfill-currency.ts`) | EUR (`DEFAULT_CURRENCY`), for sales, fees and refunds. |
| Gift order with no shop name | task 14 (`scripts/backfill-order-snapshots.ts`) | The shop's current name from its profile, in the top shops list. |

Payment success and failure rates count payment attempts, which exist only from task 20, so older orders aren't in them.

## 7. Verified risks (roadmap §1.3)

Each risk below was confirmed by reading the code. Severity is for a launch with real money.

| # | Risk | Evidence | Severity | Roadmap task |
|---|---|---|---|---|
| R1 | ~~**Booking double-allocation.**~~ **Fixed in task 18.** Two requests for the same vendor, date and slot could both pass `Booking.exists(...)` and both `create`. Now a partial unique index refuses the second one (see 6.7). | `requestBooking` in `lib/services/orders.ts` | Fixed | 18 |
| R2 | ~~**Non-idempotent order placement.**~~ **Fixed in task 21.** A double submit or retried request created two orders and charged twice. Now each checkout form sends an idempotency key, and a unique index lets it place one order; a resubmission gets that order back (see 6.2). | `payBill` / `placeGiftOrder` / `requestBooking` | Fixed | 20, 21 |
| R3 | ~~**Charge and order status can diverge.**~~ **Fixed in tasks 20 and 23.** A crash after a successful charge left the order in `awaiting_payment`. Now the attempt is written before the provider call (task 20), and storing its answer also writes a `payment.succeeded` / `payment.failed` outbox event in the same update. If checkout doesn't move the order on within 2 minutes, the event's consumer does, from the scheduled job (6.8). A payment answered later (a webhook) moves its order on the same way. | `lib/services/orders.ts`, `lib/services/core.ts`, `lib/services/outbox.ts` | Fixed | 20, 23 |
| R4 | **Payment is simulated.** `PAYMENT_PROVIDER` only accepts `"test"` and defaults to it. Production refuses card payments with the test provider, and since review finding DC-005 no setting overrides that. The environment is explicit (`APP_ENV`, `lib/domain/app-env.ts`): production only takes payments through a provider that moves real money, and staging or demo only through one that moves none, labelled on every page (`lib/domain/card-payments.ts`). Until a real provider exists, production checkout is closed. | `lib/env.ts`, `lib/payments.ts` | High until a real provider exists | 7, 8, 20, 22, DC-005 |
| R5 | ~~**Wallet top-up is not atomic.**~~ **Fixed in task 19.** It charged the card, then did a balance `$inc`, then wrote a `WalletEntry`, so a failure between steps lost money or history. Now each top-up is recorded before the charge and posted once, and the balance is a projection of a numbered ledger (see 6.5). Stored value may still be regulated, so top-ups stay test-only. | `topUp`, `postToWallet` in `lib/services/wallet.ts` | Fixed (legal review before real money) | 19 |
| R6 | ~~**A refund can fail after the order is already terminal.**~~ **Fixed in task 25 (and DC-001 for concurrent refunds).** The order was moved to `cancelled`/`rejected`/`refunded` first, then `refund()` ran; a provider failure left it terminal and unrefunded, with no case or retry. Now the change opens a refund in the same update, which is retried until it completes or fails, and a failed one goes to support with one alert (6.3). | `lib/services/refunds.ts` | ~~High~~ | 25 |
| R7 | ~~**Plan runs are at-most-once.**~~ **Fixed (review finding DC-003).** The claim advanced the plan before the order was placed, so a crash in between silently skipped that occurrence. Each occurrence is now a `PlanRun` (unique per plan and occurrence), recorded before the plan moves on and carried out under a lease. A run that stops part way is finished by a later one, and its order carries the run's key, so it's never placed twice (6.4). | `runDuePlans` | Fixed | DC-003 |
| R8 | **Suspended vendors keep access to their open orders.** | `assertOrderAccess` | Medium | 10, 11 |
| R9 | **Side effects run inline.** Notifications and refunds run inside the request after the state change. A failure surfaces as an error to the user even though the state did change, and nothing retries it. | `notify()` call sites | Medium | 23, 24 |
| R10 | ~~No audit trail for refunds, settlements and vendor or user status changes~~ — done: admin MFA and step-up, and an append-only, hash-chained audit log (DC-013). Remaining: export to storage outside the database. | `lib/services/audit.ts` | Low | — |
| R11 | **Indexes are built by Mongoose `autoIndex` at startup.** There is no migration framework. | `lib/models.ts` | Medium | Phase 1 |
| R12 | ~~Rate limiting is per process~~ — done: limits live in MongoDB and are shared by every instance (DC-013). | `lib/rate-limit.ts` | — | — |
| R13 | **Vendor earnings are computed from mutable order totals,** filtered by `updatedAt`. There is no payable or settlement ledger. | `lib/vendor-queries.ts` | High (before payouts) | §5.6 |

Things that are already in place and should be kept:

- integer-cent money with a centralised fee
- recipient and line-item snapshots
- compare-and-set status transitions
- guarded wallet debits
- atomic plan claims
- one-time referral reward
- the "not found" response for forbidden ids
- DB re-check of the user on every request
- the open-redirect guard
- magic-byte upload checks
- private media responses
- security headers and CSP
- the CI pipeline

## 8. Scope against the launch slice

The roadmap's first launch is **gift delivery only**. Today the app also ships these, all reachable in the UI:

- bill payment, where the platform collects money and an operator pays the utility by hand
- service bookings
- recurring plans
- shared family wallets and referral credit, which are stored value

The roadmap explicitly defers stored-value wallets. Bill payment needs a partner that settles
directly with the utilities. Choosing what to hide behind feature flags for the pilot is a
product decision, recorded in `docs/product/launch-scope.md` (task 4).

## 9. Production environment: Not verified

None of the following can be confirmed from the repository. Each item needs to be checked
in the real environment and recorded here:

- [ ] Hosting platform, region and environments. The repo's About link points to a Vercel deployment.
- [ ] MongoDB provider, tier, region, replica set (needed for multi-document transactions), and backup/PITR settings.
- [ ] Whether the live indexes match `lib/models.ts`.
- [ ] Secrets storage and rotation (`SESSION_SECRET`, `CRON_SECRET`).
- [ ] Whether a scheduler calls `/api/cron/daily`, how often, and with what alerting.
- [ ] Which `PAYMENT_PROVIDER` is configured. Today only `test` exists.
- [ ] Which `APP_ENV` each deployment sets. Unset means production, which refuses the test provider.
- [ ] Log retention, error tracking and uptime monitoring.
- [ ] Whether a restore from backup has ever been tested.

## 10. Baseline scorecard (roadmap §1.2)

| Area | Baseline today |
|---|---|
| Reliability | No production metrics are collected. Failed plan runs are visible only through `Plan.lastResult` and customer notifications. |
| Performance | Not measured. No tracing. |
| Payments | Test provider only. Orders are checked against the ledger by the scheduled job, and support is told about each disagreement. Everything that needs a person is listed on `/admin/problems`, where support marks it handled with a note ([payment-records.md](payment-records.md), DC-01). Signed webhooks go to a deduplicated inbox (task 22), exercised by the test provider until a real one is chosen. |
| Fulfilment | Order events carry timestamps, so vendor acceptance time could be derived. This isn't reported yet. |
| Support | No support-case model. Admins act directly on bills, vendors and users. |
| Security | CI has lint and typecheck but no secret scanning or dependency audit. No authz test suite. |
| Delivery | CI on every PR. Releases v1.0.0 to v1.2.0 are tagged. No deployment metrics. |
| Quality | 22 unit and 25 integration tests cover the state machines, money, wallets, plans, media access and referrals. No E2E tests. |
