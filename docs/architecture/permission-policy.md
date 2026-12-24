# Permission policy

Roadmap task 11. This page lists who may call each server action and visit each page, and the tests that enforce it. [Authorization audit](authorization-audit.md) (task 10) covers the other question: once someone is let in, can they reach another account's records?

## Gates

A request has to pass every gate that applies to it, in this order:

| Gate | Where | A refused request gets |
|---|---|---|
| Signed in | `middleware.ts`, then `requireUser` | Pages and actions: redirect to `/login` |
| Account active | `requireUser` re-reads the user from the database | Redirect to `/signout`, which clears the cookie |
| Role | `middleware.ts` area, then `requireUser(role)` using the **database** role | Redirect to the user's own home (`/dashboard`, `/vendor` or `/admin`) |
| Feature switched on | `assertFeature` (actions) / `requireFeature` (pages) | "This isn't available yet." / 404 |
| Shop approved | `approvedVendor` for catalogue writes; `assertOrderAccess(…, "write")` for order changes and proof | "Your business is waiting for approval." / "…is suspended…" |
| Owns the record | Owner in the query, or `assertOrderAccess` | "Not found." (see the authorization audit) |

The role comes from the database on every request. A token that still says "admin" after the account changed role, or a token for a deleted account, gets nothing.

## Server actions

Key:
- **✓** the role is let in.
- **–** the role is sent to its own home page.
- Signed-out visitors are always sent to `/login`.
- Disabled accounts of any role are always sent to `/signout`.

| Action | Customer | Shop | Admin | Feature |
|---|---|---|---|---|
| `saveRecipientAction`, `deleteRecipientAction` | ✓ | – | – | |
| `placeGiftOrderAction`, `cancelGiftOrderAction` | ✓ | – | – | |
| `payBillAction` | ✓ | – | – | bills |
| `requestBookingAction`, `cancelBookingAction`, `reviewBookingAction` | ✓ | – | – | bookings |
| `createWalletAction`, `topUpAction`, `inviteAction`, `respondToInviteAction`, `leaveWalletAction` | ✓ | – | – | wallets |
| `setPlanStatusAction` | ✓ | – | – | plans |
| `saveVendorProfileAction` | – | ✓ | – | |
| `saveProductAction`, `vendorGiftAction`, `uploadProofAction` | – | ✓ (approved only) | – | |
| `saveOfferingAction`, `vendorBookingAction` | – | ✓ (approved only) | – | bookings |
| `setVendorStatusAction`, `setUserStatusAction`, `adminGiftAction`, `signOutEverywhereAction`, `resetMfaAction` | – | – | ✓ (step-up) | |
| `runPlansAction`, `assignGiftOrderAction`, `assignSupportMessageAction`, `markSupportMessageAnsweredAction`, `markSupportMessageDoneAction`, `reopenSupportMessageAction`, `resolveProblemAction`, `sendGiftToShopAction` | – | – | ✓ (step-up) | |
| `adminBookingAction` | – | – | ✓ (step-up) | none: support can always refund existing bookings |
| `retryRefundAction` | – | – | ✓ (step-up) | none: support can always retry a refund owed, whatever it was for |
| `settleBillAction`, `refundBillAction` | – | – | ✓ (step-up) | bills |
| `updateProfileAction`, `changePasswordAction`, `markAllNotificationsReadAction` | ✓ | ✓ | ✓ | |
| `endSessionAction`, `endOtherSessionsAction` (your own sessions only) | ✓ | ✓ | ✓ | |
| `beginMfaSetupAction`, `confirmMfaSetupAction`, `regenerateRecoveryCodesAction`, `disableMfaAction`, `confirmIdentityAction` (your own account only; the first needs your current password, the others a code) | ✓ | ✓ | ✓ | |

`login`, `verifyLoginCode` and `register` (`app/(auth)/actions.ts`) are for signed-out visitors. They are rate limited, and registration only creates customer or shop accounts. `verifyLoginCode` only acts on the account named by the short-lived challenge cookie the password step set.

`sendSupportMessageAction` (`app/help/actions.ts`, the help page's contact form) is open to everyone, signed in or not, so people who can't sign in can still reach support. It's limited to 5 messages an hour per address and per account. A signed-in sender's name and email come from their account, never from the form.

**Admin area and step-up (DC-013).** Outside local development, `requireUser("admin")` also needs two-step sign-in on and a code entered for the session; otherwise it sends the admin to set it up (`/settings#security`). Actions marked *step-up* also need a code entered within the last 15 minutes (`requireStepUp`, at sign-in or at `/confirm`); without one they return `stepUp: true` and change nothing. The page then asks for a code in place (`withStepUp` / `withStepUpForm` in `components/shared/step-up.tsx`, through `confirmIdentityAction` with `stay`) and, once it's accepted, sends the same action again; the server checks it afresh, so the prompt grants nothing by itself.

**Audit log (DC-013).** Every action in `app/(app)/admin/actions.ts` runs through `audited` (`lib/services/audit.ts`) after `requireUser("admin")`: a "requested" entry first, then how it ended. The step-up check runs inside, so refusals are recorded as "denied"; non-admins are turned away before anything is written. The users list, the support messages and a gift order's page record that they were opened. Admin → Audit log (`/admin/audit`) shows the entries.

## Pages

Each area of the app belongs to one role. The middleware sends everyone else to their own home page, and the page calls `requireUser` with the same role.

| Area | Roles |
|---|---|
| `/dashboard`, `/family`, `/gifts`, `/bills`, `/services`, `/activity`, `/wallet`, `/plans` | customer |
| `/vendor` | shop |
| `/admin` | admin |
| `/notifications`, `/settings` | any signed-in role |
| `/help` | everyone, signed in or not |

## Tests

| Test | What it proves |
|---|---|
| `lib/policy.itest.ts` | Calls **every exported server action** as six kinds of visitor: signed out, customer, shop, admin, disabled customer and disabled admin. It does this twice: with every feature on, and as the gift-only pilot. That is 372 calls. It also checks that: <ul><li>a pending shop can't list anything;</li><li>a suspended shop can't move orders or add proof, and nothing changes;</li><li>a stale "admin" token for a customer gets nothing;</li><li>a token for a deleted account is refused.</li></ul> A further test fails when someone adds a server action without adding it to the policy. |
| `lib/route-policy.test.ts` | Sends every page in `app/(app)` through the real middleware as each role and as a signed-out visitor. It also checks that the page asks `requireUser` for the same role, so neither layer depends on the other being right. |
| `lib/services/authorization.itest.ts` | Cross-account access (task 10). |

`policy.itest.ts` runs the real actions, sessions and database. Only Next's request APIs (`cookies`, `redirect`, `revalidatePath`) are replaced, using Node's test module mocks. For that reason, `npm run test:integration` runs with `--experimental-test-module-mocks`.

## Changing the policy

When you add a server action:
1. Add it to `ACTIONS` in `lib/policy.itest.ts` and to the table above. The coverage test fails until you do.
2. Call `requireUser(role)` first, or `assertFeature` and then `requireUser`.

When you add an area of the app:
1. Add it to `AREAS` in `middleware.ts`.
2. Give its pages the same `requireUser(role)`. The route test fails if the two disagree.
