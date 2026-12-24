# Data ownership and collection inventory

> Roadmap task 3. Every MongoDB collection, the module that should own it, who writes it
> today, its indexes and the personal data it holds. Taken from `lib/models.ts` on `main`
> at `67a468f`. Live indexes in production are **Not verified**.

**Rule going forward:** only the owning module writes its collection. Other modules call
that module's application contract or react to its events.

## Collections

| Collection | Owner (target) | Written today by | Indexes (from schema) | Personal / sensitive data | Notes |
|---|---|---|---|---|---|
| `users` | identity, customers | auth actions, account actions, `admin.setUserStatus`, `wallet.ensureReferralCode`, `wallet.rewardReferral` | `email` unique; `referralCode` unique sparse | name, email, phone, country, password hash (`select: false`) | Identity data and the customer profile share one document. Referral fields belong to a future referrals module; `referralRewardStatus` (owed → paid) tracks the reward until both people are credited. |
| `recipients` | recipients | `orders.saveRecipient`, `orders.deleteRecipient` | `owner` | family member's name, phone, address, birthday (day and month) | Highest-sensitivity personal data. Deleting a recipient never touches order snapshots. Edits are versioned (`version`). |
| `vendors` | vendors | `vendor.saveVendorProfile`, `admin.setVendorStatus`, `orders.reviewBooking` (rating) | `user` unique; `status` | business phone | The rating is a projection written by reviews, never overwritten by an older count. Profile edits are versioned (`version`); status changes only apply if the status changes. |
| `products` | catalog | `vendor.saveProduct` | `vendor`; `{category, active}` | none | Price is mutable; orders snapshot it. Edits are versioned (`version`). |
| `offerings` | catalog | `vendor.saveOffering` | `vendor`; `{category, active}` | none | Edits are versioned (`version`). |
| `giftorders` | orders (+ fulfilment) | `orders.placeGiftOrder`, `updateGiftOrder` via `core.transition`, `order-owners.assignGiftOrder`, `refunds.tryRefund`, `refunds.retryRefund`, `media.addProof`, `media.attachVoiceNote` | `reference` unique; `customer`; `vendor`; `paymentStatus`; `fulfilmentStatus`; `refundStatus` (sparse); `assignedTo` (sparse); unique `{customer, idempotencyKey}` (partial, `one_order_per_checkout`) | recipient snapshot (name, phone, address, notes for vendors), gift message, voice note | Payment and fulfilment have separate statuses and machines; missed deadlines are recorded in `escalations`. `assignedTo` and `assignedAt` say which admin looks after it; every change of owner is in the audit log. Events are embedded. What the order was placed for (recipient, items, shop name, prices) is immutable after creation. |
| `bookings` | orders (+ scheduling, fulfilment, reviews) | `orders.requestBooking`, `updateBooking`, `reviewBooking`, `refunds.tryRefund`, `refunds.retryRefund`, `media.addProof` | `reference` unique; `customer`; `vendor`; `status`; `refundStatus` (sparse); `{vendor, date, timeSlot}` unique (partial); unique `{customer, idempotencyKey}` (partial, `one_order_per_checkout`) | recipient snapshot, notes, report note | One open booking per `{vendor, date, timeSlot}`: partial unique index `one_open_booking_per_slot` (task 18, fixes R1). Dates are stored as 12:00 UTC on the Kosovo day. |
| `bills` | bills (deferred) | `orders.payBill`, `admin.settleBill`, `admin.refundBill`, `refunds.tryRefund`, `refunds.retryRefund` | `reference` unique; `customer`; `status`; `refundStatus` (sparse); unique `{customer, idempotencyKey}` (partial, `one_order_per_checkout`) | recipient snapshot, **utility account number** | Account numbers should be classified as financial identifiers. |
| `transactions` | payments | `core.recordAttemptInLedger` (from `charge`, `refund`, `settlePaymentAttempts`) | `customer`; `{subjectKind, subjectId}`; unique `attempt` (partial) | none beyond the description | The charge and refund ledger. Stores `currency` with every amount (task 12). One entry per payment attempt (task 20); entries from before then have no `attempt`. No unique `providerReference` yet. |
| `outboxevents` | platform (outbox) | `outbox-relay.relayOutboxOf`, `outbox.runOutbox`, `outbox.dispatchEventsOf` | `_id` is the event id (unique); `{status, nextAttemptAt}`; `{aggregate.type, aggregate.id, occurredAt}`; TTL 90 days on `completedAt` (done only) | none: ids, references, statuses, amounts | Events relayed from the embedded `outbox` arrays on `bills`, `giftorders`, `bookings`, `paymentattempts` and `supportmessages`, which are written in the same update as the change and emptied once relayed (task 23). `consumed` lists the consumers that handled each event. `pending` → `processing` (one worker, under `leaseUntil` and `leaseToken`) → `done`, back to `pending` to wait or retry, or `failed` after 8 tries (task 24). |
| `paymentattempts` | payments | `core.charge`, `core.refund`, `settlePaymentAttempts` | `idempotencyKey` unique; `{subjectKind, subjectId, createdAt}`; `{status, createdAt}`; `{provider, providerReference}` | none beyond the description | One per call to move money, written before the provider is asked: pending → succeeded / failed, or unknown if no answer was stored. A refund points at its charge (`refundOf`) and reserves it (`openRefundFor`, unique partial index `one_refund_per_charge`; released when the refund fails), so a charge has at most one refund in flight or done. |
| `providerevents` | payments | `recordProviderEvent`, `processProviderEvent`, `retryProviderEvents` (from `/api/webhooks/[provider]` and the scheduled job) | unique `{provider, eventId}`; `{status, nextAttemptAt}`; `{provider, providerReference}` | raw provider payload | Provider notifications, stored only once their signature is verified, and before they're acted on (task 22): received → processing (claimed under a lease, DC-007) → processed / ignored / needs_review, or failed and retried with backoff, then dead_letter after 5 tries. |
| `wallets` | wallet (deferred) | `wallet.*`; `balanceCents`, `seq` and `lastEntry` only through `postToWallet` | `members.user`; `{owner, kind}`; unique `owner` for personal wallets (`one_personal_wallet_per_user`, partial) | none | `balanceCents` is the balance after entry `seq`, committed in the same write as that entry (`lastEntry`). |
| `walletentries` | wallet (deferred) | `wallet.postToWallet` (top-up, debit, credit) | `{wallet, createdAt}`; unique `{wallet, seq}`, unique `funding` and unique `operation`, all partial | none | The record of truth for balances. Append-only: nothing updates or deletes an entry. Entries from before task 19 have no `seq`. `operation` is the idempotency key of the payment attempt an entry posts (wallet payments and refunds), so an operation is posted once. |
| `walletfundings` | wallet (deferred) | `wallet.topUp`, `settleWalletFundings` | `reference` unique; `{status, createdAt}`; `{wallet, createdAt}` | none (payer id, card reference) | One per top-up attempt, written before the card is charged: pending → charged → posted, or failed / unknown. |
| `walletinvites` | wallet (deferred) | `wallet.inviteToWallet`, `respondToInvite` | `{email, status}`; `{wallet, email}` | invitee email | No expiry. |
| `plans` | scheduling | `plans.createPlan`, `setPlanStatus`, `runDuePlans` | `customer`; `{status, nextRunAt}`; unique `{customer, checkoutKey}` (partial, `one_plan_per_checkout`) | none directly (`recipientId` reference) | `payWith` is either "card" or a wallet id, re-checked on every run. `consecutiveFailures` is worked out from the plan's runs since `resumedAt`, plus `carriedFailures` (the count from before runs were recorded) while the streak reaches back that far; `pausedByRun` is the run whose failures paused it. |
| `planruns` | scheduling | `plans.runDuePlans` | unique `{plan, occurrence}` (`one_run_per_occurrence`); `{status, leaseUntil}` | none (ids, reference, outcome, error text) | One per plan occurrence, recorded before the plan moves on (review finding DC-003): claimed → recorded → done, under a lease. The order it places carries `plan_run_<id>` as its idempotency key. Kept as the plan's run history. |
| `supportmessages` | support | `support.sendSupportMessage`, `support.assignSupportMessage`, `support.markSupportMessageAnswered`, `support.markSupportMessageDone`, `support.reopenSupportMessage`, `support.escalateOverdueReplies` | `{status, createdAt}`; TTL a year on `createdAt` (open only); TTL a year on `doneAt` | sender's name and email, the message, a reference they typed | Messages from `/help`, signed in or not. The `support_message.received` event is written with the message, so admins are told by the outbox (`support.announce-message`) and the notice is retried if it fails; the event holds only the topic. Kept as in "Support messages" below. |
| `problemresolutions` | operations | `problems.resolveProblem` (from `/admin/problems`) | unique `key` | the admin's name and note | Problems on the admin problems page that support marked handled, with who, when and the note (DC-01). Kept for good: the record of decisions about money that didn't add up. |
| `auditcheckpoints` | operations | `audit.checkAuditChain` (the scheduled job) | `_id` only (one document, `auditLog`) | none: a count, a hash and a time | The highest entry count the audit log was found intact at, and the head hash there. Only moves forward, and never after a failed check; starts from the highest count in `jobruns` on first use. Kept for good, as `jobruns` expire after 90 days. See [checking the audit log](../operations/audit-log-verification.md). |
| `notifications` | notifications | `core.notify` (called from most services) | `{user, createdAt}` | the text can include first names and references | No delivery channel other than in-app. No retention policy. |
| `media` | storage (+ fulfilment) | `media.store` | `{owner, kind, createdAt}` (reuse check) | photos of the recipient and their home; voice notes | Photos are re-encoded without metadata (task 26); `takenAt`, `hash`, `concerns`, `similarTo` record the proof checks. Missing an index on `{subjectKind, subjectId}`. No retention policy. |
| `media.files` / `media.chunks` (GridFS) | storage | `media.store` | GridFS defaults | file bytes | The roadmap target is private object storage with signed URLs. |

## Gaps that need indexes or constraints (feed Phase 1)

- ~~**`bookings`:** a unique partial index on `{vendor, date, timeSlot}` for active statuses.~~ Done in task 18 (fixes R1).
- **`transactions`:**
  - a unique `idempotencyKey`;
  - a unique `{provider, providerReference}` once a real provider exists.
- **Currency:** every money record now stores `currency` (task 12). Reports and dashboard totals (`lib/report.ts`, `lib/queries.ts`, the admin overview) still add amounts without grouping by currency, which is only correct while EUR is the one supported currency. Group them by `currency` before adding a second one.
- **Orders:** a unique `idempotencyKey` per customer, so a double submit can't create two orders (R2).
- ~~**`walletentries`:** a unique `{wallet, sequence}` or an equivalent, plus a balance-equals-sum-of-entries reconciliation.~~ Done in task 19 (`reconcileWallets`).
- **`media`:** an index on `{subjectKind, subjectId}`.
- **Index management:** move index creation out of Mongoose `autoIndex` into versioned migrations (R11).

## Data classification (first pass)

| Class | Examples | Handling today |
|---|---|---|
| Credentials | `users.passwordHash`, `SESSION_SECRET`, `CRON_SECRET` | bcrypt hashes; secrets come from env |
| Two-step sign-in | `users.mfa`: encrypted authenticator secret, hashed recovery codes, last used time step | Never selected unless asked for; encrypted with `MFA_KEY` (AES-256-GCM) |
| Application logs | Vercel runtime logs (not the database): scope, message, references, record ids, error messages and stacks | Scrubbed on the way out (`lib/log.ts`): values under keys like password, token, cookie, secret or code are replaced, connection strings and bearer tokens hidden, emails shortened to `a***@domain`. Route patterns are logged, not paths (no search terms). Kept as long as the Vercel plan keeps logs |
| Audit log | `auditevents`: the admin's name, email, session and IP; the record's id; the reason they gave; small facts (new status, counts, error messages) | Admins only (admin → Audit log). Append-only, kept indefinitely as accountability evidence; never holds customers' contact details, only record ids |
| Rate limits | `ratelimits`: a keyed hash of what was limited (e.g. address and email), a count and when the window ends | No emails or addresses stored; MongoDB deletes each window once it ends (15 minutes to a day) |
| Sessions | `sessions`: user, user agent (200 characters), sign-in and last-activity times, how it ended | Shown to the user in Settings; deleted when they expire (7 days, admins 12 hours). No IP addresses are stored |
| Financial identifiers | `bills.accountNumber`, provider references | Stored in plain text and shown to the customer and admins |
| Personal data, family in Kosovo | recipient name, phone, address, birthday, delivery photos, voice notes | Scoped to the owner, and to the vendor and admins of the order |
| Personal data, customer | name, email, phone, country | Scoped to self and admins |
| Business data | vendor profile, catalogue | Public once the vendor is approved |
| Operational | notifications, plans, events | Scoped to the owner |

No retention, export or deletion workflow exists yet (roadmap §9.5). The privacy and
retention policy needs legal input before it can be defined.

### Support messages

Set in `SUPPORT_RETENTION_MS` (`lib/domain/support.ts`) and applied by MongoDB TTL indexes, so
nothing has to run for it to happen:

| State | Kept for | Why |
|---|---|---|
| Open (waiting or answered) | a year from when it was sent | Bounds the details of someone who never got a reply. A message that old is long past being answered; the inbox lists open ones oldest first, so it's seen well before then. |
| Done | a year from being marked done | Long enough to look back at a case that comes up again. |

Answered isn't a status of its own: it's an open message with `respondedAt`, so the open rule covers
it. Reopening a done message puts it back under the open rule, and is refused once it was sent over
a year ago, as it would be deleted at once.

There is no "disputed" state yet: a message about a dispute is closed like any other. If one
must be kept longer (a legal hold), copy what's needed out before marking it done. Both periods
are a first choice, to be confirmed with the wider privacy policy.
