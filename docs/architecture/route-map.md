# Route map

> Roadmap task 2. Every route, server action and HTTP handler, mapped to its use case and
> to the module it belongs to in the target modular monolith (roadmap §3). Taken from
> `main` at `67a468f`.

**Gate**:
- `mw` means the middleware role gate.
- `requireUser(x)` is the server-side role check.
- **Scope** is how the code limits a request to the actor's own data.

## HTTP handlers

| Route | Method | Gate | Use case | Service | Target module |
|---|---|---|---|---|---|
| `/api/health` | GET | none | DB liveness ping | `connectDB` | platform/observability |
| `/api/cron/daily` | GET | Bearer `CRON_SECRET` (constant-time) | Run due plans and send birthday reminders | `runDuePlans`, `sendBirthdayReminders` | scheduling, notifications |
| `/media/[id]` | GET | `getCurrentUser` | Stream a proof photo or voice note | `openMedia` (scoped by `assertOrderAccess`) | platform/storage, fulfilment |
| `/signout` | GET | none | Clear a stale session cookie | none | identity |

## Server actions

| Action | File | Gate | Use case | Service → writes | Scope | Target module |
|---|---|---|---|---|---|---|
| `login` | `app/(auth)/actions.ts` | rate limit | Sign in | User (`lastLoginAt`) | email and password | identity |
| `register` | same | rate limit | Sign up, with optional referral code | User | n/a | identity, customers |
| `logout` | same | none | Sign out | none | n/a | identity |
| `updateProfileAction` | `app/(app)/account-actions.ts` | `requireUser()` | Edit profile | User | own id | customers |
| `changePasswordAction` | same | `requireUser()` | Change password | User | own id; current password required | identity |
| `markAllNotificationsReadAction` | same | `requireUser()` | Mark notifications read | Notification | `user` | notifications |
| `saveRecipientAction` | `app/(app)/customer-actions.ts` | `requireUser("customer")` | Add or edit a family member | `saveRecipient` → Recipient | `owner` | recipients |
| `deleteRecipientAction` | same | customer | Remove a family member | `deleteRecipient` → Recipient | `owner` | recipients |
| `payBillAction` | same | customer | Pay a utility bill, optionally repeating | `payBill` → Bill, Transaction, Wallet\*, Notification; `createPlan` → Plan | recipient `owner`; wallet membership | checkout, orders, payments (bills deferred) |
| `placeGiftOrderAction` | same | customer | Order a gift with an optional voice note, optionally repeating | `placeGiftOrder` → GiftOrder, Transaction, Wallet\*, Notification; `attachVoiceNote` → Media; `createPlan` | recipient `owner`; product active; vendor approved and covers the city | checkout, orders, payments |
| `requestBookingAction` | same | customer | Book a home service | `requestBooking` → Booking, Transaction, Wallet\*, Notification; `createPlan` | as above; slot check **not atomic** (R1) | checkout, orders, scheduling |
| `cancelGiftOrderAction` | same | customer | Cancel a placed gift, with refund | `updateGiftOrder` → GiftOrder, Transaction, Wallet\* | `assertOrderAccess` | orders, refunds |
| `cancelBookingAction` | same | customer | Cancel a booking, with refund | `updateBooking` | `assertOrderAccess` | orders, refunds |
| `reviewBookingAction` | same | customer | Review a completed booking | `reviewBooking` → Booking, Vendor (rating) | `customer`, completed, once | reviews |
| `createWalletAction` | `app/(app)/wallet/actions.ts` | customer | Create a family wallet | Wallet | `owner` | *payments/wallet (deferred)* |
| `topUpAction` | same | customer | Top up a wallet by card | `topUp` → provider charge, Wallet, WalletEntry, Notification | `memberWallet` | *wallet (deferred)*; non-atomic (R5) |
| `inviteAction` | same | customer | Invite by email | WalletInvite, Notification | `memberWallet` | *wallet (deferred)* |
| `respondToInviteAction` | same | customer | Accept or decline an invite | WalletInvite, Wallet | invite email equals the user's email | *wallet (deferred)* |
| `leaveWalletAction` | same | customer | Leave a family wallet | Wallet | `memberWallet`; not the owner | *wallet (deferred)* |
| `setPlanStatusAction` | `app/(app)/plans/actions.ts` | customer | Pause, resume or cancel a plan | `setPlanStatus` → Plan | `customer` | scheduling |
| `saveVendorProfileAction` | `app/(app)/vendor/actions.ts` | `requireUser("vendor")` | Create or edit the business profile | `saveVendorProfile` → Vendor, Notification (admins) | `user` | vendors |
| `saveProductAction` | same | vendor | Add or edit a gift product | `saveProduct` → Product | approved vendor; `vendor` | catalog |
| `saveOfferingAction` | same | vendor | Add or edit a service | `saveOffering` → Offering | approved vendor; `vendor` | catalog |
| `vendorGiftAction` | same | vendor | Accept, reject, dispatch or deliver a gift | `updateGiftOrder` | `assertOrderAccess` (vendor status **not** checked, R8) | fulfilment |
| `vendorBookingAction` | same | vendor | Confirm, decline, start or complete a booking | `updateBooking` | same as above | fulfilment |
| `uploadProofAction` | same | vendor | Upload a delivery or visit photo | `addProof` → Media, GiftOrder/Booking, Notification | `assertOrderAccess`; status gate | fulfilment, storage |
| `settleBillAction` | `app/(app)/admin/actions.ts` | `requireUser("admin")` | Record a utility receipt | `settleBill` → Bill, Notification | none (admin) | *bills (deferred)*, settlements |
| `refundBillAction` | same | admin | Refund a bill, with a reason | `refundBill` → Bill, Transaction, Wallet\* | none (admin); no step-up (R10) | refunds |
| `retryRefundAction` | same | admin | Retry a failed refund, with a reason | `retryRefund` → Bill/GiftOrder/Booking, PaymentAttempt, Transaction, Wallet\*, Notification | none (admin); no step-up (R10) | refunds |
| `setVendorStatusAction` | same | admin | Approve or suspend a vendor | `setVendorStatus` → Vendor, Notification | none (admin) | vendors |
| `setUserStatusAction` | same | admin | Enable or disable a user | `setUserStatus` → User | not self | identity |
| `runPlansAction` | same | admin | Run due plans now | `runDuePlans`, `sendBirthdayReminders` | none (admin) | scheduling |

\* Writes the wallet only when the payment source is a wallet.

## Pages

**Customer pages** (middleware gate: `customer`):

| Path | Purpose | Data access and scope | Target module |
|---|---|---|---|
| `/dashboard` | Overview, upcoming items, occasions | `customerOverview`, `customerActivity`, Recipient by `owner` | orders (read model) |
| `/family` | Saved family members | Recipient by `owner` | recipients |
| `/gifts` | Gift catalogue | `catalog-queries` (approved vendors, active products) | catalog |
| `/gifts/[productId]` | Product detail and order form | Product active; Vendor approved | catalog, checkout |
| `/gifts/orders` | Gift order history | GiftOrder by `customer` | orders |
| `/gifts/orders/[id]` | Gift order timeline and proof | GiftOrder `{_id, customer}` | orders, fulfilment |
| `/services` | Service catalogue | `catalog-queries` | catalog |
| `/services/[offeringId]` | Service detail and booking form | Offering active; Vendor approved | catalog, checkout |
| `/services/bookings` | Booking history | Booking by `customer` | orders |
| `/services/bookings/[id]` | Booking timeline, proof, review | Booking `{_id, customer}` | orders, reviews |
| `/bills`, `/bills/new`, `/bills/[id]` | Bill history, payment, detail | Bill by `customer` | *bills (deferred)* |
| `/activity`, `/activity/report` | Transactions and spending report | Transaction by `customer` | payments (read model) |
| `/wallet`, `/wallet/[id]` | Wallets, ledger, contributions | `walletsFor`, `memberWallet` | *wallet (deferred)* |
| `/plans` | Recurring plans | Plan by `customer` | scheduling |

**Vendor pages** (middleware gate: `vendor`):

| Path | Purpose | Data access and scope | Target module |
|---|---|---|---|
| `/vendor` | Vendor overview | `vendorOverview(vendor._id)` | fulfilment (read model) |
| `/vendor/profile` | Business profile | Vendor by `user` | vendors |
| `/vendor/catalog` | Products and services | by `vendor` | catalog |
| `/vendor/orders`, `/vendor/orders/[id]` | Gift queue and detail | GiftOrder `{_id, vendor}` | fulfilment |
| `/vendor/bookings`, `/vendor/bookings/[id]` | Booking queue and detail | Booking `{_id, vendor}` | fulfilment |

**Admin pages** (middleware gate: `admin`):

| Path | Purpose | Data access and scope | Target module |
|---|---|---|---|
| `/admin` | Platform overview, run plans | all | support / operations |
| `/admin/orders` | Gift order search, and queues of orders that need support (not accepted, late, problem reported, stuck, mine) with who has each and by when | all | gift orders |
| `/admin/orders/[id]` | One gift order: who has it and by when, people, money movements, proof, timeline with user names | all | gift orders |
| `/admin/bookings/[id]` | One booking: people, money movements, report from the visit, timeline with user names; cancel with refund, retry a failed refund. Reached from Problems, Refunds, Vendors and the audit log | all | bookings |
| `/admin/bills` | Bills to settle, and history | all | *bills (deferred)* |
| `/admin/problems` | Orders that disagree with the ledger, payments with no answer, provider notices and background tasks to check; mark handled, or send a stuck gift to the shop | all | problems |
| `/admin/refunds` | Refunds still being tried, and failed ones to retry (every order kind) | all | refunds |
| `/admin/vendors` | Vendor approvals | all | vendors |
| `/admin/users` | User enable and disable | all | identity |

**Pages open to every signed-in role:**

| Path | Purpose | Data access and scope | Target module |
|---|---|---|---|
| `/notifications` | Notification inbox | Notification by `user` | notifications |
| `/settings` | Profile, password, invite link | own User | customers, identity |

**Public pages:**

| Path | Purpose | Data access and scope | Target module |
|---|---|---|---|
| `/` | Landing page | none | none |
| `/login`, `/register` | Sign in and sign up | none | identity |

## Cross-module coupling to remove

These calls cross what will become module boundaries, by writing another area's
collections directly:

- **`orders` writes notifications and payments.** `services/orders.ts` calls `notify` (Notification) and `charge`/`refund` (Transaction, plus Wallet through `wallet.ts`) inline. In the target design these become outbox events and calls to the payments application contract.
- **`core.charge` calls `wallet.rewardReferral`,** so payments writes User (`referralRewardedAt`) and Wallet. Referral credit should react to a `payment.succeeded` event instead.
- **`reviews` writes Vendor.** `reviewBooking` updates `Vendor.ratingAverage`. That rating is a projection the vendors module should own, updated from a `review.created` event.
- **`media` reaches into orders.** `media.ts` reads and writes GiftOrder and Booking (`proofPhotos`, `voiceNote`). It should go through a fulfilment contract.
- **`admin` writes three modules' data.** `services/admin.ts` writes Bill, Vendor and User. Each operation should call that module's own use case.
- **Pages query models directly.** For example `Bill.find(...)` in `bills/page.tsx` and `Transaction.find` in `activity/page.tsx`. These should move to read-model functions owned by each module.
