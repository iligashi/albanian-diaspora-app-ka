# Production deployment

How the pilot deployment is set up, what is still missing, and how to repeat it. No secret values belong in this file.

Last checked: 2026-12-12, deployment of `main` at `4156df1`. Scheduler, deploy check and backups described as of DC-012 (2026-12-15).

## Current setup

| Piece | Where | State |
| --- | --- | --- |
| App | Vercel project, Hobby plan, deploys every push to `main`; production domain `disaspora-connect.vercel.app` | Live; `/api/health` reports the database up |
| Database | MongoDB Atlas, free (M0) cluster, MongoDB 8.0, database `diaspora-connect` | Created on first connection; all indexes built, including the booking slot index |
| Database user | One user for the app, role `readWrite@diaspora-connect` only | The cluster also hosts other databases; this user cannot reach them |
| Scheduled job | `GET /api/cron/daily`, called hourly by `.github/workflows/scheduled-jobs.yml` | **Not running yet**: needs `CRON_SECRET` on Vercel, plus the `PRODUCTION_URL` variable and `CRON_SECRET` secret on GitHub. Until then the workflow only warns |
| Deploy check | `.github/workflows/deploy-check.yml`, after every production deploy | Needs the `PRODUCTION_URL` repository variable; until then it only warns |
| Backups | None managed (free tier); `npm run db:backup` by hand | See [backups and recovery](backups-and-recovery.md) |
| Admin account | Created by `npm run seed` | **Not created yet** |

### Environment variables on Vercel (Production)

| Variable | Set | Notes |
| --- | --- | --- |
| `MONGODB_URI` | yes (sensitive) | Must name the database: `...mongodb.net/diaspora-connect?retryWrites=true&w=majority` |
| `SESSION_SECRET` | yes (sensitive) | 48 random bytes, base64url |
| `NEXT_PUBLIC_APP_URL` | yes, but stale | Still the old `v0-new-project-…` address; set it to `https://disaspora-connect.vercel.app`. Only validated today, not read, so nothing breaks meanwhile |
| `APP_ENV` | **no** | Unset means production: checkout refuses card payments until a real provider is integrated, and no setting changes that. Set `demo` only while this deployment is a public demo: it then takes test payments, every page says so, and search engines are asked not to list it. Never on a deployment that takes real orders |
| `ALLOW_TEST_PAYMENTS` | yes, `true` | **No longer read** (review finding DC-005): it used to let production take test payments. Delete it |
| `TEST_WEBHOOK_SECRET` | no | Leave unset in production. Only for exercising the webhook inbox; a real provider will bring its own secret |
| `MFA_KEY` | **no** | Set it (48 random bytes, base64url) before anyone turns on two-step sign-in, so rotating `SESSION_SECRET` doesn't lock them out. Never change it once set |
| `AUDIT_KEY` | **no** | Set it (48 random bytes, base64url) so the audit log's chain doesn't depend on `SESSION_SECRET`. Entries made before it was set stay checkable while `SESSION_SECRET` is unchanged. Never change it once set |
| `CRON_SECRET` | **no** | Needed before scheduling the job; the same value goes in the GitHub secret |
| `CRON_INTERVAL_MINUTES` | no | Default `60`, matching the hourly workflow. Set `1440` if you use a daily scheduler instead |
| `FEATURES` | no | Empty means gift delivery only, which is the launch scope |

Changing a variable only takes effect on the next deployment (Deployments, then Redeploy).

## Still to do

1. **Decide what this deployment is** (review finding DC-005). Production no longer takes test payments, and `ALLOW_TEST_PAYMENTS` no longer overrides that, so after the next deploy checkout refuses card payments here. To keep it as a public demo, set `APP_ENV=demo` and redeploy. To prepare it for real orders, leave `APP_ENV` unset: checkout stays closed until a real provider is integrated. Delete `ALLOW_TEST_PAYMENTS` either way. Preview deployments are production builds too: set `APP_ENV=staging` for the Preview environment to try checkout there.
2. **Create the admin.** Put the production `MONGODB_URI`, `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` (12+ characters) in `.env.local`, run `npm run seed`, then set `MONGODB_URI` back to `memory`. Use an email that has **not** signed up already: `ensureAdmin` leaves an existing account untouched and does not promote it. After the first sign-in the admin area asks them to set up two-step sign-in (authenticator app) and save the recovery codes; nothing in it opens until they do. Create a second admin too, so one can reset the other's two-step sign-in if a phone is lost.
3. **Schedule the job.** Generate `CRON_SECRET` (24+ characters), add it on Vercel and redeploy. On GitHub (Settings → Secrets and variables → Actions) add the same value as the secret `CRON_SECRET`, and the variable `PRODUCTION_URL` = `https://disaspora-connect.vercel.app`. Then run the **Scheduled jobs** workflow by hand once and check the admin home page says "Running on schedule".
4. **Backups.** The free Atlas tier has no backups. Take a logical backup with `npm run db:backup` daily until you move to a paid tier with point-in-time recovery, which is needed before real orders. See [backups and recovery](backups-and-recovery.md).
5. **Network access.** Atlas allows `0.0.0.0/0` because Vercel has no fixed outbound IPs on Hobby. The database password is the only barrier; keep it long and random, and rotate it if it leaks.
6. **Vercel account.** Turn on two-factor authentication for the account that owns the project.
7. **Uptime monitoring.** Point an external monitor at `/api/health` and `/api/health/jobs` every 5 minutes; see [incident response](incident-response.md).

## Checks after a deploy

The **Deploy check** workflow runs these automatically for every production deploy (`npm run smoke`), once `PRODUCTION_URL` is set; it also waits until the domain serves the deployed commit. By hand: `npm run smoke -- https://disaspora-connect.vercel.app`.

- `GET /` and `GET /login` return `200`; `GET /dashboard` signed out redirects (`307`).
- `GET /api/health` returns `200` (database answers) rather than `503`, and its `commit` is the one just deployed.
- `GET /api/cron/daily` without a token returns `401`. A `500` here means the environment is incomplete; the runtime log names the missing variable.
- Signing up creates a document in `diaspora-connect.users`.
- A gift's order form says card payments aren't available yet on production, until a real provider exists. On a demo, every page starts with the "Demo site" banner and the form says "Test mode".

## Audit log

The app only ever adds to `auditevents`, and the daily job checks its hash chain; a broken or shortened chain fails the job's `auditLog` step and alerts admins. Once a month, check it by hand against a count kept outside the database: [checking the audit log](audit-log-verification.md). To stop the app's own database user from editing it directly too, give that user a custom Atlas role instead of `readWrite`: `find` and `insert` on `auditevents`, `readWrite` on every other collection (Atlas → Database Access → Custom Roles). Keep one separate user with full access for backups and incidents. Choosing and applying the role is the owner's call.
