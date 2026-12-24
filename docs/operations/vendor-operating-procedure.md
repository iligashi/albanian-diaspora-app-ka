# Vendor operating procedure: gift delivery pilot

Roadmap task 6. This is what a partner shop agrees to and what support checks, for the gift-delivery launch described in [launch scope](../product/launch-scope.md). It is written for two readers:

- **Shops**, for onboarding and as a printed checklist at the counter.
- **Support**, who verify shops, watch the queue in `/admin/orders` and enforce this procedure.

Each rule is labelled:

- **Enforced:** the app refuses anything else. The source is named so the doc can be checked against the code.
- **Policy:** agreed with the shop and checked by support. The app doesn't enforce it yet.
- **Gap:** needed before real launch, with the roadmap task that closes it.

An Albanian translation is needed before onboarding shops (roadmap §12, Albanian and English).

---

## 1. Joining the platform

| Step | Who | Rule | Type |
|---|---|---|---|
| 1. Create an account and fill in the business profile at `/vendor/profile`: name, phone, home city, cities you deliver to, description. | Shop | Business type is fixed after the first save. Changing it goes through support. | Enforced (`saveVendorProfile`) |
| 2. Application goes to every admin as a notification. | App | New profiles start as `pending`. Pending shops can't list products or receive orders. | Enforced (`approvedVendor`, `placeGiftOrder`) |
| 3. Verification call and visit. | Support | Check the checklist in §1.1 before approving. Record the outcome in support's vendor register (outside the app); the Approve button takes no note. | Policy |
| 4. Approve at `/admin/vendors`. The shop is notified. | Support | Only approved gift shops appear to customers. | Enforced |
| 5. Add products at `/vendor/catalog`. | Shop | See §2. | Enforced / policy |

### 1.1 Verification checklist (support)

Before approving, support confirms:

- [ ] The business is registered in Kosovo (registration number seen and noted).
- [ ] The phone number on the profile answers and belongs to someone who can accept orders.
- [ ] The shop can deliver to every city it ticked, within the delivery day.
- [ ] Someone at the shop can use the vendor pages on a phone, including taking and uploading a photo.
- [ ] The shop has read this procedure and agreed to the fee and payout terms in §6.
- [ ] Payout details have been collected **outside the app**, by support, and stored in the agreed finance location. The app must never hold bank details (roadmap §2.1: support has no unnecessary access to payment credentials).

**Gap:** the app keeps no verification record: approving a shop stores no note and no checklist. Until it does, the checklist result, the date and the reviewer's name go in support's vendor register. An in-app verification record with the reviewer's id belongs to roadmap task 10 (authorization audit) or a later admin-security task.

---

## 2. Catalogue

| Rule | Type |
|---|---|
| Gift shops list products. Each product needs a name, a category (flowers, cakes, food baskets, sweets, household, other), a price in euros, and an optional description. | Enforced (`productSchema`) |
| A product can be switched off. Switched-off products can't be ordered. | Enforced (`placeGiftOrder` reads `active: true`) |
| Changing a price doesn't affect orders already placed. Each order keeps the price, item name and recipient as they were at checkout. | Enforced (snapshot on `GiftOrder`) |
| Photos and descriptions show what the customer will actually receive. Seasonal items say so. | Policy |
| **Switch a product off as soon as you can't make it.** There is no stock count, so the app keeps selling a product until it's switched off. | Policy. **Gap:** availability/capacity per day (roadmap §4.5) |
| Prices include everything the shop delivers: the gift, wrapping and delivery inside its service cities. The shop doesn't ask the recipient for money. | Policy |

---

## 3. Handling an order

The customer pays before the shop sees the order. A new paid order arrives as an in-app notification, "New gift order", and appears in `/vendor/orders`.

```
pending_acceptance ─accept─▶ accepted ─start preparing─▶ preparing ─ready─▶ ready ─out for delivery─▶ dispatched ─mark delivered─▶ delivered
   │                                                                                                             (needs a photo)
   └─reject─▶ rejected (refund)

From accepted to dispatched: "Report a problem" ─▶ exception ─▶ support decides
Support can cancel (with refund) at any step before dispatch, and from an exception.
```

| Step | Deadline | Rule | Type |
|---|---|---|---|
| **Accept or reject** | **12 hours after payment, or 10:00 (Kosovo time) on the delivery day, whichever comes first.** This is the deadline set in [launch scope](../product/launch-scope.md). | Orders not accepted in time go to support's **Needs attention** queue. Support calls the shop. If the shop can't take it, support cancels with a reason and the customer is refunded in full; the customer can then order from another shop. Nothing is cancelled automatically. | The shop sees the deadline on the order page. When it passes, the scheduled job alerts support and reminds the shop, once (`escalateMissedDeadlines`). Accepting on time is policy. **Gap:** orders can't be reassigned to another shop; no reminder before the deadline (task 24) |
| **Reject** only if you truly can't deliver. | Same as above | A reason is required and is shown to the customer, who is refunded in full automatically. | Enforced (`requiresReason`, #8) |
| **Start preparing**, then **Ready for delivery**. | Before the delivery date | The order page shows items, recipient, address, phone, delivery date and the card message. Write the card message exactly as given. | Enforced (each step is a transition); writing the card is policy |
| **Out for delivery** when the gift leaves the shop. | **By 16:00 (Kosovo time) on the delivery date** | The customer is notified. Missing the time alerts support. | Enforced (transition, deadline alert) |
| **Deliver and take a photo.** | On the delivery date | See §4. | Enforced: at least one photo before *delivered* (#9) |
| **Mark delivered.** | Right after handing over, **by 20:00 on the delivery date** | Only possible once a photo is added. The customer is notified, and can report a problem to support for 48 hours. Missing the time alerts support. | Enforced (#9, deadline alert); the 48-hour window is shown to the customer, and handling reports is policy |

**Customer cancellations:** a customer can cancel until the shop accepts. The shop is notified and must stop work. After acceptance, only support can cancel, with a reason.

### 3.1 When something goes wrong

Once the order is accepted, the shop uses **Report a problem** on the order page and says what happened. The order moves to *exception*. Support is notified, the family is told there's a problem, and the shop can't move the order any further. Support then decides: back to preparing, back out for delivery, confirm it delivered (with a reason, when there's no photo), or cancel it with a full refund. Call support as well when it's urgent.

**What support can and can't do in the app today:**

- An order can be cancelled from `/admin/orders` with a reason, and a full refund, at any step before *dispatched* and from *exception*.
- An order that is *dispatched* can't be cancelled directly. Support (or the shop) reports a problem first, and support then resolves the exception.
- There is no way to add a note to an order without changing its status, and no way to move an order to another shop.

So support records decisions the states don't capture (a new date, a substitute, who was called) in the **support case log outside the app**, under the order reference.

| Situation | What the shop does | What support does |
|---|---|---|
| Can't make the item (out of stock, quality) after accepting | Report a problem **before** the delivery date. Don't substitute without approval. | Ask the customer: agreed substitute or new date (record it in the case log), or cancel with a full refund. |
| Recipient not home | Try the phone number on the order. Wait at least 10 minutes. Don't leave the gift outside unless the recipient asked. Report a problem. | Contact the customer and agree on a second attempt or a neighbour. Record it in the case log. |
| Wrong or unreachable address | Report a problem from the address. | Get the right address from the customer and agree on a second attempt (back out for delivery), recorded in the case log. If there's no way to deliver, cancel with a refund. |
| Recipient refuses the gift | Take a photo of the gift (not the person), keep the gift, report a problem. | Agree on a retry with the customer, recorded in the case log, or cancel with a refund. |
| Gift damaged in transit | Don't deliver it. Report a problem. | Agree on a replacement or new date. |
| Late: the delivery date will be missed | Report a problem as soon as you know. | Missed deadlines alert support anyway and the order shows in **Needs attention**; update the customer proactively. |

**Gaps, launch blockers for the pilot:**

- Internal support notes on an order, separate from customer-visible messages (roadmap §12.3).
- Reassigning an order to another shop.

---

## 4. Delivery photos

Photos are the proof that the family paid for. The customer sees them on the order page.

| Rule | Type |
|---|---|
| At least one photo before the order can be marked delivered. | Enforced (#9) |
| Up to 6 photos per order, JPEG, PNG or WebP, at most 6 MB each. Files are checked by content, not by name. | Enforced (`media.ts`) |
| Photos can be added once the order is *accepted*, including during an exception and after delivery. They can't be deleted or replaced by the shop. | Enforced (append-only `proofPhotos`) |
| **Photograph the gift at the door or in the recipient's hands.** The address or house should be recognisable to the family. | Policy |
| **Only include the recipient's face if they agree.** Never photograph ID documents, other people's children, or the inside of the home beyond the doorway. | Policy |
| **Turn off location tagging on the phone camera.** The app removes GPS data from every photo on upload (task 26), but the phone keeps it in its own gallery. | Enforced on upload (task 26). **Gap:** private object storage (roadmap §10) |
| Photos are private: only the customer, the shop and support can open them. | Enforced (`openMedia` → `assertOrderAccess`) |

---

## 5. Suspension

Support may suspend a shop, with a reason sent to the shop, for:

- repeated late or missed deliveries, or a pattern of rejections after acceptance;
- delivery photos that don't show the delivery, or are reused;
- asking recipients for money, or substituting gifts without approval;
- a complaint that needs investigation.

| What happens on suspension | Type |
|---|---|
| The shop disappears from customers immediately. | Enforced |
| The shop can still see its orders but can't accept, dispatch, deliver, reject or add photos. | Enforced (#7) |
| Every admin is notified with the open order references. They appear under the suspended shop in `/admin/vendors` and in **Needs attention** in `/admin/orders`. | Enforced (#7, #10) |
| Support calls the shop about each open order. Orders already out for delivery are confirmed with the shop by phone; if they can't be delivered, support reports a problem and resolves it. Earlier ones are cancelled with a refund or wait for reinstatement. | Policy |
| Reinstating restores access to the same open orders. | Enforced |

---

## 6. Fees and payouts

| Rule | Type |
|---|---|
| The customer pays the item total plus a **service fee** of 2.5% (minimum €0.99, maximum €9.99). The fee is the platform's; the shop isn't charged it. | Enforced (`serviceFee` in `lib/domain/pricing.ts`) |
| The shop's earnings for an order are the **item subtotal**, as shown under "Your payout" on the order page. | Enforced (display) |
| Rejected and cancelled orders earn nothing. Delivered orders are payable. | Policy |
| **Payouts are made by support outside the app**, on an agreed schedule (proposed: weekly, for orders delivered in the previous week), with a statement listing each order reference and amount. | Policy. **Gap:** settlement statements from immutable ledger entries, maker/checker payouts (roadmap §5.6, tasks 8, 20 and 25) |
| Whether the platform also takes a commission from the shop is undecided. | **Open:** decided in the payment and merchant model ADR (task 8) |

Until settlement is built, the "Earned this month" figure on the vendor overview adds up the item subtotals of orders delivered this month. It is an estimate read from mutable order totals, not a statement (risk R13 in [current state](../architecture/current-state.md)).

---

## 7. Support's daily routine

1. Open `/admin/orders` (**Needs attention**, most urgent first). Take each flagged order, or give it to someone, so it has an owner ([times](escalation-plan.md#who-has-an-order-and-by-when)). Then, for each:
   - **Not accepted in time:** call the shop. If they can't take it, cancel with a reason.
   - **Past delivery date:** call the shop, then update the customer.
   - **Shop suspended:** follow §5.
2. Check `/admin/vendors` for pending applications; verify with §1.1.
3. Check notifications for cancellations and new applications.

How fast to act on each problem, and when to pass it on, is in the [escalation plan](escalation-plan.md).

**Gap:** this routine depends on someone opening the page. A scheduled check that alerts support (roadmap §6.4, task 24) replaces step 1's polling.

---

## Open questions for the pilot

These need a decision from the business owner before onboarding the first five shops (roadmap §20, phase 5):

1. Is the launch-scope acceptance deadline (12 hours after payment or 10:00 on the delivery day) workable for small shops that open late or close on Sundays?
2. Payout schedule and method (bank transfer, weekly?), and who approves each batch.
3. Commission from shops, on top of the customer service fee, yes or no (task 8).
4. Substitution policy: can a shop substitute an equal-value item without asking, for flowers in particular?
5. Who pays when a delivery fails because of a wrong address the customer gave?
