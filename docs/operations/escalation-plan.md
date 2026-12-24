# Escalation plan

Who acts on a payment, delivery or privacy problem, how fast, and when to pass it on (roadmap DC-06). [Incident response](incident-response.md) covers the system misbehaving; this covers one customer's, shop's or family's problem, and when it becomes an incident.

Last reviewed: 2026-12-22. The times are proposals until the owner confirms them for the pilot (see [Open decisions](#open-decisions)).

Each rule is **Enforced** (the app does it) or **Policy** (people do it, and nothing checks).

## Roles

One person may hold every role in the pilot. Fill in names and phone numbers **outside this repository**, which is public.

| Role | Does | Decides |
| --- | --- | --- |
| **Support** | Works the queues below, talks to customers and shops | Cancelling and refunding one order in full, within the app |
| **Technical lead** | Investigates anything the app got wrong; leads incidents | Rollbacks, turning a feature off, rotating secrets |
| **Owner** | Accountable for money, contracts and privacy | Compensation beyond a refund, ending a shop's contract, telling authorities or the public |

If the next person can't be reached in the time given, go to the one after. If you are all three, take the next role's step yourself and write down why.

## How a problem reaches us

Admin notices appear **inside the app only**: nobody is emailed, texted or called. Until that changes, someone must open these pages at least every morning and evening, every day with deliveries due. (Policy)

| Page | Holds |
| --- | --- |
| Admin → Gift orders, **Needs attention** | Late, stuck and reported deliveries, also split into a queue for each |
| Admin → Support messages | Messages from the help page, with those past their reply target marked |
| Admin → Problems | Orders and payments that disagree, payments with no answer, failed background tasks |
| Admin → Refunds | Refunds that haven't gone through |

Deadline and overdue alerts come from the scheduled job. If it isn't running, the pages above still show late orders and overdue messages, but nobody is notified.

## Reply targets

A first reply by a person, counted in clock hours from when the message was sent. Set in `SUPPORT_REPLY_TARGET_HOURS` (`lib/domain/support.ts`).

| Message about | First reply within |
| --- | --- |
| An order or booking | 12 hours |
| A payment or refund | 24 hours |
| Personal data or privacy | 24 hours |
| Signing in, selling, anything else | 48 hours |

A message past its target is marked on the page, and every admin is alerted once by the scheduled job (Enforced). It's then the technical lead's or owner's job to answer it or give it to someone who will (Policy).

## Payment problems

| Problem | How it shows | First step, by support | Within | Pass on when |
| --- | --- | --- | --- | --- |
| Charged, but the order isn't paid | Problems; a customer writes | Find the charge at the provider by the reference. Don't ask the customer to pay again | 4 hours | The charge is real and the order doesn't move on by the next scheduled run → technical lead |
| Charged twice, or the wrong amount | Problems | Confirm both charges at the provider. Cancelling in the app refunds **one** charge; the extra one is refunded at the provider | 4 hours | Always tell the technical lead: it means a check failed |
| Payment with no answer | Problems, after the job gives it up | Look it up at the provider, then follow the page's instructions | Same day | The provider can't say → technical lead |
| Refund failed | Refunds; an alert | Check the provider hasn't refunded already, then retry | Same day | It fails again, or it's 3 days since the customer was promised it → owner |
| Customer disputes a charge | The provider tells us | Collect the order's history and delivery photos | Same day | Always → owner, who answers the provider before its deadline |

**It becomes SEV1** when two or more customers are affected by the same payment fault, or money moved that the ledger doesn't show. Follow [incident response](incident-response.md).

**Never** edit balances, statuses or ledger entries in the database, and never ask for or write down card details.

## Delivery problems

What support and the shop do in each situation is in the [vendor operating procedure](vendor-operating-procedure.md) §3.1. This table adds the times.

| Problem | How it shows | First step, by support | Within | Pass on when |
| --- | --- | --- | --- | --- |
| Shop hasn't accepted in time | Needs attention; an alert | Call the shop | 2 hours, or at once if delivery is today | No answer after two calls an hour apart → cancel with a refund and tell the customer |
| Not out for delivery by 16:00, or not delivered by 20:00 (Kosovo time) | Needs attention; an alert | Call the shop, then tell the customer what's happening | 1 hour | No answer that day → owner, next morning at the latest |
| Shop reports a problem | An alert; the order is an *exception* | Call the shop, then the customer, and agree what happens next | 2 hours | No agreement in 24 hours → cancel with a refund |
| Customer says a delivered gift didn't arrive, or was wrong | A support message, normally within the 48-hour window | Compare the photos and history, then call the shop | 12 hours | The shop and customer disagree → owner decides within 2 days |
| Several late or disputed orders at one shop | Support notices | Pause new orders: suspend the shop, with the reason | Same day | Always → owner |

**Someone may be hurt or in danger** (threats, a hostile delivery, spoiled food that made someone ill): call the local emergency number first, then the owner at once. Everything else waits.

### Who has an order, and by when

Every paid gift order that isn't finished shows whose turn it is and a deadline, on Admin → Gift orders and on the order (`lib/domain/order-queues.ts`). While it's on track that's the shop, against its current step. Once something is wrong it's support: an admin takes the order (or is given it) by the first time below, and settles it by the second. Both count from when the problem began.

| Queue | Holds | Taken within | Settled within |
| --- | --- | --- | --- |
| Not accepted | The shop missed its acceptance deadline | 2 hours, or at once on the delivery day | 24 hours |
| Late | Not out for delivery, or not delivered, in time | 1 hour | 24 hours |
| Problem reported | The shop or support reported a problem | 2 hours | 24 hours |
| Stuck | Paid but never sent to the shop | 4 hours, or at once on the delivery day | 24 hours |
| Stuck | The shop is suspended | 24 hours, or at once on the delivery day | 24 hours |
| Stuck | Cancelled or rejected, and the refund hasn't gone through | 24 hours | 72 hours |

For an order that isn't accepted, was never sent or has a suspended shop, both times also end at 16:00 (Kosovo time) on the delivery day, while the gift could still go out.

- An overdue time is marked in red (Enforced). **Nobody is alerted about it**: the alerts are still the ones in the table above, sent when the problem begins. (Policy: check the queues)
- Taking an order changes nothing for the shop or the customer, and any admin can still act on it. Whoever has it keeps it if it goes back on track. If their account is disabled, the order counts as nobody's.
- Bookings have no queues yet: they're switched off for the pilot.

**It becomes SEV2** when one fault stops several shops from working, or deadline alerts stop.

## Privacy problems

| Problem | Examples |
| --- | --- |
| **Possible breach** | Someone saw another person's order, address or photos; an account was taken over; a leaked secret or database copy; the audit log chain is broken; an email sent to the wrong person |
| **Request** | "What do you hold about me?", "Delete my account", a recipient who wants their photo removed |

### Possible breach

It's a SEV1 until shown otherwise. You don't need to be sure to start.

1. **At once, whoever notices:** write down the time you became aware, then call the technical lead and the owner. The clock below starts now, not when it's confirmed.
2. **Within 1 hour, technical lead:** stop it. Use the playbooks in [incident response](incident-response.md) for a leaked secret, an account in someone else's hands or a broken audit log. Keep evidence: don't delete logs, entries or accounts. Vercel keeps runtime logs only briefly, so save them now.
3. **Within 24 hours, technical lead:** establish whose data, what kind, how many people and since when. Admin → Audit log shows which customer records an admin opened, and which lists they looked at.
4. **Within 24 hours, owner:** get legal advice on who must be told.
5. **Within 72 hours of becoming aware, owner:** notify the data protection authority if required, even if details are still missing, and tell the people affected if the risk to them is high.
6. **Always:** record it in the incident log, including breaches that didn't need reporting and why. Leave out names and other personal details: the log is public.

**About the 72 hours.** It's the EU's rule (GDPR Article 33), which may apply because customers live in the EU; an authority needn't be told if a risk to people is unlikely. Kosovo has its own law (No. 06/L-082), supervised by the Information and Privacy Agency, which publishes a breach guideline. Its exact deadline and who must be told **have not been checked**. Which laws apply is for a lawyer to confirm before launch; until then, work to 72 hours.

### Request

1. **Support, within 24 hours:** reply that it arrived and give it to the owner. Check it's really them: a signed-in message is linked to its account; for any other, reply only to the email on the account.
2. **Owner:** decide what can be given or deleted. Payment and order records may have to be kept by law, so don't promise deletion.
3. **Finish within one month**, the usual limit under the GDPR, and mark the message done.

There is no export or deletion tool yet (roadmap DC-08), so this is done by hand by the technical lead, with a backup first. Don't send personal data by email unless the owner has agreed how.

## Telling the customer

Say what happened, what we're doing and when they'll hear next, then keep to that time even if there's no news. Don't guess at a cause, blame a shop or promise money that hasn't been approved.

## Closing it

A problem is closed when the order and the money are right, the customer has been told, and it's recorded: a note on Admin → Problems, the reason on the order, or the support message marked done. If the same problem comes up a third time, it's a fault to fix, not a case to close: give it to the technical lead.

## Open decisions

For the owner, before the pilot:

1. Who holds each role, and who covers when they're away.
2. Whether the times above can be kept with the people available, weekends and holidays included.
3. How on-call people are reached, as the app can't call or text them.
4. Compensation beyond a full refund (roadmap DC-05): whether, how much and who approves it.
5. A lawyer's answer on which privacy laws apply, what must be reported and to whom.
