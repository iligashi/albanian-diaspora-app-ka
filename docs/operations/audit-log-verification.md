# Checking the admin audit log

How to confirm nobody has tampered with the audit log, and what to do if someone has. For whoever holds the production secrets (the technical lead in the [escalation plan](escalation-plan.md)).

## What the checks can and can't show

Each entry is numbered and carries a keyed hash of itself and of the entry before it (`lib/services/audit.ts`). The key is `AUDIT_KEY`, or one derived from `SESSION_SECRET` until that's set.

| Someone with database access, but not the key… | Shown by |
| --- | --- |
| edits an entry, removes one from the middle, reorders, renumbers or copies one in | The chain alone |
| deletes the newest entries, or puts back an older copy of the log | Comparing with a count and head noted earlier. The daily job compares with its checkpoint (below) |
| deletes the newest entries **and** edits or deletes the checkpoint (`auditcheckpoints`) | Only a count and head kept **outside** the database |
| deletes entries added since the last count was noted | Nothing. Noting it often keeps this gap short |

Someone with the key as well can rewrite the whole log so that it checks out. Only a head noted outside the database shows that, so keep the key and the database password in different places.

The log shows what admins did through the app. Changes made straight to other collections never reach it.

## Routine

**Every run of the scheduled job** checks the whole chain, and compares it with a checkpoint. A problem fails the `auditLog` step, alerts every admin and shows on Admin → Audit log. This needs the scheduler set up ([production deployment](production-deployment.md), step 3): without it nothing is checked and no count is kept.

The checkpoint is one document in `auditcheckpoints`: the highest count the job has found intact, and the head at that point. It only moves forward, and only after an intact check, so neither a failed check nor an overlapping run that saw fewer entries moves it back. If another run moves it during a check, that check starts again from the new one. It doesn't expire, unlike the job's own records (`jobruns`, 90 days), so a long outage doesn't lose it. If it's missing, the job starts again from the highest count in the job records it still has. With none left, it takes the log as it finds it, so the copy kept outside still matters.

**Once a month, and before and after giving or removing someone's database access:**

1. On GitHub, open Actions → **Scheduled jobs** → the latest run, and find `"auditLog":{"entries":…,"head":"…"}` in its output. If the output is a warning about `PRODUCTION_URL`, the job isn't running: fix that first.
2. Write the date, count and head in a private record kept away from the database and GitHub, such as the password manager. GitHub deletes run logs after a while (90 days unless changed), so this is the long-term copy.
3. Check by hand (below) against the count and head from **last month's** record.

The head isn't secret: it's the start of a keyed hash and says nothing about the entries.

## Checking by hand

The command only reads. It needs the `AUDIT_KEY` and `SESSION_SECRET` that production uses. Vercel doesn't show sensitive values again after they're saved, so keep both in the password manager.

1. In a checkout of `main`, put `MONGODB_URI`, `SESSION_SECRET` and `AUDIT_KEY` (if production has one) in `.env.local`. Prefer a database user that can only read.
2. Run it with the noted numbers:

   ```
   npm run audit:verify -- --entries 1234 --head AbCdEfGhIjKlMnOp
   ```

3. Set `.env.local` back (`MONGODB_URI=memory`) and remove the production secrets.

| Output | Meaning |
| --- | --- |
| `INTACT, and it still holds the … entries noted earlier` | Nothing up to that count was changed or removed |
| `INTACT. Without --entries and --head…` | The chain is sound, but deleted newest entries wouldn't show. Run it again with the numbers |
| `BROKEN`, with entry numbers | See below. The exit code is 1 |
| `BROKEN`, and every entry of the log "was changed" | Most likely the wrong key. Check `SESSION_SECRET` and `AUDIT_KEY` before anything else |
| `Changes with no outcome recorded` | An admin's change started but its result was never written, usually because the server stopped. Not tampering: open the record and see whether the change happened |

## If it's broken

Treat it as a possible break-in with database access until shown otherwise. It is **SEV-1**, and a possible breach in the [escalation plan](escalation-plan.md): its clock starts now.

1. **Don't repair it.** Don't edit or delete anything in `auditevents`, `auditcheckpoints` or `jobruns`: they're the evidence. The app keeps working, and new entries go on top.
2. **Keep what's there now.** Take a backup (`npm run db:backup`) and save the Vercel runtime logs, the Atlas access history and the output of `audit:verify`.
3. **Rule out the harmless causes.**

   | Cause | How it looks |
   | --- | --- |
   | `SESSION_SECRET` or `AUDIT_KEY` was changed | Every entry made under that key fails, from the first one on |
   | The database was restored from a backup | The newest entries are gone, from about the time of the backup. Restoring the whole database brings back the checkpoint of that time too, so only the numbers kept outside show it |
   | An entry from before 22 December 2026 with a reason of 300 characters ending in half an emoji | One entry "was changed", and its reason ends in `�`. The app cut the text mid-character; fixed since |

   Write down which one it was and how you know. "Probably" isn't enough to close it.
4. **Close the way in.** Change the database password, then check who has Atlas access and remove what isn't needed. If a key may have leaked too, rotate `SESSION_SECRET` ([incident response](incident-response.md), "A secret leaked", says what else that affects).
5. **Find what was changed.** Restore the last backup from before the first bad entry into a **new, empty** database, never production:

   ```
   npm run db:restore -- <backup dir> --to <scratch uri> --apply
   ```

   Run `audit:verify` on it to confirm that copy is intact. Then compare its `auditevents` with production's from the first bad number on. Missing or different entries say which admin, record and time someone wanted to hide.
6. **Check those records.** Look at the orders, refunds and accounts those entries name, and at the payment ledger. Whoever could edit the log could edit these too.
7. **Write it up** in the incident log: what was changed, from when, whose data, how they got in, and what was closed. Decide on telling customers and the regulator with the escalation plan.

Afterwards the check keeps failing, on purpose: the damage is part of the record. Until there's a way to accept a known break, each day's alert has to be compared with the write-up. The hand check lists up to 20 problems, so a new one shows.

## What entries hold

| Kept | Why |
| --- | --- |
| The admin's name, email, session id and IP address | Who did it and from where. The session id can't be used to sign in: that needs the signed cookie |
| What they did, the record's id, when, and how it ended | What happened to what |
| The reason they typed, up to 300 characters | Why. **Don't put customers' contact or card details in a reason:** it can't be removed |
| Small facts: the new status, a count, an error meant for the admin | Enough to follow it up. Unexpected errors are stored as just that, so connection strings and the like stay out |

Opening a page that shows customers' or shops' personal data is recorded: gift orders (list and detail), bookings, bills, refunds, vendors, users and support messages. The Problems page isn't, as it shows references and amounts, not people.

Searches are recorded without the text, since that's often a name or an email. For users, the log keeps the ids of the first 20 people found. Entries made before 22 December 2026 still hold the text: removing it would break the chain.

Entries are kept for good. How long that's allowed for admins' names and IP addresses is a question for the lawyer.

## Rehearsal

Rehearse once a year, and after any change to `lib/services/audit.ts`, on a local database, never production.

**22 December 2026, local database:** five entries were made through the admin pages, the scheduled job was run, its count and head were noted, and a backup was taken. Then, straight in the database, the two newest entries were deleted and another one was edited.

| Step | Result |
| --- | --- |
| Hand check before tampering (on the restored backup, with the noted numbers) | Intact, exit code 0 |
| Scheduled job after the deletion | `auditLog` failed, admins were notified, Admin → Audit log showed the problem in red |
| Hand check without the noted numbers | Found the edit, **not** the deletion |
| Hand check with the noted numbers | Found both, exit code 1 |
| Hand check with the wrong `SESSION_SECRET` | Every entry "was changed" |

Not rehearsed: production itself, the Atlas steps, and saving the Vercel logs.
