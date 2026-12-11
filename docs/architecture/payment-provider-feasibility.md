# Payment provider feasibility

Roadmap task 7 (§5.1). This compares the ways DiasporaConnect could take real card payments for the gift pilot and pay partner shops. It is the input to the payment and merchant model ADR (task 8, `decisions/ADR-0002-payment-provider.md`).

**Status:** desk research only, December 2026. The roadmap rule is: get **written answers** from banks and providers before building anything. Every cell marked *Ask* is a question for that provider, listed in [§4](#4-questions-to-send). Nothing here is a commitment, a quote or legal advice.

---

## 1. What we need

The gift pilot (see [launch scope](../product/launch-scope.md)) puts these requirements on a provider:

| # | Requirement | Why |
|---|---|---|
| R1 | Accepts a **Kosovo-registered** business, or one we could realistically set up. | The company and shops are in Kosovo. |
| R2 | Accepts **foreign cards**: customers are in Germany, Switzerland, the UK, the US and elsewhere, paying in EUR (and ideally CHF, GBP, USD). | The customer is the diaspora, not people in Kosovo. |
| R3 | **Hosted checkout** or tokenized fields, so card data never touches our servers (keeps us out of PCI scope). | Security (roadmap §9.4). |
| R4 | **3-D Secure / SCA**. | Required for EU/UK cards. |
| R5 | **Signed webhooks** with retries and a unique event id. | Only a verified webhook may mark an order paid (roadmap §5.3). |
| R6 | **Full refunds by API**, ideally partial refunds. | Shop rejects, support cancels. |
| R7 | A **test environment** with test cards and test webhooks. | CI and staging. |
| R8 | A way to **pay the shops**: split settlement, sub-merchants, or a payout schedule we can reconcile. | Vendor settlement (roadmap §5.6). |
| R9 | **Reconciliation reports** and dispute/chargeback evidence. | Roadmap §5.5 and §14. |
| R10 | A clear answer on whether **collecting money and paying shops ourselves** needs a licence in Kosovo. | Roadmap §5.1: don't hold customer funds without legal advice. |

---

## 2. Candidates

| | A. Paysera Kosova | B. Raiffeisen Bank Kosovo e-commerce | C. Other Kosovo banks (TEB, ProCredit, BKT) | D. Stripe through an EU/UK company | E. PayPal | F. Merchant of record (Paddle and similar) |
|---|---|---|---|---|---|---|
| **R1 Kosovo business** | Yes. Paysera Kosova SH.P.K. holds a Central Bank of Kosovo e-money licence; its Checkout is open to merchants in Kosovo. | Yes. Local acquirer; merchant signs an e-commerce agreement after website review. | Reportedly yes (third-party source only). *Ask.* | **No** for a Kosovo company. Would need a company in a supported country (EU, UK, US). | Unconfirmed for Kosovo. *Ask / check PayPal's country list.* | **Excluded**: Paddle doesn't accept physical goods or delivery. |
| **R2 Foreign cards** | Visa, Mastercard, Apple Pay, Google Pay reported (third-party). *Ask:* foreign-issued cards, currencies. | 3-D Secure Visa/Mastercard. *Ask:* foreign cards, non-EUR currencies. | *Ask.* | Yes, widely. | Yes, if available. | n/a |
| **R3 Hosted checkout** | Yes (Checkout, hosted payment page; plugins for 20+ CMSs). | Yes (gateway, WooCommerce plugin). *Ask:* API for custom sites. | *Ask.* | Yes (Checkout / Elements). | Yes. | n/a |
| **R4 3-D Secure** | *Ask.* | Yes (stated by the bank). | *Ask.* | Yes. | Yes. | n/a |
| **R5 Signed webhooks** | Yes: HMAC-SHA256 of the raw body in a header, a callback id stable across retries (usable for de-duplication), up to 4 attempts. | *Ask:* callback mechanism, signing, retries. | *Ask.* | Yes. | Yes. | n/a |
| **R6 Refunds by API** | Refunds are in their SDK. *Ask:* partial refunds, refund webhooks, time limits. | *Ask.* | *Ask.* | Yes, full and partial. | Yes. | n/a |
| **R7 Test environment** | *Ask.* | *Ask.* | *Ask.* | Yes. | Yes (sandbox). | n/a |
| **R8 Paying shops** | Docs mention split payments ("fund distributor" events). *Ask:* can it pay Kosovo shops their share automatically? Each shop would likely need a Paysera account. | Probably none: one merchant account, so we'd pay shops ourselves by bank transfer. *Ask.* | *Ask.* | Connect pays out only to accounts in the US, UK, EEA, Canada, Switzerland; Kosovo isn't one of them. Global Payouts to Kosovo unconfirmed. So **Kosovo shops would have to be paid outside Stripe.** | *Ask.* | n/a |
| **R9 Reconciliation** | *Ask.* | Merchant portal with transaction reports (stated). *Ask:* exports/API. | *Ask.* | Yes. | Yes. | n/a |
| **R10 Licensing** | If Paysera splits the payment, Paysera (licensed) holds the funds, not us. **To confirm with Paysera and a lawyer.** | We'd receive everything and pay shops ourselves: possibly a regulated payment service. **Lawyer.** | Same as B. | Same as B, plus a foreign company. | Same as B. | n/a |
| **Fees** | Bank-link payments: 1% for Kosovo merchants (published). Card rate not found. *Ask.* | *Ask.* | *Ask.* | Published per country. | Published. | n/a |

Not assessed: Adyen and Checkout.com (built for much larger merchants, and they need an entity in a supported region), and card acquiring through Albanian or North Macedonian providers (CorvusPay and others), which would add a cross-border company for no clear gain.

---

## 3. First reading

These are not decisions; the ADR makes them once the written answers are in.

1. **Stripe isn't a shortcut.** It would need a company abroad, and it still couldn't pay Kosovo shops. That's two problems for one solved (foreign cards).
2. **Paddle and other merchants of record are out**: they don't sell physical goods.
3. **The real shortlist is Paysera Kosova and Raiffeisen Bank Kosovo.** Both are local and licensed. They differ on the hardest question, paying shops:
   - **Paysera** may be able to split each payment between us (fee) and the shop, so we never hold the shop's money. If true, that's the cleanest model for R8 and R10.
   - **Raiffeisen** most likely pays everything to us, and we pay shops ourselves. That's simpler to integrate but puts customer money on our account, which is exactly what the roadmap says needs legal advice first.
4. **Foreign cards (R2) are the deciding question** for both: the customers are abroad. A gateway that is excellent for Kosovo cards but declines a German debit card is no use.
5. **Whatever we choose**, the app design is the same (roadmap §5.2): a provider-neutral interface, webhook inbox, idempotent processing, and a refund state machine. Choosing late doesn't block tasks 20–25.

---

## 4. Questions to send

Send to Paysera Kosova and Raiffeisen Bank Kosovo first; TEB, ProCredit and BKT if either answer is weak. Ask for answers **in writing**.

**About us:** a Kosovo-registered marketplace. Customers living abroad order gifts (flowers, cakes, baskets) that independent Kosovo shops deliver to their families. Each order is paid by card online; the shop is paid the item price, and we keep a service fee. Expected pilot volume: about 20 families and 5 shops, growing after the pilot.

1. Can you onboard a Kosovo-registered company operating a **marketplace** for third-party shops? What documents do you need?
2. Which **card brands and issuing countries** do you accept? Specifically: cards issued in Germany, Switzerland, Austria, the UK, the US and Scandinavia. Do you accept **Apple Pay / Google Pay**?
3. In which **currencies** can a customer pay, and in which currency are we settled? Who bears the conversion cost?
4. Do you provide a **hosted payment page** or tokenized card fields, so card data never reaches our servers?
5. Is **3-D Secure 2** applied, and who handles exemptions?
6. How do you notify us of payment results: **webhooks/callbacks**? Are they **signed** (algorithm), retried (how often, how long), and do they carry a **unique event id**? Can we also **query a payment's status** by API?
7. Can we **refund by API**, fully and partially? Up to how many days after the payment? Are refunds reported by webhook?
8. **Paying the shops:** can you split each payment between the shops and us (sub-merchants, split settlement, delayed payout)? If not, what's the settlement schedule to us, and can we pay shops from our account?
9. **Fees:** per-transaction fees for domestic and foreign cards, refunds, chargebacks, monthly fees, setup fees, **reserves or rolling holdbacks**.
10. **Chargebacks:** who is liable, what evidence do you accept (we have delivery photos and timestamps), and what's the process?
11. Do you have a **test environment** with test cards and test webhooks, and what is the certification process for going live?
12. What **reconciliation** reports or APIs do you provide (per transaction, per payout)?
13. In your understanding, does a marketplace that **collects card payments for shops and pays them** need its own authorisation from the Central Bank of Kosovo, or does your product (e.g. split settlement) avoid that?

**To a lawyer (Kosovo payment services law, Law No. 05/L-150 as amended by Law No. 08/L-328):** question 13, plus whether a customer **balance or credit** (for example, a refund kept as credit for the next order) would count as issuing electronic money. The roadmap already defers wallets; this confirms we must not build balances in by accident.

---

## 5. Next steps

1. Send §4 to Paysera Kosova and Raiffeisen Bank Kosovo; book the lawyer question. *(Business owner.)*
2. Fill in the *Ask* cells from the replies, with the date and who answered.
3. Write `decisions/ADR-0002-payment-provider.md` (task 8): provider, merchant model (who holds the money), how shops are paid, and the fee model.
4. Meanwhile, engineering continues with provider-neutral work: payment attempt and provider event models (task 20), idempotency indexes (task 21) and the webhook inbox (task 22), tested against the existing test provider, which must stay unreachable in production (risk R4).

---

## Sources

Desk research, December 2026. Treat third-party sources as leads to verify, not facts.

- Paysera Kosova: [payment gateway (Kosovo)](https://www.paysera-ks.com/v2/en-XK/payment-gateway-checkout), [Checkout Modern: getting started](https://developers.paysera.com/guides/checkout-modern/getting-started) (merchants in Kosovo), [webhooks](https://developers.paysera.com/guides/checkout-modern/api-integration/webhooks), [webhook events](https://developers.paysera.com/guides/checkout-modern/reference/webhook-events), [fees for payment collection](https://www.paysera.com/v2/en/fees/payment-gateway-fees), [PHP SDK](https://packagist.org/packages/paysera/lib-checkout-integration-sdk).
- Raiffeisen Bank Kosovo: [Raiffeisen E-Commerce](https://www.raiffeisen-kosovo.com/en/business/pranimi-i-pagesave/raiffeisen-e-commerce.html).
- Central Bank of Kosovo: [use of bank cards in Kosovo, Sept 2025](https://bqk-kos.org/repository/docs/SistemiIPagesave/Use%20of%20bank%20cards%20in%20Kosovo.pdf), [regulation on agents of payment service providers](https://bqk-kos.org/wp-content/uploads/2024/12/2_REGULATION-ON-AGENTS-OF-THE-PAYMENT-SERVICE-PROVIDERS.pdf?lang=en), [regulation on access of non-bank PSPs to payment systems](https://bqk-kos.org/wp-content/uploads/2025/12/REGULATION-ON-THE-ACCESS-OF-NON-BANK-PAYMENT-SERVICE-PROVIDERS-TO-PAYMENT-SYSTEMS.pdf).
- Stripe: [Connect cross-border payouts](https://docs.stripe.com/connect/cross-border-payouts), [Global Payouts recipient countries](https://docs.stripe.com/global-payouts/recipient-countries). Kosovo not being a supported business country is reported by secondary sources (e.g. [Only In Kosovo](https://onlyinkosovo.com/p/kosovo-by-major-payment-gateways), [Rule & Law](https://ruleandlaw.com/news-blogs/get-paid-kosovo-company/)); confirm on Stripe's own list.
- Paddle: [acceptable use policy](https://paddle.com/support/aup/) (physical goods not supported).
- PayPal: no authoritative answer for Kosovo found; check [PayPal worldwide](https://www.paypal.com/pT/webapps/mpp/country-worldwide).
- TEB, ProCredit, BKT: only third-party mentions (e.g. [AgentaOS, a vendor of an alternative](https://agentaos.ai/answers/payment-gateway-kosovo)); no bank pages found.
