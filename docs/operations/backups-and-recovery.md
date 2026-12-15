# Backups and recovery

How the database is backed up, how to restore it, and how often to prove a restore works. No secret values belong in this file.

Last reviewed: 2026-12-15 (DC-012).

## What exists today

| | State |
| --- | --- |
| Cluster | MongoDB Atlas, free tier (M0), database `diaspora-connect` |
| Managed backups | **None.** The free tier has no snapshots and no point-in-time recovery |
| Logical backups | `npm run db:backup` (this repository). Nobody runs it on a schedule yet |
| Restore tested | Only in CI (`lib/ops/backup.itest.ts`): a backup restores to an identical database, photo files and indexes included |
| Media | Delivery photos and voice notes are in the same database (GridFS bucket `media`), so a database backup includes them |

## Targets

| | Pilot (logical backups) | Before taking real orders |
| --- | --- | --- |
| Recovery point (data you can lose) | Up to 24 hours: a daily backup | Minutes: point-in-time recovery |
| Recovery time (until the site works again) | 4 hours | 1 hour |

**Before real orders, move to a paid Atlas tier with continuous cloud backup (point-in-time recovery), M10 or above.** Check the current Atlas tiers and prices when you do; turn on continuous backup for the cluster and set the restore window to at least 7 days. Then the logical backups below become a second, independent copy rather than the only one.

## Logical backups

`npm run db:backup` writes every collection of the database in `MONGODB_URI` (from `.env.local`) to `backups/<database>-<time>/`: one gzipped Extended JSON file per collection, its indexes, and a `manifest.json` with a SHA-256 per file. `backups/` is ignored by git.

Rules:

- **It holds personal data** (names, addresses, phone numbers, photos). Keep it encrypted at rest, for example in a 7-Zip archive with AES-256 and a long password kept in your password manager, or on an encrypted drive. Never commit it, never upload it as a GitHub Actions artifact, never leave it unencrypted in a synced folder.
- **Keep:** 7 daily and 4 weekly backups; delete older ones.
- **Take it when traffic is low.** Collections are read one after another, so an order placed during the backup can be in one file and missing from another. Point-in-time recovery has no such gap.
- Use a database user that can only read (`read@diaspora-connect`) for backups, not the app's user.

## Restoring

Restore into a **new, empty database** first, check it, then switch the app to it. The broken database stays untouched for investigation.

1. Check the backup: `npm run db:restore -- backups/<dir> --to "<uri of the new database>"`. Without `--apply` it only verifies every file against the manifest and says where it would write. The target is never taken from `MONGODB_URI`, so a restore can't land on production by accident.
2. Restore: the same command with `--apply`. It refuses a database that already has data in any collection it would restore. `--replace` drops those collections first; use it only when you mean to overwrite.
3. Check it: start the app locally against the restored database and run `npm run smoke -- http://localhost:3000`; compare counts of users, orders and payments with what you expect.
4. Switch: give the app's database user `readWrite` on the new database in Atlas, change the database name in `MONGODB_URI` on Vercel, redeploy, and run the deploy check.
5. Write down what was lost (orders placed after the backup) and tell the customers affected; see [incident response](incident-response.md).

With point-in-time recovery on a paid tier, restore in Atlas to a new cluster at the minute before the incident, then follow steps 3 to 5.

## Restore drill

Prove a restore works at least monthly and after any change to the data model: restore the latest backup into a scratch database (a local MongoDB is fine), run the app against it, sign in as a test customer and open an order with a delivery photo. Record it here.

| Date | Backup used | Restored into | Took | Result |
| --- | --- | --- | --- | --- |
| | | | | |
