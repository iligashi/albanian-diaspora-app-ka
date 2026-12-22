# Authorization audit

Roadmap task 10. Audited on 11 December 2026 against `main` after #16.

**Question:** can a signed-in user read or change data that belongs to another account (IDOR), or act outside their role?

**Answer:** no cross-account read or write was found. Every entry point that takes an id from the browser either:
- puts the owner in the database query itself (`{ _id, customer: user.id }`), or
- loads the record and checks it with `assertOrderAccess`.

The audit found five smaller problems. All five are fixed in the same PR and covered by tests in `lib/services/authorization.itest.ts`.

## How access is enforced

There are three layers, and every request passes all three:

1. **`middleware.ts`** keeps each role in its own area: `/admin`, `/vendor`, and the customer areas. It works from the signed JWT, so it is only the first line of defence.
2. **`requireUser(role)`** runs in every page and server action. It re-reads the user from the database, so a disabled account or a changed role takes effect on the next request (`lib/auth/session.ts`).
3. **The service function** scopes the record to its owner. This is the layer that stops IDOR, and the one this audit checks.

Rules the code follows:

- Ids from the browser are validated as ObjectIds: `idSchema` in actions, `isValidObjectId` in pages.
- A record that exists but belongs to someone else gets the same answer as a missing one, so ids can't be probed.
- Admins can see and act on every order, by design. Their actions record who did them.

## Inventory

### Customer actions (`app/(app)/customer-actions.ts`, `wallet/actions.ts`, `plans/actions.ts`)

| Entry point | Id from the browser | Check |
|---|---|---|
| `saveRecipientAction` / `deleteRecipientAction` | recipient | Query `{ _id, owner: customer }` |
| `payBillAction`, `placeGiftOrderAction`, `requestBookingAction` | recipient, product/offering, wallet | Recipient: `ownedRecipient` (`{ _id, owner }`). Product/offering: must be active and belong to an approved shop. Wallet: `debitWallet` requires membership in the query. |
| `cancelGiftOrderAction`, `cancelBookingAction` | order / booking | `assertOrderAccess` (customer must own it); the state machine only allows the customer to cancel |
| `reviewBookingAction` | booking | Query `{ _id, customer, status: completed, no review yet }` |
| `attachVoiceNote` (inside order placement) | order (server-created) | Query `{ _id, customer }` |
| `topUpAction`, `inviteAction`, `leaveWalletAction` | wallet | `memberWallet`: `{ _id, "members.user": user }` |
| `respondToInviteAction` | invite | Query `{ _id, email: user.email, status: pending }` |
| `setPlanStatusAction` | plan | Query `{ _id, customer }` |
| `createPlan` (after an order) | recipient, product, wallet | Stored as given, but every run goes through the order functions above, which check them again |

### Vendor actions (`app/(app)/vendor/actions.ts`)

| Entry point | Id from the browser | Check |
|---|---|---|
| `saveVendorProfileAction` | none | Shop looked up from the user; changing `kind` refused |
| `saveProductAction` / `saveOfferingAction` | product / offering | `approvedVendor`, then query `{ _id, vendor: own shop }` |
| `vendorGiftAction` / `vendorBookingAction` | order / booking | `assertOrderAccess` in write mode: own shop, and the shop must be approved |
| `uploadProofAction` | order / booking | Role must be vendor or admin; `assertOrderAccess` in write mode |

### Admin actions (`app/(app)/admin/actions.ts`)

All admin actions require `requireUser("admin")`.

- Order and booking changes record the admin's id on the event (`by`) and require a reason for cancellations and refunds.
- Shop and account status changes record the admin (`statusChangedBy`, `statusChangedAt`). This was added in this audit.
- An admin can't disable their own account.

### Pages with an id in the URL

| Page | Check |
|---|---|
| `/bills/[id]`, `/gifts/orders/[id]`, `/services/bookings/[id]` | Query `{ _id, customer }` → 404 |
| `/vendor/orders/[id]`, `/vendor/bookings/[id]` | Query `{ _id, vendor: own shop }` → 404 |
| `/wallet/[id]` | `memberWallet` → 404 |
| `/gifts/[productId]`, `/services/[offeringId]` | Public catalogue: active item from an approved shop only |
| `/admin/orders/[id]`, `/admin/bookings/[id]` | Admin only; opening one is recorded in the audit log |

### Route handlers

| Route | Check |
|---|---|
| `GET /media/[id]` | `openMedia`: the file's order must pass `assertOrderAccess` in read mode. Anything else gives the same 404 as an unknown id. Served with a sandbox CSP. |
| `GET /api/cron/daily` | `Bearer CRON_SECRET`, constant-time comparison; disabled when the secret is unset |
| `GET /api/health` | Public, no data |
| `GET /signout` | Clears the session cookie only (see finding 6) |

### Injection (threat model X2)

- Every action parses input with zod into strings, numbers and enums before any query, so no request can pass an object (`{ "$ne": … }`) into a filter.
- Ids are checked as ObjectIds.
- The admin user search escapes regex characters. The admin order search matches emails exactly and strips references down to `[A-Z0-9-]` before building a pattern.
- Query-string values are strings or arrays. Admin pages now use `singleParam` so an array is ignored rather than crashing the page.

## Findings

| # | Finding | Severity | Status |
|---|---|---|---|
| 1 | **Suspended shops lost their own media.** The media route used the write check, which refuses a suspended shop. Order pages still opened, but their photos and voice notes returned 404. | Low (availability) | Fixed: `assertOrderAccess(…, "read")` for media |
| 2 | **Existence oracle.** A missing order or booking said "Order not found." while someone else's said "Not found.", so a caller could tell whether an id existed. | Low | Fixed: one `NOT_FOUND` message |
| 3 | **No actor on status changes** (threat model A2). Approving or suspending a shop, and enabling or disabling an account, didn't record which admin did it. | High (accountability) | Fixed: `statusChangedBy` / `statusChangedAt` on `Vendor` and `User` |
| 4 | **Repeated query parameters crashed admin search** (`?q=a&q=b` made `q` an array, and `.trim()` threw a 500). | Low | Fixed: `singleParam` |
| 5 | **No tests for most cross-account paths.** Only "another vendor can't touch the order" was tested. | Medium | Fixed: 15 tests in `authorization.itest.ts` covering recipients, orders, media, reviews, plans, wallets, invites, catalogue edits, suspended shops and admin accountability |
| 6 | `/signout` is a `GET`, so another site can sign a user out (logout CSRF). It only clears the cookie. | Low | Accepted. Revisit with session revocation (threat model I3). |
| 7 | Paying from a wallet the customer isn't in creates an order that ends `payment_failed`, instead of being refused up front. No money moves and no access is gained. | Low | Accepted. Revisit with the wallet redesign (task 19). |
| 8 | Admins can disable other admins, and see and act on every order. | By design | Covered by threat model A1/A5 (MFA, admin runbook) |

## Keeping it this way

Rules for new code:
- Every new entry point that takes an id puts the owner in the query or calls `assertOrderAccess`.
- Missing and forbidden ids get the same answer.
- Every new entry point gets a cross-account test in `authorization.itest.ts`.

Task 11 extends this into a test matrix of every role against every action: see the [permission policy](permission-policy.md).
