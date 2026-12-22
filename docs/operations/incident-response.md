# Incident response

What to do when production misbehaves. Written for a small team where one person is often both on call and the incident lead. No secret values belong in this file.

For one customer's payment, delivery or privacy problem, and for a possible data breach, see the [escalation plan](escalation-plan.md): who acts, how fast, and when it becomes an incident.

Last reviewed: 2026-12-15 (DC-012).

## How you find out

| Signal | Where |
| --- | --- |
| Site or database down | Uptime monitor on `GET /api/health` (`503` = database not answering) |
| Scheduled job late or failing | Uptime monitor on `GET /api/health/jobs` (`503`); the "Scheduled jobs" panel on the admin home page; an admin notice "Scheduled job step failed: …" (once a day per step); a red run of the **Scheduled jobs** workflow on GitHub (GitHub emails its owner) |
| Bad deploy | A red run of the **Deploy check** workflow after a production deploy |
| Business slipping | Admin → Metrics: a fall in payment conversion, delivery on time or a rise in payment failures against the period before; "Waiting on support" counts what needs clearing now |
| Payments, refunds, outbox | Admin notices for dead-lettered provider or outbox events, unknown payments, failed refunds |
| Errors | Vercel → Project → Logs (runtime logs; the free plan keeps them only briefly, so copy what you need). Each line is JSON: filter by `"level":"error"` or a `scope` (`outbox`, `webhooks`, `jobs`…). |
| Someone reports an error | They were shown a reference: search the logs for it. A 10-character one (from a form or button) is the `ref` on every line of that action; a numeric one (from an error page) is the `digest` of the `request` line. Each line also has Vercel's `vercelId`, which finds the request in Vercel's own request log |

Uptime monitoring is not set up yet: point any external monitor (UptimeRobot, Better Stack, Checkly) at both health URLs every 5 minutes, alerting by email and phone.

## Severity

| | Meaning | Examples | Respond |
| --- | --- | --- | --- |
| SEV1 | Customers can't order, or money or data is at risk | Site down; database down; payments taken without orders; data lost; a secret leaked | Now, until resolved |
| SEV2 | A part is broken, with a workaround | Scheduled job failing (deadline alerts and recovery stop); photos won't upload; one shop can't work | Same day |
| SEV3 | Cosmetic or one customer | A wrong label; one stuck order support can fix by hand | Next working day |

## First 15 minutes

1. **Say it's happening.** Note the time, what you saw and the severity in a new incident note (template below).
2. **Was there a deploy in the last hour?** If yes, and the problem started with it, roll back first and investigate after: Vercel → Deployments → the last good production deployment → **Instant Rollback**. Then run the Deploy check workflow by hand (Actions → Deploy check → Run workflow).
3. **Is the database answering?** `GET /api/health`. If not, check the Atlas status page and the cluster's metrics (connections, storage). The free tier has a storage cap; a full cluster refuses writes.
4. **Stop the bleeding** before fixing the cause: roll back, disable a broken feature by removing it from `FEATURES` and redeploying, or disable an abused account (admin → Users).
5. **Tell people** when customers are affected: what's broken and when you'll update next.

## Playbooks

### Site down or `/api/health` returns 503

- `db: down`: check Atlas (cluster paused? the free tier pauses idle clusters; network access list; the database user's password unchanged). Vercel's runtime logs name the connection error.
- `500` on every page with `Invalid environment configuration` in the logs: a variable is missing or invalid on Vercel. Fix it and redeploy.
- Everything else: roll back to the last good deployment.

### Deploy check failed

The workflow log says which check failed. `health ... serving <old commit>`: the domain didn't move to the new build; check Vercel's deployment and domain. `scheduled job locked ... 500`: the environment is incomplete. Anything else: roll back, then reproduce locally with `npm run smoke -- http://localhost:3000`.

### Scheduled job late

The scheduler stopped calling it. Check the **Scheduled jobs** workflow on GitHub: runs missing means the schedule is disabled (GitHub turns scheduled workflows off after 60 days without commits to a public repository; re-enable it on the workflow's page), runs red with `401` means `CRON_SECRET` differs between GitHub and Vercel. Run it by hand (Run workflow) once fixed. Everything the job does is safe to run late or twice.

### Scheduled job step failing

The admin home page shows the failed step and its error; skipped steps depend on it and will run once it succeeds. Find the full error in Vercel's runtime logs: the line with `"scope":"jobs"` and `"step":"<name>"`; every line of that run shares its `ref`. Fix the cause, then run the workflow by hand and check the panel shows "Running on schedule".

### Payment taken, no order (or the reverse)

Don't change balances or statuses by hand in the database. The scheduled job settles payment attempts and outbox events; if it's failing, fix that first. Unknown payments and dead-lettered events have admin notices with the reference to check against the provider.

### Data lost or corrupted

Stop writes that make it worse (roll back the deploy that caused it). Then follow [backups and recovery](backups-and-recovery.md): restore into a new database, check it, switch to it. Keep the damaged database for investigation.

### An account may be in someone else's hands

Admin → Users → **Sign out everywhere** ends every session of that person at once; ask them to change their password (which also signs out every other device). Disable the account instead if it is being misused right now. For your own admin account, change your password and use **Sign out everywhere else** in Settings.

### Someone is locked out by a rate limit

Limits end on their own:

| What | Limit | Scope in `ratelimits` |
| --- | --- | --- |
| Sign-in, one address and email | 8 in 15 minutes | `login` |
| Sign-in, one address, any email | 40 in 15 minutes | `login-ip` |
| Sign-in to one account, from browsers new to it | 50 in an hour | `login-account` |
| Two-step codes, one person | 10 in 15 minutes | `mfa` |
| Wrong two-step codes, one person | 50 in a day | `mfa-day` |
| Current password in Settings (changing it, setting up two-step) | 5 in 15 minutes | `password-change` |
| Sign-ups, one address | 5 in an hour | `register` |
| Support messages, one address and one account | 5 in an hour each | `support-ip`, `support-user` |
| New orders, one account (gifts, bills and bookings together) | 20 in an hour | `order` |

An IPv6 address counts as its whole /64 network. Someone told "Many two-step codes were tried" who didn't try them has a leaked password: have them change it, which also clears the day's wrong codes (so does **Reset two-step**). A customer who really needs more than 20 orders an hour can wait, or an engineer can clear the `order` scope.

Windows are stored by a keyed hash, so a single one can't be looked up by email; if many people are locked out at once (e.g. behind one office network), clear the scope in the database: `db.ratelimits.deleteMany({ _id: /^login-ip:/ })`. Many lockouts from many addresses at once usually means an attack: leave them.

### Lost phone (two-step sign-in)

The person signs in with one of their recovery codes, then in Settings turns two-step sign-in off and on again with the new phone (admins: make new recovery codes too). With no recovery codes left, another admin checks it's really them (a call, not email) and uses **Reset two-step** in admin → Users; they then sign in with their password and set it up again. With a single admin and no codes, it can only be cleared in the database: `db.users.updateOne({ email: "<admin email>" }, { $unset: { mfa: "" } })`.

### The audit log chain is broken

The daily job's `auditLog` step names the first bad entry ("changed after it was written", "missing", "doesn't follow on", "the newest entries are gone"). Treat it as a possible intrusion with database access. Don't edit the collection, take a backup now (`npm run db:backup`), and follow [checking the audit log](audit-log-verification.md#if-its-broken): it covers the harmless causes, closing the way in and finding what was changed. The app keeps working: new entries are added on top, and the step keeps failing.

### A secret leaked

Rotate it immediately, then look for misuse in the logs.

| Secret | Rotate in | Effect |
| --- | --- | --- |
| `SESSION_SECRET` | Vercel, then redeploy | Everyone is signed out. While `MFA_KEY` isn't set, it also locks out everyone with two-step sign-in: set `MFA_KEY` before anyone sets it up |
| `AUDIT_KEY` | Not rotatable today | Changing it makes every entry made under it fail the chain check. While it isn't set, rotating `SESSION_SECRET` does the same |
| `MFA_KEY` | Not rotatable today | Changing it locks out everyone who set up two-step sign-in under it until an admin resets theirs (or a database update clears `mfa`) |
| `CRON_SECRET` | Vercel (redeploy) and the GitHub `CRON_SECRET` secret | None, once both match |
| Database password | Atlas → Database Access, then `MONGODB_URI` on Vercel (redeploy) | Brief downtime between the two |
| `TEST_WEBHOOK_SECRET` | Vercel, then redeploy | Test webhooks signed with the old one are refused |

A secret committed to git stays in its history: rotate it even after removing the commit. The CI secret scan (gitleaks) flags new ones.

## After the incident

Within a week, for every SEV1 and SEV2, write a short note in the incident log below and fix the cause, not only the symptom. Blame-free: what happened, not who.

```
## <date> <one-line title> (SEV<n>)
Detected: <time, how>        Resolved: <time>        Customers affected: <who, how many>
What happened:
What we did:
Why it happened:
What we'll change (with owner and date):
```

## Incident log

None yet.
