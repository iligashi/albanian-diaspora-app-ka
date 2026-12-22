<div align="center">

# DiasporaConnect

**Look after family in Kosovo from wherever you live.**

Pay household bills, send gifts from local shops and book home services for your relatives,
share the costs with your siblings, and see proof that every order was done.

**[Live pilot](https://disaspora-connect.vercel.app)** · gift delivery first; bills, bookings, plans and wallets are built and switched on per environment

[![CI](https://github.com/iligashi/albanian-diaspora-app-ka/actions/workflows/ci.yml/badge.svg)](https://github.com/iligashi/albanian-diaspora-app-ka/actions/workflows/ci.yml)
![Next.js](https://img.shields.io/badge/Next.js-15-black?logo=next.js)
![React](https://img.shields.io/badge/React-19-149eca?logo=react)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![MongoDB](https://img.shields.io/badge/MongoDB-Mongoose_9-47a248?logo=mongodb&logoColor=white)

</div>

---

## Contents

- [Why](#why)
- [Features](#features)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Scripts](#scripts)
- [Architecture](#architecture)
- [Testing](#testing)
- [Deployment](#deployment)
- [Security](#security)
- [Contributing](#contributing)
- [Roadmap](#roadmap)

## Why

Hundreds of thousands of people from Kosovo live and work abroad, and many of them support parents and grandparents back home. Today that means bank transfers, cash handed over in summer, and phone calls to cousins to check whether the electricity bill was actually paid.

DiasporaConnect replaces that with one place where the family abroad can **pay, order, share the cost and see proof**, while local businesses get a steady stream of customers.

It is a three-sided marketplace:

| Role | What they do |
|---|---|
| **Customer** (lives abroad) | Saves family members, pays bills, orders gifts, books services, shares a wallet with siblings, sets up recurring plans |
| **Vendor** (local business) | Applies, gets approved, lists products or services, accepts orders, uploads delivery and visit photos |
| **Admin** (operations) | Approves vendors, pays utility providers and records receipts, issues refunds, runs scheduled jobs, follows business metrics and the audit log |

## Features

**Orders**
- **Bills**: electricity, water, internet, mobile, waste and rent across Kosovo's utility providers, settled by operations with a receipt number.
- **Gifts**: flowers, cakes and baskets from local shops, with delivery-area checks and an optional recorded voice message.
- **Home services**: cleaning, repairs, elderly care and wellbeing check-in visits, booked by date and time slot with no double-booking.
- Every order has a timeline, live status, refunds on cancellation and reviews that update the vendor's rating.

**Family**
- **Family wallets**: siblings share one balance, anyone can top up or pay from it, and the wallet shows who put in what.
- **Recurring plans**: any bill, gift or booking can repeat weekly to yearly and is placed ahead of time automatically.
- **Occasions**: family birthdays plus Albanian and Kosovo holidays on the dashboard, with a reminder 5 days before each birthday.
- **Proof**: vendors attach delivery and visit photos that only people on the order can see.
- **Yearly report** of everything sent home, by month, type and family member, printable to PDF.
- **Referrals**: an invite link (with WhatsApp sharing) that gives both people €5 wallet credit.

**Operations**
- **Metrics**: gift orders placed and paid, delivery on time (by 20:00 Kosovo time on the delivery day), median times to accept and deliver, sales and fees kept, charge failures, new and repeat customers, the busiest shops and support's backlog, over 7, 30 or 90 days against the period before.
- **Audit log**: every admin change, plus every admin view of a gift order or the user list, written before the change runs, hash-chained so tampering is detected, and checked by the scheduled job.
- **Deadline alerts**: gift orders that miss their acceptance, dispatch or delivery deadline are flagged to support; nothing is cancelled automatically.
- **Error references**: an unexpected error shows the person a short reference, which finds every log line of that request.

## Quick start

Requirements: **Node.js 20.19+** (22 recommended, see `.nvmrc`).

```bash
git clone https://github.com/iligashi/albanian-diaspora-app-ka.git
cd albanian-diaspora-app-ka
npm install
cp .env.example .env.local
```

In `.env.local`, set a session secret and use the in-memory database:

```bash
SESSION_SECRET=<run: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))">
MONGODB_URI=memory
FEATURES=all   # optional: also show bills, bookings, plans, wallets and voice notes
```

```bash
npm run dev   # http://localhost:3000
```

`MONGODB_URI=memory` starts a throwaway MongoDB and fills it with demo data. The first run downloads the MongoDB binary (cached afterwards), and the data is gone when the server stops.

### Demo accounts

Password `demo-pass-2026` for all of them. These exist only in local demo data.

| Email | Role |
|---|---|
| `arben@demo.test` | Customer with family members, orders, a shared family wallet and a monthly plan |
| `besa@demo.test` | Arben's sister in Switzerland, shares the "Krasniqi family" wallet |
| `flora@demo.test` | Approved gift shop |
| `pastrim@demo.test` | Approved cleaning and check-in service |
| `admin@demo.test` | Operations |

### Using a real database

```bash
# .env.local
MONGODB_URI=mongodb://127.0.0.1:27017/diaspora-connect
SEED_ADMIN_EMAIL=you@example.com
SEED_ADMIN_PASSWORD=<at least 12 characters>
```

```bash
npm run seed            # creates the admin account
npm run seed -- --demo  # optional demo vendors, catalog and orders (refused in production)
```

## Configuration

All variables are validated at startup by [`lib/env.ts`](lib/env.ts); a missing or weak value stops the app with a clear message.

| Variable | Required | Description |
|---|---|---|
| `MONGODB_URI` | yes | MongoDB connection string, or `memory` for a seeded local database (blocked in production) |
| `SESSION_SECRET` | yes | At least 32 characters; signs session cookies |
| `NEXT_PUBLIC_APP_URL` | no | Public URL used for absolute links (default `http://localhost:3000`) |
| `PAYMENT_PROVIDER` | no | `test` is the only provider today: approves instantly, moves no money |
| `APP_ENV` | no | Where the app runs: `development`, `staging`, `demo` or `production`. Unset, a production build is `production`: card payments need a provider that moves real money there, and no setting allows the test provider. `staging` and `demo` take test payments, say so on every page and ask search engines not to list them. |
| `TEST_WEBHOOK_SECRET` | no | At least 32 characters; accepts signed test-provider webhooks at `/api/webhooks/test`. Ignored wherever test payments are refused |
| `MFA_KEY` | recommended | At least 32 characters; encrypts two-step sign-in secrets. Unset, a key derived from `SESSION_SECRET` is used, so rotating that would turn two-step sign-in off for everyone. Never change it once set |
| `LOG_LEVEL` | no | `debug`, `info` (default), `warn` or `error`: the lowest level written to the logs |
| `AUDIT_KEY` | recommended | At least 32 characters; keys the admin audit log's hash chain. Unset, a key derived from `SESSION_SECRET` is used, so rotating that would make older entries unverifiable. Never change it once set |
| `CRON_SECRET` | no | At least 24 characters; enables `/api/cron/daily` |
| `CRON_INTERVAL_MINUTES` | no | How often the scheduler calls the job (default `60`). `/api/health/jobs` reports it late after two intervals plus 15 minutes without a run |
| `FEATURES` | no | Capabilities beyond gift delivery: comma-separated `bills`, `bookings`, `plans`, `wallets`, `voice_notes`, or `all`. Empty (the default) is the gift-only launch pilot; see [launch scope](docs/product/launch-scope.md). Unknown names stop the app. |
| `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` | for `npm run seed` | First admin account |

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Development server on port 3000 |
| `npm run build` / `npm start` | Production build / server |
| `npm run lint` | ESLint (Next.js core web vitals + TypeScript rules) |
| `npm run typecheck` | `tsc --noEmit` in strict mode |
| `npm test` | Unit tests: workflows, money, occasions, plan dates, redirects |
| `npm run test:integration` | Every workflow against a real in-memory MongoDB |
| `npm run check` | Lint, typecheck, unit and integration tests in one go (what CI runs before the build) |
| `npm run seed` | Admin account, plus demo data with `--demo` |
| `npm run smoke -- <url>` | Post-deploy check of a deployment (`--commit <sha>` waits for that build to be live) |
| `npm run audit:verify` | Checks the admin audit log hasn't been tampered with (read-only; [how](docs/operations/audit-log-verification.md)) |
| `npm run db:backup` | Logical backup of the database in `MONGODB_URI` to `backups/` (personal data: keep it encrypted) |
| `npm run db:restore -- <dir> --to <uri>` | Checks a backup; with `--apply`, restores it into an empty database |

## Architecture

Detailed baseline: [current state](docs/architecture/current-state.md), [route map](docs/architecture/route-map.md) and [data ownership](docs/architecture/data-ownership.md). Shops and support work to the [vendor operating procedure](docs/operations/vendor-operating-procedure.md). Outages, backups and restores follow the [incident response](docs/operations/incident-response.md) and [backups and recovery](docs/operations/backups-and-recovery.md) runbooks. Payment, delivery and privacy problems follow the [escalation plan](docs/operations/escalation-plan.md). [Checking the audit log](docs/operations/audit-log-verification.md) shows whether anyone has tampered with it. Payment provider options are compared in [payment provider feasibility](docs/architecture/payment-provider-feasibility.md).

```mermaid
flowchart LR
  subgraph Browser
    UI[Server-rendered pages<br/>+ small client components]
  end
  subgraph Next.js
    MW[middleware.ts<br/>role-based routing]
    SA[Server Actions<br/>zod-validated forms]
    API[Route handlers<br/>/api/cron, /api/health,<br/>/api/webhooks, /media]
    SVC[lib/services<br/>orders, wallet, plans, media]
    DOM[lib/domain<br/>state machines, catalog, dates]
  end
  DB[(MongoDB<br/>+ GridFS)]
  PAY[Payment provider<br/>test today; Kosovo gateway next]

  UI --> MW --> SA --> SVC
  API --> SVC
  SVC --> DOM
  SVC --> DB
  SVC --> PAY
```

```
app/
  (auth)/                 login and register, with their server actions
  (app)/                  signed-in area: one shell, navigation per role
    dashboard, family, bills, gifts, services, activity, wallet, plans    customer
    vendor/               vendor workspace
    admin/                operations
    notifications, settings                                              every role
  api/cron/daily          the scheduled job: plans, reminders, deadlines, payments, outbox, reconciliation, audit check (Bearer CRON_SECRET)
  api/health              liveness and database check; /jobs reports whether the scheduled job is on time
  api/webhooks/[provider] signed payment provider webhooks
  media/[id]              access-checked photos and voice notes
lib/
  domain/                 pure logic: order state machines, catalog, occasions, plan dates
  services/               business logic: orders, wallet, plans, media, vendor, admin
  auth/                   password hashing, session tokens, safe redirects
  models.ts               Mongoose schemas
  validation.ts           zod schemas for every form
  payments.ts             payment provider interface
  log.ts                  structured, scrubbed JSON logs with a reference per request
instrumentation.ts        logs errors Next.js catches while rendering, with the digest people are shown
middleware.ts             role-based route protection
```

### Order workflows

Every status change goes through [`lib/domain/workflow.ts`](lib/domain/workflow.ts), which defines who may move an order to which status and whether that refunds the customer. The UI renders its action buttons from the same definitions, so the screens can't drift from the rules. The machines are checked for structural mistakes when they load, every (from, to, actor) combination is tested, and refused moves return a stable error code. Diagrams and full tables are in [docs/architecture/state-machines.md](docs/architecture/state-machines.md), generated with `npm run docs:state-machines`. What decides that an order is paid, the payment attempt and provider notification states, and the scheduled order and ledger checks are in [docs/architecture/payment-records.md](docs/architecture/payment-records.md). A gift order keeps its payment status and its fulfilment status in separate fields. Missed fulfilment deadlines alert support through `/api/cron/daily` and never cancel anything by themselves.

```
Gift payment:      awaiting_payment → paid → refunded (system, once the refund has gone through)
                                └→ payment_failed → paid
Gift fulfilment:   (starts when paid) pending_acceptance → accepted → preparing → ready → dispatched → delivered
                                        ├→ rejected  (vendor, refund)        (photo required)
                                        └→ cancelled (customer/admin, refund)
                   any step from accepted to dispatched → exception (vendor/admin, reason) → support decides

Booking:     awaiting_payment → requested → confirmed → in_progress → completed → review
                                  ├→ declined  (vendor, refund)
                                  └→ cancelled (customer/admin until work starts, refund)

Bill:        awaiting_payment → paid → settled  (admin records provider receipt)
                                  └→ refunded (admin, refund)

Refund:      (opened by any "refund" step, in the same update)
             refund_pending → refund_completed  (system, once the money is back)
                    └→ refund_failed (system, after 3 tries) → refund_pending (admin retry, reason)
```

A refund is retried until the money is back with the customer, and only then are they told it's done. One that keeps failing goes to support at `/admin/refunds`; nothing retries it again by itself.

Status updates are **atomic compare-and-set** (`findOneAndUpdate` matching the expected current status), so two people acting at once can't both succeed and a refund can never happen twice. Records edited through forms (products, services, business profile, family members) carry a `version`: a save from a copy that changed since it was opened is refused instead of silently undoing the other change. Every concurrent-write guard is listed in [current-state.md §6.7](docs/architecture/current-state.md).

### Money

- Amounts are **integer minor units** (cents for EUR), and every record that holds money stores its **`currency`** next to them. The platform operates in EUR; the supported currencies are listed in one place ([`lib/domain/money.ts`](lib/domain/money.ts)).
- Arithmetic goes through the **`Money` value object** (same file): add, subtract, multiply by a quantity, and percentages in basis points with explicit half-up rounding, all in integer maths. It refuses fractional amounts and refuses to mix currencies, so mistakes fail loudly. Charges, refunds, wallet movements and the payment provider all take `Money`, so an amount never travels without its currency.
- **Prices and fees are worked out in one place**, [`lib/domain/pricing.ts`](lib/domain/pricing.ts). The order services, the checkout forms and the seed data all call the same functions (`quoteGift`, `quoteBooking`, `quoteBill`), so the price a customer is shown is the price they are charged. The browser only previews; the server prices every order again from the database.
- A service fee (2.5%, min €0.99, max €9.99) is added on top. The bounds are set per currency, so adding a currency without them is a type error. Each order stores the fee rule it was priced with (`feeRule`, with a version), so changing the fee later never changes how an old order's fee is explained. Vendors see their payout, customers see the breakdown.
- Records written before the currency was stored are treated as EUR; `npm run backfill:currency -- --apply` writes it onto them (a dry run without `--apply`).
- Each checkout form sends an idempotency key, so a double submit or a retry after an error places one order and charges once, and finishes the plan or voice note a failed first try left undone. Reusing a key for a different order is refused. Opening the checkout again is a new checkout.
- Order changes and payment answers write an event in the same database update (a transactional outbox). A background step relays them and acts on them, so an order whose checkout stopped after a successful charge, or whose payment was confirmed later, still moves on. One worker at a time handles an event, under a lease; a worker that stops part way has its try counted and the event retried, and support hears once about an event that keeps failing.
- Every charge and refund is first recorded as a `PaymentAttempt` with its own idempotency key (sent to the provider), then given the provider's answer, then written to a `Transaction` ledger; the scheduled job finishes any a crash interrupted. Provider webhooks (`POST /api/webhooks/[provider]`) are checked against a signature over the raw body, stored once each in `ProviderEvent`, and only applied when they match what was asked for; anything else goes to support. Each event is handled under a lease, so two workers never handle it at once; failures are retried with backoff, then dead-lettered after 5 tries with one alert to support. Wallet movements also go to a `WalletEntry` ledger with the balance after each entry.
- Wallet balances come from a numbered, append-only ledger: only one writer can post each entry, so siblings paying at the same moment can never overdraw it, and a crash can't leave a balance its entries don't explain. Top-ups are recorded before the card is charged and credited once; the scheduled job finishes any that stopped part way and checks every balance against its ledger. Refunds of wallet payments return to the wallet.
- Orders store a **snapshot** of what they were placed for, so editing a family member or product, or renaming a shop, never rewrites history:
  - the recipient, including their notes for vendors;
  - each item's name, category, description and unit price;
  - the shop's or provider's name, and the bill provider's name;
  - the prices and the fee rule.

  These fields are `immutable` in the schema, so Mongoose drops any later update to them, nested paths included. Only status, events, proof photos, voice notes and reviews change after an order is placed. The shop's phone number is deliberately read live, because it's for contacting them now. For orders placed before the names were saved, `npm run backfill:snapshots -- --apply` fills in today's shop and provider names (a dry run without `--apply`).

### Recurring plans and scheduled jobs

Plans are placed ahead of their date (bills on the day, gifts 3 days and services 4 days before). `runDuePlans` records each occurrence (a `PlanRun`) before moving the plan on and places its order under a lease, with the run's key as the order's idempotency key. Overlapping runners never place the same order twice, and a run that stops part way is finished by the next one instead of being skipped. After 3 failures in a row a plan pauses and the customer is told why.

`GET /api/cron/daily` with `Authorization: Bearer $CRON_SECRET` runs every background step in dependency order: due plans, birthday reminders, missed-deadline alerts, provider webhook retries, interrupted payments and wallet top-ups, the outbox, abandoned booking holds, order and ledger reconciliation, wallet reconciliation and the audit log's chain check. Each run is recorded, and a failed step doesn't stop the ones that don't depend on it. It's safe to call more often than daily. Admins can also run plans and reminders with **Run due plans**, which asks for a fresh two-step code.

### Payments

[`lib/payments.ts`](lib/payments.ts) defines a `PaymentProvider` interface. The only implementation today is the **test provider**, which approves instantly and moves no money, and the UI says so. In production it is refused, with no setting to allow it, so checkout says card payments aren't available and no order is created. A public demo runs with `APP_ENV=demo`: it takes test payments and every page says it's a demo. Adding a real provider means one more adapter plus its webhook; order code doesn't change. Stripe can't pay Kosovo shops, so the shortlist is local gateways (Paysera Kosova, Raiffeisen Bank Kosovo); see [payment provider feasibility](docs/architecture/payment-provider-feasibility.md).

## Testing

```bash
npm run check
```

- **Unit tests** (`*.test.ts`, `node:test`) cover the order state machines, money maths, occasion dates (including 29 February and moving holidays), plan scheduling and the login redirect guard.
- **Permission tests** call every server action as every kind of user (signed out, customer, shop, admin, disabled) with features on and off, and send every page through the middleware as every role; see the [permission policy](docs/architecture/permission-policy.md).
- **Integration tests** (`*.itest.ts`) run the real services against an in-memory MongoDB: payments and refunds, cross-account access, double-booking, concurrent status changes, concurrent wallet debits, interrupted and declined top-ups, ledger reconciliation, invites, recurring-plan runs with overlapping runners, auto-pause, referral rewards, upload validation, sessions and two-step sign-in, the audit log's chain, rate limits shared across instances, and the business metrics, checked against hand-worked numbers.
- **CI** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs lint, typecheck, both test suites and a production build on every pull request and every push to `main`.

## Deployment

The app is a standard Next.js server and runs anywhere Node.js 20.19+ does (Vercel, Render, Fly.io, a VM or a container).

1. Provision MongoDB (for example MongoDB Atlas) and set `MONGODB_URI`.
2. Set `SESSION_SECRET`, `NEXT_PUBLIC_APP_URL` and `CRON_SECRET`.
3. `npm ci && npm run build && npm start`, then run `npm run seed` once to create the first admin.
4. Schedule an hourly `GET /api/cron/daily` with the `Authorization: Bearer <CRON_SECRET>` header. On GitHub, `.github/workflows/scheduled-jobs.yml` does it once the repository has the `PRODUCTION_URL` variable and the `CRON_SECRET` secret.
5. Point your uptime monitor or load balancer at `GET /api/health`, which returns `200` when the database answers and `503` when it doesn't, and a second monitor at `GET /api/health/jobs`, which returns `503` when the scheduled job is late or failing.
6. After each deploy, `npm run smoke -- <url>` (`.github/workflows/deploy-check.yml` runs it for every production deploy on Vercel).

Give the app its own database user with `readWrite` on its database only. The seed does not promote an account that already exists, so create the admin with an email nobody has signed up with. The live pilot's setup and open items are in [production deployment](docs/operations/production-deployment.md).

Rate limits (sign-in, sign-up, two-step codes, password changes, support messages, new orders) are kept in MongoDB, so every instance counts the same attempts.

## Security

- Sessions are signed JWTs in an **httpOnly, SameSite=Lax** cookie (secure in production) that name a server-side session, checked on every request: signing out, changing your password ("everywhere else") or an admin ends it at once. Nothing sensitive is kept in browser storage.
- `middleware.ts` keeps each role in its own area, and every page and action also calls `requireUser()`, which re-reads the user so disabled accounts lose access immediately.
- All input is validated with zod on the server. Every query is scoped to its owner, vendor or admin; other people's ids return "not found".
- Passwords use bcrypt (cost 12). Sign-in is rate limited per network address and email, per network address, and per account, and responds the same way for unknown emails. Limits are kept in the database, so every instance counts the same attempts.
- Post-login redirects only go to same-site paths (`//host` and `/\host` tricks are rejected).
- Uploads are size-limited and type-checked by their bytes, never by file name, and are served with a sandboxing CSP so they can never run as a page.
- Security headers: `X-Frame-Options`, `frame-ancestors`/`base-uri`/`object-src`/`form-action` CSP, `Permissions-Policy`, `Referrer-Policy`, `nosniff`, and HSTS in production.
- The app refuses to start without a strong `SESSION_SECRET`, and `MONGODB_URI=memory` is blocked in production.
- Every admin change is written to an append-only, hash-chained audit log before it runs; if that write fails, the change doesn't happen.
- Logs are JSON, with passwords, tokens, cookies, connection strings and emails scrubbed before they're written.

Admins must use two-step sign-in (authenticator app) outside local development, and every admin change (refunds, cancellations, account changes, running plans) asks for a fresh code. Remaining gaps are ranked in the [threat model](docs/architecture/threat-model.md). Every id-taking entry point and its ownership check is listed in the [authorization audit](docs/architecture/authorization-audit.md), and who may call what is in the [permission policy](docs/architecture/permission-policy.md).

Found a vulnerability? Please report it privately through the repository's **Security** tab (Report a vulnerability) rather than opening a public issue.

## Contributing

1. Branch from `main` (`feat/…`, `fix/…`, `chore/…`).
2. Keep commits focused, with [Conventional Commit](https://www.conventionalcommits.org/) messages (`feat:`, `fix:`, `docs:`…).
3. Run `npm run check` before pushing. CI must be green before merging.
4. New business rules belong in `lib/domain` or `lib/services` with tests, not in components.

## Roadmap

- A licensed Kosovo payment gateway (Paysera Kosova or Raiffeisen), with reconciliation, chargebacks and settlement
- Double-entry accounting for payments, provider fees, platform revenue, vendor payables and refunds
- Error tracking and tracing (Sentry or OpenTelemetry)
- WhatsApp and Viber notifications for families back home
- Live bill lookup from utility providers
- Albanian and English translations, and an installable PWA
- "Family at home" mode for relatives in Kosovo to request things themselves
- Construction and property management, diaspora-season planning, associations, more countries
- Product images in object storage
- End-to-end tests (Playwright) for the main flows

## License

[MIT](LICENSE) © Ilaz Gashi

---

<div align="center">
Built by <a href="https://github.com/iligashi">Ilaz Gashi</a>
</div>
