# Production deployment

How the pilot deployment is set up, what is still missing, and how to repeat it. No secret values belong in this file.

Last checked: 2026-12-12, deployment of `main` at `4156df1`.

## Current setup

| Piece | Where | State |
| --- | --- | --- |
| App | Vercel project, Hobby plan, deploys every push to `main`; production domain `disaspora-connect.vercel.app` | Live; `/api/health` reports the database up |
| Database | MongoDB Atlas, free (M0) cluster, MongoDB 8.0, database `diaspora-connect` | Created on first connection; all indexes built, including the booking slot index |
| Database user | One user for the app, role `readWrite@diaspora-connect` only | The cluster also hosts other databases; this user cannot reach them |
| Scheduled job | `GET /api/cron/daily` | **Not scheduled yet**, and `CRON_SECRET` is not set, so the route answers `401` |
| Admin account | Created by `npm run seed` | **Not created yet** |

### Environment variables on Vercel (Production)

| Variable | Set | Notes |
| --- | --- | --- |
| `MONGODB_URI` | yes (sensitive) | Must name the database: `...mongodb.net/diaspora-connect?retryWrites=true&w=majority` |
| `SESSION_SECRET` | yes (sensitive) | 48 random bytes, base64url |
| `NEXT_PUBLIC_APP_URL` | yes, but stale | Still the old `v0-new-project-…` address; set it to `https://disaspora-connect.vercel.app`. Only validated today, not read, so nothing breaks meanwhile |
| `ALLOW_TEST_PAYMENTS` | yes, `true` | Demo only. Remove before taking real money; checkout is then refused until a real provider exists |
| `TEST_WEBHOOK_SECRET` | no | Leave unset in production. Only for exercising the webhook inbox; a real provider will bring its own secret |
| `CRON_SECRET` | **no** | Needed before scheduling the daily job |
| `FEATURES` | no | Empty means gift delivery only, which is the launch scope |

Changing a variable only takes effect on the next deployment (Deployments, then Redeploy).

## Still to do

1. **Create the admin.** Put the production `MONGODB_URI`, `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` (12+ characters) in `.env.local`, run `npm run seed`, then set `MONGODB_URI` back to `memory`. Use an email that has **not** signed up already: `ensureAdmin` leaves an existing account untouched and does not promote it.
2. **Schedule the daily job.** Add `CRON_SECRET` (24+ characters) on Vercel and redeploy. Vercel Cron on the Hobby plan runs at most once a day; for hourly deadline alerts use an external scheduler such as a GitHub Actions `schedule` workflow calling the route with `Authorization: Bearer $CRON_SECRET`.
3. **Backups.** The free Atlas tier has no backups. Move to a paid tier, or schedule `mongodump`, before real orders.
4. **Network access.** Atlas allows `0.0.0.0/0` because Vercel has no fixed outbound IPs on Hobby. The database password is the only barrier; keep it long and random, and rotate it if it leaks.
5. **Vercel account.** Turn on two-factor authentication for the account that owns the project.

## Checks after a deploy

- `GET /` and `GET /login` return `200`; `GET /dashboard` signed out redirects (`307`).
- `GET /api/health` returns `200` (database answers) rather than `503`.
- `GET /api/cron/daily` without a token returns `401`. A `500` here means the environment is incomplete; the runtime log names the missing variable.
- Signing up creates a document in `diaspora-connect.users`.
