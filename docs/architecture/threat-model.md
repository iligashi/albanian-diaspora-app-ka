# Threat model: identity, checkout, vendor access and admin

Roadmap task 9 (§9). Scope is the gift-delivery pilot ([launch scope](../product/launch-scope.md)): the features switched off by `FEATURES` (bills, bookings, plans, wallets, voice notes) are out of scope except where their code is still reachable. Reviewed against the code on `main` in December 2026.

Each threat lists what protects against it **today**, with the code that does it, and what's **missing**. Severity is for the pilot: *Critical* blocks real money or real customer data; *High* must be fixed before launch; *Medium* before scaling past the pilot; *Low* is accepted for now. The task numbers refer to roadmap §23.

This document doesn't replace task 10 (the authorization audit for IDOR and cross-account access) or task 11 (policy tests); it says where they should look hardest.

---

## 1. System and trust boundaries

```
 Browser (customer abroad, shop, support)
   │  HTTPS, session cookie dc_session (JWT HS256, httpOnly, SameSite=Lax, 7 days)
   ▼
 Next.js on Vercel ── middleware.ts: role-based routing (JWT only, no DB)
   │  Server components, server actions (zod-validated), route handlers:
   │    /media/[id]  /api/cron/daily (Bearer CRON_SECRET)  /api/health  /signout
   ▼
 Services (lib/services/*): requireUser() re-reads the user from MongoDB on every request,
   assertOrderAccess() scopes orders to customer / shop / admin
   │
   ├── MongoDB (users, recipients, orders, transactions, media in GridFS, notifications)
   └── Payment provider: test provider only (approves everything, moves no money)
```

**Trust boundaries:** browser → server action or route handler; server → MongoDB; server → payment provider; provider → `/api/webhooks/[provider]`; scheduler → `/api/cron/daily`.

**Assets, most sensitive first:** card payments and refunds (future real money); recipients' personal data (names, home addresses, phone numbers of elderly relatives in Kosovo); delivery photos (images of homes and people); admin capabilities (refunds, suspensions); account credentials and sessions; shops' business details.

**Actors:** anonymous visitor; customer; shop (approved, pending or suspended); support/admin; scheduler; future payment provider; attacker with a stolen session, a malicious shop, or a curious customer guessing ids.

---

## 2. Identity

| # | Threat (STRIDE) | Today | Gap | Severity | Task |
|---|---|---|---|---|---|
| I1 | **Credential stuffing** across many emails from one IP (S) | Login limits shared by every server through MongoDB (`lib/rate-limit.ts`, DC-013): 8 per 15 min per **IP + email**, 40 per 15 min per **IP** across all emails, and 50 an hour per **account** from browsers that never signed in to it (a signed `dc_device` cookie spares the owner's own browser, so guessing can't lock them out), all checked before any password. IPv6 addresses count by their /64 network. bcrypt cost 12 (`lib/auth/password.ts`); timing-equal dummy check for unknown emails. Two-step codes are limited per account (10 per 15 min, and 50 wrong ones a day), and the owner is notified when either limit is hit; the current password in Settings is limited too (5 per 15 min). All limits: [incident response](../operations/incident-response.md#someone-is-locked-out-by-a-rate-limit). | A botnet still gets 50 tries an hour at one account, and while it does, the owner can't sign in on a new browser. No breached-password check. | Low | phase 4 |
| I2 | **Account enumeration** (I) | Login gives the same message for unknown email and wrong password, with equal timing. | Registration says "An account with this email already exists". | Low | — |
| I3 | **Stolen session cookie** (S) | httpOnly, `Secure` in production, SameSite=Lax, HSTS in production. Disabled accounts lose access immediately: `requireUser` re-reads the user and checks `status` on every request (`lib/auth/session.ts`). Role is also re-read from the database, so a stale role in the JWT doesn't grant anything. | Revocation done (DC-013): every token names a server-side session that `requireUser` checks on each request. Sign-out ends it; Settings lists devices and signs out one or all others; a password change ends every other session; an admin can sign anyone out everywhere, and disabling an account ends all of them. Admin sessions end after 12 hours, others after 7 days. Setting up two-step sign-in needs the current password, so a stolen session can't tie the account to the thief's phone. Password, two-step and recovery-code changes are announced in the app. Remaining: no idle timeout; the notices are in-app only (no email yet); a stolen admin session can't do sensitive actions without a fresh code (A1). | Low | — |
| I4 | **Session secret leak** (S, E) | `SESSION_SECRET` must be ≥ 32 characters (`lib/auth/token.ts`); not in Git (CI uses its own dummy value). | One secret signs every role's sessions, with no rotation procedure (no `kid`, no second key). Anyone with it can mint an admin session. | High | 27 (secrets runbook) |
| I5 | **Weak or reused passwords** (S) | At least 10 characters with letters and digits (`registerSchema`); bcrypt cost 12. | No email verification, no password reset (a customer who forgets their password needs support). Two-step sign-in is optional for customers and shops (Settings), required for admins (A1). | Medium (customers), see A1 for admins | 9.1 |
| I6 | **Self-registration as admin** (E) | `registerSchema.accountType` only allows `customer` or `vendor`. Admins are created by seed or database. | No documented way to create or remove admins (see A5). | Low | — |
| I7 | **Open redirect after login** (S) | `safeRedirectPath` rejects `//`, `/\`, control characters (`lib/auth/redirect.ts`, tested). | — | — | — |
| I8 | **Rate-limit bypass by spoofing `X-Forwarded-For`** (S) | `clientIp()` takes the first `X-Forwarded-For` entry. On Vercel that header is set by the platform. | Behind any other proxy the first entry is client-controlled. Document the deployment assumption, or read the platform's trusted header. IPv6 addresses count by /64, so one connection can't use a new address per try. | Low (Vercel) | phase 4 |

---

## 3. Checkout and payments

Payments are simulated today. The threats below matter the moment a real provider is connected (tasks 20–25); several are design requirements for that work.

| # | Threat | Today | Gap | Severity | Task |
|---|---|---|---|---|---|
| P1 | **Test provider reachable in production**: every order "paid" with no money (T) | `PAYMENT_PROVIDER` only accepts `test`. In production, card payments are refused before any order is created, and checkout says so (`assertCanPay`, `lib/domain/card-payments.ts`). Since review finding DC-005 no setting changes that: the environment is explicit (`APP_ENV`), production only accepts a provider that moves real money, and the only deployments that take test payments (`staging`, `demo`) say so on every page. | No real provider yet, so production checkout is closed. A deployment wrongly set to `demo` takes unpaid orders, but every page then says it's a demo. | Low (was critical) | 20, 22, DC-005 |
| P2 | **Price or fee tampering** from the browser (T) | The server computes price and fee from the product in the database (`placeGiftOrder` with `quoteGift` from `lib/domain/pricing.ts`); the client sends only product id, quantity, recipient, date and message, all zod-validated. Price, items and recipient are snapshotted on the order. | — | — | — |
| P3 | **Ordering to someone else's recipient** (I, E) | `ownedRecipient` scopes the recipient to the customer (`lib/services/orders.ts`). | Covered by cross-account tests (`authorization.itest.ts`, task 10). | — | 10 (done), 11 |
| P4 | **Forged payment confirmation** (S, T) | Webhooks are checked with HMAC-SHA256 over the raw body and a timestamp (5-minute window) before they're parsed or stored; a failed check gets 401 and leaves no record. A verified event is applied only if it matches the attempt's kind, amount, currency and reference; anything else goes to support. Test-provider webhooks are refused wherever test payments are (task 22). | The real provider's adapter, using its own signing scheme (Paysera signs with HMAC-SHA256, [feasibility](payment-provider-feasibility.md)). The return URL must never mark a payment paid (roadmap §5.3). | Medium (was critical) | 22 |
| P5 | **Webhook replay or duplicate delivery** causing double fulfilment or double refund (T) | Each event is stored once, unique per provider and event id; a redelivery is acknowledged and not handled again (task 22). It's handled under a lease, so the webhook and the scheduled job never handle it at once, and only the latest claim records the outcome (DC-007). Handling is idempotent: an attempt is settled by compare-and-set and gets one ledger row. | The outbox, which moves orders on from payments, has no leases yet: overlapping scheduled runs can run a consumer twice. Consumers are idempotent (compare-and-set, keyed notices), so this costs work, not money; leases there are task 24. | Low (was critical) | 20–22, DC-007 |
| P6 | **Double submission** creating two orders and two charges (T) | Each checkout form sends an idempotency key; a unique `{customer, idempotencyKey}` index lets it place one order, and a resubmission gets that order back. A key reused with a different request is refused (`lib/services/orders.ts`, `checkout-idempotency.itest.ts`). | — | — | 21 (done) |
| P7 | **Refund twice, or refund after a terminal state** (T) | Order transitions are compare-and-set, so the same cancel can't apply twice. One refund per charge is reserved in the database (DC-001). A refund has its own machine, opened in the update that ends the order: retried until the money is back, then completed once, or failed to support after 3 tries; only support reopens it, with a reason (task 25). | — | — | 25 (done) |
| P8 | **Storing card data** (I) | No card data touches the app. | Must stay true: hosted checkout or tokenized fields only (feasibility R3). | — | 8 |
| P9 | **Checkout abuse with stolen cards** (S, R) | — | Provider fraud tools and 3-D Secure; velocity limits per account; chargeback evidence (delivery photos already exist). | Medium | 8, 22 |

---

## 4. Vendor access

| # | Threat | Today | Gap | Severity | Task |
|---|---|---|---|---|---|
| V1 | **A shop reads or changes another shop's orders** by guessing ids (I, E) | `assertOrderAccess` compares the order's vendor to the shop of the signed-in user (`lib/services/orders.ts`); vendor pages query with `vendor: vendor._id`; tested ("won't let another vendor touch the order"). | Every vendor query and action checked in the [authorization audit](authorization-audit.md), including catalogue edits and proof uploads, with cross-shop tests. | — | 10 (done), 11 |
| V2 | **Suspended or pending shop keeps acting** (E) | Pending shops can't list products or receive orders (`approvedVendor`); suspended shops can't change orders or add photos (#7). | Suspended shops can still **read** recipient addresses and phone numbers on their past and open orders. That's intended for open orders handed back by phone, but there's no time limit on reading old orders. | Medium | 9.5 (retention) |
| V3 | **Fake proof of delivery** (R, T) | At least one photo before *delivered* (#9); photos are append-only and attributed to the uploader; content-sniffed type, 6 MB cap. | **Task 26:** a photo taken more than 12 h before the order, or matching one the shop added to another order, is flagged to admins and listed on the admin order page. Remaining: an unrelated photo with no EXIF date and no earlier match passes; flags are advisory and rely on the [vendor procedure](../operations/vendor-operating-procedure.md) and support review. | Low | 26 ✅ |
| V4 | **Shop exfiltrates recipients' personal data** (I) | Shops only see recipients of their own orders. | No access log of who viewed which order. Shops' terms must cover data use (vendor procedure). | Medium | 9.5, 27 |
| V5 | **Malicious upload** (T, E) | Upload type is decided by magic bytes, not name (`lib/services/media.ts`); served with `nosniff`, `sandbox` CSP, `Content-Disposition: inline` from `/media/[id]`. | **Task 26:** every photo is decoded and re-encoded as a new JPEG (pixels only, no metadata or trailing data), with a 50-megapixel cap, after the access checks. Remaining: voice notes aren't re-encoded; no malware scanning; files live in GridFS rather than private object storage (roadmap §10). | Low | 26 ✅ |

---

## 5. Admin

| # | Threat | Today | Gap | Severity | Task |
|---|---|---|---|---|---|
| A1 | **Admin account takeover** → refunds, suspensions, all customer data (S, E) | Admin area gated by middleware and by `requireUser("admin")` on every page and action. Since DC-013: two-step sign-in (authenticator app, TOTP) is required for the admin area outside local development, entered for the session; refunds, cancellations, settlements, vendor and user status changes, sign-outs and MFA resets need a code from the last 15 minutes (step-up). Codes are single-use, secrets encrypted at rest, recovery codes hashed. Every admin change and look at customer records is in the audit log (A2). Admin sessions end after 12 hours. Every admin is told when an admin's two-step sign-in is reset or their account disabled or re-enabled. | No idle timeout; a phished code plus password still works once (no phishing-resistant keys such as WebAuthn). | Medium | — |
| A2 | **Admin action without accountability** (R) | Every order transition stores the admin's user id (`by`, #8) and a required reason for cancellations and refunds. **Audit log** (DC-013, `lib/services/audit.ts`, admin → Audit log): every admin change is recorded before it runs (if the entry can't be written, the change doesn't happen) and again with how it ended (succeeded, denied for want of a fresh code, or failed); opening a page with customers' or shops' personal data (orders, bookings, bills, refunds, vendors, users, support messages) is recorded too. Entries name the admin, their session and IP, the record and the reason. They are numbered and chained with an HMAC keyed from `AUDIT_KEY` (or `SESSION_SECRET` until it's set), the app refuses every update and delete, and the daily job re-checks the whole chain and alerts support if anything was edited, removed, reordered or copied in, or if the log is shorter than at the last intact check. `npm run audit:verify` checks it by hand against a count kept outside the database ([steps](../operations/audit-log-verification.md)). | Someone with database write access who deletes the newest entries and also edits the job's record is only caught by a count kept outside the database: the scheduled job's GitHub run log and a monthly private note. Neither exists until the scheduler is set up, and there's no export to separate storage. The database user can still write the collection directly (a restricted Atlas role is in the deployment guide). | Low | — |
| A3 | **One admin can refund anything alone** (E, T) | Refunds are only full refunds of a specific order's charge. | No maker/checker for high-value or bulk refunds (roadmap §9.3); no limits. Acceptable at pilot volume if A1 and A2 are fixed. | Medium | 25 |
| A4 | **CSRF against admin actions** (T) | Mutations are server actions, which Next.js only accepts from the same origin (Origin/Host check); cookie is SameSite=Lax; `X-Frame-Options: DENY` and `frame-ancestors 'none'` stop clickjacking. The only cookie-authenticated `GET` with a side effect is `/signout`, which just clears the session. | Keep mutations out of `GET` route handlers. | Low | — |
| A5 | **Shared or orphaned admin accounts** (R) | Demo accounts, including the demo admin, are only seeded into the in-memory database, which `env()` refuses in production (`lib/db.ts`, `lib/env.ts`), or by `npm run seed -- --demo`, which refuses any production build and `APP_ENV=production` (`allowsDemoData`). | No procedure to create, review or remove admins, so real admin accounts are made by hand in the database. | High | 27 (runbook) |

---

## 6. Cross-cutting

| # | Threat | Today | Gap | Severity | Task |
|---|---|---|---|---|---|
| X1 | **Vulnerable dependencies** | — | `npm audit --omit=dev` (December 2026): **critical** in `mongoose`/`mongodb` (query-filter sanitising bypass, driver issues; every mongoose 8.x is affected, fixed in mongoose 9.12+), **high** in `postcss` via `next` (fix needs Next 16, a major), **high** in `zod` (memory exhaustion on oversized collections; fix needs zod 4). No `npm audit` or secret scanning in CI. | Critical: fixed by the mongoose 9 upgrade, with an audit step and secret scan added to CI. High: open | `next` 16 and `zod` 4 upgrades |
| X2 | **NoSQL injection** (T) | Inputs are parsed by zod into strings/numbers before reaching queries; ids are checked with `isValidObjectId`; admin search reduces input to `[A-Z0-9-]` before building a regex (#10). | Confirmed in the [authorization audit](authorization-audit.md): no query takes a raw object from a request; repeated query parameters are ignored on admin pages. | Low | — |
| X3 | **XSS** (T) | React escapes output; no `dangerouslySetInnerHTML` in app code; uploads are served with a sandbox CSP. | The page CSP doesn't restrict scripts (`script-src` is left to Next.js). A nonce-based CSP would limit the impact of any future XSS. | Medium | phase 4 |
| X4 | **Cron endpoint abuse** (E, D) | `Bearer CRON_SECRET`, constant-time comparison; refused if the secret isn't set. | — | — | — |
| X5 | **Denial of service** (D) | Request body cap 8 MB for server actions; upload caps; result pages capped at 100. 20 orders an hour per account across gifts, bills and bookings (retries of a placed order and recurring plans don't count). Uploads are bounded by orders: one voice note per gift, 6 proof photos per order. | No limit on requests in general; that is left to the platform. | Low | phase 4 |
| X6 | **Recipient privacy** (I) | Access scoped per customer and per shop; media private. | No retention or deletion schedule, no data export, no privacy notice reviewed by counsel (roadmap §9.5). | High (before launch) | 9.5 |

---

## 7. Ranked actions

1. **Upgrade mongoose to 9** (X1, critical) — done, with an `npm audit` step (critical for now) and a gitleaks secret scan in CI. Plan the `next` 16 and `zod` 4 majors separately, then raise the audit level to high.
2. **Refuse the test payment provider in production** (P1, R4) — done. Production says card payments aren't available rather than accept unpaid orders, and since DC-005 nothing overrides that: a demo runs as `APP_ENV=demo`, labelled on every page.
3. **Admin hardening** (A1, A2, A5): MFA for admins and step-up for sensitive actions — done (DC-013); server-side session revocation — done (DC-013); immutable audit log — done (DC-013); 12-hour admin sessions — done (DC-06); still open: an admin-account runbook.
4. **Rate limiting** (I1): per-IP limit independent of the email, and limits shared through MongoDB — done (DC-013); limits per account across addresses, on wrong codes per day and on order placement — done (DC-06).
5. **Session revocation** (I3) — done (DC-013): server-side sessions checked on every request, ended on sign-out, password change, by the user per device, and by admins.
6. Payments design requirements P4–P7 go into tasks 20–25 as acceptance criteria.
7. Task 10 audited V1, P3 and X2 with tests ([authorization audit](authorization-audit.md)) — done; task 26 covered V3 and V5 — done (private object storage is still open); the privacy items (V2, V4, X6) need counsel (roadmap §9.5).

Items 1 and 2 are small and should be the next PRs. The rest map onto roadmap tasks already planned.
