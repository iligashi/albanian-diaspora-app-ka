# Launch scope: gift delivery only

> Roadmap task 4. **Decision (2026-12-11, product owner):** the first production launch is
> gift delivery only. Everything else that exists in the codebase stays built but is switched
> off for the pilot.

## 1. The one transaction we launch

The flow we launch:

1. A customer living abroad creates an account.
2. They add a family member in Kosovo.
3. They choose a gift from an approved local shop that delivers to that city.
4. They pay. The order becomes *paid* only after the payment provider confirms it.
5. The shop accepts the order, prepares it, sends it out and marks it delivered with a photo.
6. The customer follows the order and sees the photo.
7. Support can cancel, refund or resolve any exception, with a full audit trail.

The full journey, including every failure path, is in [customer-journeys.md](customer-journeys.md).

## 2. In scope for the pilot

| Area | In scope | Exists today? |
|---|---|---|
| Customer account | Register, sign in, profile, password change | Yes |
| Contact verification | Verified email before the first order | **No.** Must be built. |
| Password reset | Self-service reset by email | **No.** Must be built. |
| Recipients | Family address book: name, phone, city, address, optional birthday | Yes |
| Vendor onboarding | Application, admin approval, suspension | Yes. Suspended vendors still reach their open orders (risk R8). |
| Catalogue | Gift products: name, price, category, active flag; cities each shop delivers to | Yes. Product photos are missing. |
| Availability | Shop delivers to the city; lead time of at least 1 day; daily capacity | Partly. There's no capacity limit. |
| Checkout | One shop and one product per order, with a price and fee breakdown before payment | Yes |
| Payment | Real provider with a webhook as the only source of truth for *paid* | **No.** The test provider only (R2–R4). |
| Vendor fulfilment | Accept or reject with a reason, out for delivery, delivered | Yes. A reason is required (#8) and so is a delivery photo (#9). |
| Delivery proof | At least one photo before *delivered*, in private storage | Partly. Photos are optional and stored in GridFS. |
| Notifications | In-app now; transactional email for receipts and status | In-app only |
| Cancellation and refund | Customer cancels before the shop accepts; support cancels after; refunds are confirmed by the provider | Partly (R6) |
| Reviews | Verified-order reviews for gifts | **No.** Exists for bookings only. |
| Operations console | Find an order, see its timeline, cancel or refund with a reason code, manage vendors and users | Partly. There is no gift order view for admins. |
| Audit trail | Who did what, when, and why, on every order and admin action | Partly. Events record the role, not the user. |

## 3. Out of scope for the pilot (switched off, not deleted)

| Capability | Why it waits | What would bring it back |
|---|---|---|
| **Bill payments** | The platform would collect money and pay utilities by hand. That needs a partner that settles directly with the utilities, and possibly a licence. | A signed partner, a settlement model and a legal opinion |
| **Service bookings** | Fulfilling home services is a harder operation, and slot allocation is unsafe (R1). | Gift operations run reliably, plus atomic slot reservation |
| **Recurring plans** | Unattended charges need proven payment reliability and saved-card consent. | Phase 3 exit criteria met |
| **Family and personal wallets, referral credit** | Stored value may be regulated, and top-up isn't atomic (R5). | Legal and provider approval, and a double-entry ledger (roadmap §5.7) |
| **Voice notes on gifts** | Nice to have. It adds storage and moderation scope. | After the pilot, if customers ask for it |
| **Multi-item or multi-shop cart** | Settlement complexity | After single-shop settlement is proven |

Implementation rule: these capabilities get hidden behind a server-side feature flag that
defaults to **off** in production. Their routes return 404, their actions refuse, and their
navigation entries disappear. The code and tests stay so the features can come back.
Existing data is not migrated or deleted.

## 4. Pilot targets (roadmap §2.4 and Phase 5)

- 5 vetted gift shops with written pilot agreements, covering at least Prishtinë plus 2 more cities.
- 20 diaspora families as the first cohort.
- 30 completed orders before scaling.
- Delivery proof on at least 95% of delivered orders.
- All payment discrepancies resolved daily.
- We measure:
  - order completion rate
  - time for the shop to accept
  - on-time delivery
  - disputes per 100 orders
  - repeat purchase within 60 days

## 5. Product rules for the pilot

- **Lead time:** the delivery date is at least 1 day ahead, which is today's rule. Shops can set a later cut-off. *(Capacity and cut-off are new.)*
- **Shop acceptance deadline:** 12 hours after payment, or by 10:00 on the delivery day, whichever comes first. If it's missed, the order goes to operations. It is not cancelled automatically.
- **Customer cancellation:** free until the shop accepts. After that, only support can cancel, following the refund policy.
- **Refunds:** always to the original payment method. The provider has to confirm the refund before the customer is told it's done.
- **Fees:** service fee of 2.5%, minimum €0.99, capped at €9.99. It is shown separately before payment and never hidden in the price.
- **Currency:** EUR only.
- **Languages:** English and Albanian. *(Albanian UI is new.)*

## 6. Open questions for the owner

- [ ] Payment provider and merchant entity (roadmap task 7: feasibility matrix).
- [ ] Who delivers: each shop delivers itself, or a courier partner.
- [ ] Refund policy after the shop has accepted (full, partial, or a credit to the next order).
- [ ] Pilot cities and the five shops.
