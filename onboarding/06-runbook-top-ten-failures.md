> **TEMPLATE NOTE, delete before sending:** fill in `[INSTALLER CONTACT]`
> everywhere it appears, and replace `[WORKER_NAME]` with this install's worker
> name from the manifest. A runbook that says "call me" with no name or number
> is a dead end at 2am.
>
> An unfilled copy of this file also ships inside the installed package, so
> somebody will eventually read it with the placeholders still in it. If you are
> that reader: `[INSTALLER CONTACT]` is whoever set your brain up, and
> `[WORKER_NAME]` is the `worker_name` in your manifest. Every command below
> works as written either way.

# Runbook: the ten things most likely to go wrong

Written so you can fix it yourself. Every entry has what you see, why it happens, and the exact command.

---

## Before anything else

`WINDOWS_BRAIN_FOLDER_ACCESS` means Windows could not verify automatic repair
of the local Brain folder permissions. Update, daily refresh and help stop before
continuing their writes. Ask your installer contact to restore an inheritable
full-control grant for the current Windows user’s SID on the local `.brain` folder,
then retry the same command. This repair changes folder access only; it leaves
existing file contents in place and uses no recursive ACL reset.

The installer reads the brain admin key from its durable local storage. Keep
`.brain-admin-key` in that storage rather than copying it into your shell. On Windows that file is a DPAPI
CurrentUser ciphertext envelope, not the key itself. A Cloudflare token is
needed only for explicitly selected recovery or automation on account-changing
commands such as verify, provision, deploy, and secrets. Normal setup and update
use browser sign-in. Windows has no saved Cloudflare-token recovery or supported
hidden token entry in this release. Low-level automation uses an approved secret manager,
so the token or key stays out of shell commands and history.

On Windows, `CLOUDFLARE_KEYRING_UNAVAILABLE` means the encrypted-storage step stopped before
the browser opened. `binding_missing` means Wrangler's Windows native binding is
absent or cannot load; `npx_unavailable` means the Node.js launcher is unavailable;
`timeout` means the step ran out of time. For `other`, an owner-console run points
to the console output for technician review. A run without a console asks the
owner to retry in visible PowerShell. Captured Wrangler output is wiped, never copied into
the support journal. Run `brain support --explain CLOUDFLARE_KEYRING_UNAVAILABLE`
for the same guidance.

On Windows, retry the same Brain command in a visible PowerShell window as the
same user. Brain uses the per-user keyring binding directory even when the
Windows profile path contains spaces. For `npx_unavailable`, repair the supported
Node.js installation first. The binding download needs npm registry access;
Windows Smart App Control may block its native binary. Each Windows user repeats
this once. If the command remains blocked, stop for technician review. A browser
permission refusal later in sign-in is a separate issue and is not fixed by
reinstalling the binding.

When the installer prints an issue code, start with its short recovery guide:

```
brain support --explain <issue-code>
```

It gives the same five answers for every problem: what happened, what stayed
protected, whether retrying is safe, what to try next, and when a technician
can help. The longer entries below add the provider-specific detail.

An `UPDATE_SELFCHECK_*_CHANGED` code means the update detected a regression in
bank access, secret names, source runs, the daily job, or Claude Code. Keep the
private comparison receipt in the upgrade-bookmarks folder for your installer.
`UPDATE_SELFCHECK_NOT_CHECKED` names a read the update could not verify. A retry
can stay incomplete until it can reverify the original baseline.
`UPDATE_SELFCHECK_RECEIPT_FAILED` means the private checkpoint or comparison
receipt could not be verified. An earlier D1 restore receipt is retained.

For `PROVENANCE_TARGET_REPAIR_INCOMPLETE`, the one-file repair could not verify
its complete result. Nothing was lost. Accepted progress is saved and the
original file is unchanged. Run a new read-only preview before retrying. If
documents were preserved because their family membership could not be verified,
review them with support. The message reports counts without private paths or
document identities. Get the next step with:

```
brain support --explain PROVENANCE_TARGET_REPAIR_INCOMPLETE
```

**The one command that answers "is it broken":**

```
node brain.mjs test <manifest>
```

It runs five layers in order and tells you which one broke. If an early layer fails it stops and says `stopped after tier 1: later tiers would be noise`, because everything downstream would just be echoes of the same problem. Fix the tier it names, then run it again.

A quicker check, when you only want to know if it is up:

```
node brain.mjs health <manifest>
```

And the one that answers "what is actually in there, and is each part current":

```
node brain.mjs sources <manifest> --json
```

That returns source-inventory `contract_version: 3`, `kind: source_inventory`
after the CLI has collected every page into one stable snapshot. Require
`complete: true`, `truncated: false`, `cursor: null`, and `returned` equal to
`total`. Each source row separates
`storage.physical_documents`, `storage.logical_documents`,
`storage.readable_documents`, receipt history, provenance, recovery needs, and
freshness. A false `receipt.logical_matches_reported` value is the exact signal
to compare `receipt.reported_logical_documents` with
`storage.logical_documents`; those are the registry receipt and current D1
logical count. These are still source-level clues, not proof that any exact file arrived
or is searchable.
**A drift of thousands is the cheapest signal available that a load died
halfway.**

And the one that checks the parts of the install that are not questions and answers at all:

```
node brain.mjs doctor <manifest>
```

Given a manifest it goes past this machine and reads your brain's own state: whether it is paused partway through an upgrade, and whether every applied database change still matches the file it came from. That second check is the only thing that catches entry 9 before an update walks into it.

---

## Please pause and call [INSTALLER CONTACT]: two urgent results

These two benefit from a technician's immediate attention before the install
continues.

### `THE BRAIN IS ANSWERING WITHOUT A KEY`

Appears in tier 1, on the check named "unauthenticated request is refused".

It means anyone who knows your brain's address can read your business records without a password. This is the single worst outcome this system can produce. Call [INSTALLER CONTACT] the moment you see it, at any hour.

### Tier 4 reports `THE GATE IS NOT ACTIVE`

The credential protection is not running, and the test probe that should have been refused was stored instead. The failure message prints the exact two lines of SQL needed to remove what it wrote. Run those, then call [INSTALLER CONTACT] so the protection can be restored before the next ingest.

---

## The ten

### 1. Everything returns 401, right after setting up or changing a key

**You see:** every request refused. `{"error":"unauthorized"}`. During a health check: `401 on attempt 1/15, waiting for secret propagation`.

**Why:** keys take a few seconds to reach every location that serves your brain. Measured on a real install: ready between 5 and 10 seconds. Running the key change and the check back to back is a race, and losing the race looks exactly like a wrong password.

**Fix:** wait ten seconds and run it again.

```
node brain.mjs health <manifest>
```

It already retries fifteen times on your behalf, so if the first run reported the wait and then succeeded, nothing is wrong.

**If it is still 401 after the retries:** the message says `documents endpoint is still unauthorized after 15 attempts.` The durable local key does not match the deployed secret. Reapply the reviewed durable value through the supported setup path:

```
brain setup <manifest>
brain health <manifest>
```

`brain setup` reuses this Brain's named owner-approved Cloudflare browser
profile, reuses the manifest's verified durable admin key, and applies that
durable value to the Worker. Keeping the key change inside `brain setup`
preserves the local and Worker verification as one step. If the released CLI
explicitly offers its recovery-only hidden token path, explain why and use it
only after the owner chooses that path.

If the remote update fails, the durable value stays as the desired state.
Rerun `brain setup <manifest>` and it will apply that same durable value again.
If the intended replacement is not already in durable storage, stop and use the
installer/operator's approved no-history credential launcher with `brain
secrets`; that command does not provide a safe prompt for a new admin-key value.
If local persistence fails, the Worker was not changed. The Windows
`.brain-admin-key` envelope stays in its original protected location rather
than being reused as a credential value.

**Who:** you.

---

### 1b. Every command is refused, but the same address opens fine in a browser

**You see:** commands against the brain fail with something that is not the brain's own answer. Instead of JSON you get an HTML page, or a body containing `error code: 1010`. It tends to start all at once, across every command, and it survives rotating the key. Then you paste the same address into a browser and it answers normally. That contradiction is the whole signature, and it is why this reads as a broken install rather than a blocked client.

**Why:** something in front of your brain is refusing programs. Cloudflare's bot protection decides per request, and it can turn away a client that does not look like a browser before your brain ever sees it. The refusal happens above your brain, so your key is never read and is never at fault. The installer's own commands identify themselves as `node`, which is exactly the kind of client such a rule is written to stop.

**Tell it apart in ten seconds.** The `/health` endpoint needs no key, so this probe carries no credential at all. Run both lines:

```
curl -sS -i https://<your brain's address>/health
curl -sS -i -A "Mozilla/5.0" https://<your brain's address>/health
```

If the first returns an HTML page or `error code: 1010` and the second returns JSON, you have your answer: your client was blocked, your brain is up. If both return the same thing, this is not your failure and entry 1 or entry 2 is the one to read.

**Fix:** stop the rule from applying to your brain's hostname. In the Cloudflare dashboard, open the zone that holds that hostname, then Security, and look at both the bot settings and any WAF custom rule that matches on user agent. Your brain is an API that your own tools call. It is not a public website that needs bot filtering, and filtering it blocks only you.

**This applies only when your brain is on your own domain.** An address ending in `.workers.dev` does not sit inside a zone you configure, so no zone rule of yours is refusing it, and the cause is somewhere else.

**One useful asymmetry:** the MCP server that connects your AI tools sends a browser User-Agent on every call already, and says so by name if it is refused anyway. So if your AI tools still answer while your terminal commands are refused, that gap points here. It is a signal and not a proof, because a rule matching on anything other than the user agent refuses both.

**Who:** you, in the dashboard.

---

### 2. The brain's address returns nothing, right after an update

**You see:** a 404, or `404 on attempt 1/6, waiting for the route to propagate`.

**Why:** a freshly deployed brain is not routable for a few seconds. The address exists before it answers.

**Fix:** nothing. `health` retries six times with a five second wait between each. Let it finish.

**If it still fails after a full minute:** the deployment did not land at all. Check your Cloudflare dashboard, Workers and Pages, and confirm `[WORKER_NAME]` is in the list. If it is missing, redeploy:

```
node brain.mjs deploy <manifest>
node brain.mjs health <manifest>
```

**Note:** this cuts both ways. A **deleted** brain can also keep answering for a few seconds. Confirm a deletion against the list of workers in your account; the URL alone can be briefly stale.

**Who:** you.

---

### 3. "Refusing to provision into a different account"

**You see:**

```
the manifest declares account 1a2b3c..., but this token can only see:
        4d5e6f...  Some Other Account
Refusing to provision into a different account than the manifest names.
```

Or, when the token can see several:

```
this token can see more than one account and the manifest does not say which:
```

**Why:** the token in your shell belongs to a different Cloudflare account than the one your brain lives in. This is the one mistake with no clean undo, so the tool stops rather than guessing.

**Fix:** issue a token from the correct account, or, if the account ID in the manifest is genuinely wrong, correct that instead.

Run `brain setup <manifest>` or `brain update <manifest>` in an interactive
terminal and enter the replacement token at the hidden prompt. If you need the
low-level `verify` command by itself, use an approved secret-manager-backed
launcher so the token stays out of shell commands and history.

Keep the account line in the manifest. Deleting it would remove the guard that
caught the mismatch rather than resolve which account is intended.

**Who:** you.

### 3b. `Issue: CLOUDFLARE_WORKERS_SUBDOMAIN_UNREGISTERED`

**You see:** Cloudflare reports that the account has no registered workers.dev
address. A routine check leaves this account setting unchanged.

**Why:** this Brain needs an address on workers.dev, and Cloudflare returned
404 with code 10007. Setup can reserve a neutral address automatically. A routine
check cannot change the account's address.

**Fix:** ask your installer to resume address setup for this Brain in the same
Cloudflare account. When a Cloudflare page opens, check the account and click
Allow. The installer reads the address again and reserves one only if it is
still missing. A Brain with a saved custom domain skips this lookup.

**Who:** your installer, with you approving Cloudflare if asked.

### 3b.1. `Issue: CLOUDFLARE_WORKERS_SUBDOMAIN_REGISTER_FAILED`

**You see:** the web address could not be reserved or confirmed, Cloudflare's
masked message, and the help link:
https://financialbrain.ai/help/CLOUDFLARE_WORKERS_SUBDOMAIN_REGISTER_FAILED

**Why:** Cloudflare refused the reservation, all five neutral names conflicted,
or the exact address did not read back after the reservation. A reservation
may already have reached Cloudflare even when its confirmation failed.

**Fix:** open Cloudflare, select the account for this Brain and check Workers &
Pages for its workers.dev address. Ask your installer to resume the same setup.
The installer reads the saved setting first and leaves an existing address
unchanged. Only an exact readback produces “Web address reserved”.

**Who:** your installer if the address is visible but cannot be confirmed, or
Cloudflare refuses the reservation again.

### 3c. `Issue: BRAIN_DOMAIN_MISSING`

**You see:** a source inventory or provenance command stops before reading the
admin key or contacting the Brain because the manifest has no saved
`brain.domain`.

**Why:** the command has no verified HTTPS address for this Brain. Guessing a
hostname could send its admin key to the wrong place, so it refuses first.

**Fix:** restore the exact deployed HTTPS hostname to `brain.domain` from a
known-good manifest backup. If no trusted backup has it, run `brain health
<manifest>` in an interactive terminal with this Brain's Cloudflare access,
verify the workers.dev hostname it finds, and save that exact hostname. Then
rerun the refused command. Do not guess the address.

**Who:** you.

---

### Source inventory is unavailable

`source_inventory_unavailable` means the Brain could not finish its read-only
source report. Large inventories are read in bounded pages. Temporary busy
responses retry the same page without replaying source writes. Daily imports
still attempt eligible sources, but an unreadable receipt stays unknown rather
than claiming the source is fresh.

Wait for other work to settle, then rerun `brain sources <manifest> --json`.
If the same code returns, retain the code for installer review. A complete
inventory can still show a source as broken or its stored records as unreadable;
those are separate gaps that need source-specific review.
### 3d. Windows lock-folder codes

`BRAIN_LOCK_FOLDER_PER_USER` is a warning: Windows could not use
`%ProgramData%\FinancialBrain\locks`, so the command continues with a private
Windows account lock. Another Windows account
on this PC cannot see the lock or its recovery fence. Keep running Brain commands
from this Windows account and avoid simultaneous Brain work in another account.
Do not run an older Brain tool at the same time: private-only locking cannot
exclude a released CLI that can still use the shared folder.
See https://financialbrain.ai/help/BRAIN_LOCK_FOLDER_PER_USER.

`BRAIN_LOCK_FOLDER_UNUSABLE` stops the command before it acquires a writer lock.
Ask the installer to check access to both folders, or the explicit
`BRAIN_LIFECYCLE_LOCK_ROOT` override, as the current Windows user. Keep existing
locks and recovery records. Retry the same command after access is fixed.
See https://financialbrain.ai/help/BRAIN_LOCK_FOLDER_UNUSABLE.
An unsafe explicit selected folder or account folder stops without selecting
another folder. An unsafe default shared boundary instead permits private-only
acquisition with the warning above; existing entries are preserved.

---

### 4. `R2 is not ready`

**You see:** during verification:

```
warn  R2 is not ready (it may be disabled or outside this token's scope). If this install uses R2,
        the owner can enable it in the dashboard; Cloudflare asks for a payment method even on the free tier.
```

**Why:** Cloudflare's file storage needs separate activation and a card on file, even on the free tier. It is the most common mid-install surprise.

**Fix:** Cloudflare dashboard, R2, then enable it and add a payment method. Then:

```
node brain.mjs verify <manifest>
```

**This is a warning, not a stop.** Your brain runs without R2, so the rest of the install can continue.

**Who:** you, in the dashboard.

---

### 5. Every question 401s right after a deploy

**You see:** searches that worked yesterday now return `unauthorized`. The
health check passes. The brain is up, but it cannot authenticate.

**Why:** the stored secrets were wiped by a deployment. Cloudflare erases every
secret on deploy **unless the deployment explicitly says to keep them.**
`node brain.mjs deploy` always says so. A deploy done by hand with another tool
usually does not, and it fails silently: the worker deploys perfectly and then
breaks on first use.

**Fix:** reapply the verified durable key through the supported setup path.

```
brain setup <manifest>
brain health <manifest>
```

Setup reuses this Brain's named Cloudflare browser sign-in and the durable admin
key. The owner completes Cloudflare sign-in, 2FA, account selection, and consent
if the saved session needs renewal. If that durable key is missing or is not the
intended value, stop and use the installer/operator's approved no-history
credential launcher with `brain secrets`, keeping the admin key out of shell
commands and history. An API token is only for an explicitly selected automation
or recovery lane.

**Prevention:** deploy with `node brain.mjs deploy`. That is what it is for.

**Who:** you.

---

### 5b. Search finds a document by its exact words but not by meaning

**You see:** searching a phrase lifted verbatim out of a document finds it.
Asking the same thing in your own words finds nothing, or finds the wrong
document. Nothing errors. Health passes. Both systems report up.

**This is the most likely failure this design has, and the least visible.**

**Why:** the text and its meaning live in two places. Ingest writes the text to
D1 immediately and puts the vector in a queue; a cron empties that queue every
five minutes. Until it does, the chunk is findable by keyword and invisible to
meaning-based search. Nothing reports this on its own, because neither system
is broken. The usual cause is that the cron is not running at all, which happens
when the worker was deployed by hand without its schedule.

**Check it:**

```
node brain.mjs health <manifest>
```

It reads the backlog and tells you how long the oldest item has been waiting.
**Anything older than about 30 minutes means the cron is not running.**

**Fix, in order:**

1. Empty the queue by hand right now, which is safe to run at any time:
   `node brain.mjs drain <manifest>`
2. Then fix the cause, or it silently refills: redeploy with
   `node brain.mjs deploy`, which restores the schedule. Confirm it in the
   Cloudflare dashboard under the worker, Settings, Triggers, where a Cron
   Trigger should be listed.

**Prevention:** run `brain health` after every deploy, not just after the first
one. This is the failure that looks fine from every angle except the answers.

**Who:** you.

---

### 5c. An update stopped during `accelerated legacy vector bootstrap`

**You see:** update reports a network interruption, a six-hour safety limit, or
an aggregate bootstrap failure. The Worker says corpus writes are paused.

**Why:** a pre-0.1.15 corpus needs an exact generation receipt for every
legacy vector. The updater stores each accepted and confirmed 1,000-row batch
in D1. It keeps the write barrier active when the run stops because activating
the Worker would make an incomplete semantic projection look finished.

**Fix:** run the same supported update again:

```
brain update <manifest>
```

It waits out the writer boundary again, then resumes the saved D1 batch and
epoch. Continue through `brain update` so the deploy, D1 state, and projection
cursor stay coordinated. Existing retrieval remains available while source and
corpus writes are paused.

**Do not clear the pause to give the brain back sooner.** It is the most
tempting move on a long run and it is the one that stops recovery. The rebuild
endpoint refuses outright unless the brain is paused, so unpausing does not
speed anything up; it removes the only way to finish, and nothing moves again
until the brain is paused back. It also gives the owner nothing they do not
already have, because the pause blocks adding documents, not asking questions:
search and answers keep working the whole time. The one thing that is genuinely
unavailable is loading new material, and that is the thing a half-built index
must not accept.

After update succeeds, require both checks:

```
brain health <manifest>
brain test <manifest>
```

Both checks should report zero pending and submitted vector work with exact expected and
actual counts.

**Who:** you. Call [INSTALLER CONTACT] if the same aggregate failure repeats.

---

### 6. Search works, but there are no written answers

**You see:** results come back with sources, but no written answer. The response carries an `answer_error` naming one of two things.

**`no LLM key configured`**

The Worker is missing its Cloudflare AI binding. The standard install does not
need an external provider key. Redeploy from the installer so the binding is
restored:

```
node brain.mjs deploy <manifest>
node brain.mjs health <manifest>
```

**`daily LLM spend cap reached`**

Working as designed. You hit the daily ceiling written into your install, which exists so a runaway process cannot produce a surprise bill. It resets at midnight UTC.

If it is happening regularly and legitimately, the ceiling is too low for how you use it. Raise `safety.daily_llm_spend_cap_usd` in the manifest and redeploy:

```
node brain.mjs deploy <manifest>
```

Before raising it, check **why** you hit it. A cap hit on a quiet day is a loop, not a busy day.

**Who:** you.

---

### 7. It stopped learning anything new

**You see:** the acceptance suite's freshness check moves from pass to warn to fail: `newest ingest 9 day(s) ago`. Nothing errors. Answers still come back, still cite sources, still sound confident. They are just made of old material.

**First, find out which source stopped:**

```
node brain.mjs sources <manifest> --diagnostics
```

One line per source. The columns are `name`, `kind`, `zone`, `physical`,
`readable`, and `freshness`. A source whose `freshness` is `stale`, `broken`, or
`never_synced` while the others are `ok` tells you where to look. `indexing`
means a run is currently open; if it runs too long, the same column changes to
`broken` rather than asking you to infer a stall from a timestamp.

**Why, most likely first:**

1. **Your Google connection expired.** If you are on a personal gmail.com address and the app was left in Testing status, its access is revoked every seven days. This is the failure that looks like the product broke by itself about a week after handoff.
2. **A folder got un-shared.** Somebody tidied up permissions, and the read-only access no longer reaches a folder it used to.
3. **The scheduled run has not been firing.**

**Fix:**

For cause 1, publish the app to production in the Google Cloud console. Under Testing status, this will keep happening every seven days forever.

For cause 2, re-share the folder with the same read-only account, then run:

```
node brain.mjs test <manifest>
```

and confirm the freshness line returns to pass on the next scheduled run.

For cause 3, inspect and reinstall the local schedule, then confirm the source
freshness reported by the Worker:

```
node brain.mjs schedule <manifest> --status
node brain.mjs schedule <manifest> --install
node brain.mjs sources <manifest>
```

**This is the most dangerous failure in this document**, because it is the only one with no error message. A stale brain does not warn you mid-answer. It answers with old information in exactly the same confident voice. **The `freshness` column is the value to watch every month.**

**Who:** you for the re-share, me for the Google publishing step if it is still within the engagement.

---

### 8. It cannot find a document you know exists

**You see:** a question that should work returns nothing, or returns the wrong things.

**Check in this order:**

**a. Is it actually in there?**

```
node brain.mjs sources <manifest> --diagnostics
```

The concise columns are `name`, `kind`, `zone`, `physical`, `readable`, and
`freshness`. If the source is missing or one of those observed states is not
ready, the source load needs attention. Those source-level clues do not prove
that this exact file never arrived. A fresh source and a nonzero physical count
do not prove that it did.

The same command cross-checks the registry against the authenticated live
document store whenever the install's durable admin key is available:

```
node brain.mjs sources <manifest> --json
```

Use only the complete contract-v3 receipt. Its
`storage.logical_documents`, `storage.physical_documents`,
`receipt.logical_matches_reported`, `readability`, `provenance`, and
`freshness` fields are evidence; zero is not proof that a source run occurred.

Choose one approved low-sensitivity item and follow it through this exact chain.
Stop at the first unproven checkpoint:

1. **Received:** a terminal source receipt names exact accepted, refused,
   unreadable, failed, and retryable counts for the run.
2. **Saved:** that same item is represented as the expected
   logical family in D1, has chunks, and carries the correct source and
   extraction provenance. This is not proof that an original file or binary was
   copied or backed up.
3. **Search ready:** that exact generation has a confirmed Vectorize receipt and
   no matching outbox work remains.
4. **Answer checked:** a distinctive phrase from that
   same item returns through the supported search path with the expected source
   citation and provenance.

Never substitute a source count, a pending total, a green health response, or a
different item at a later checkpoint. Rephrasing is useful only after this chain
proves the item reached the supported query path.

**b. Is it still being processed?** The acceptance suite reports this as "embedding backlog". A backlog is normal for a few minutes after new material lands. A large one means processing is stuck, and the symptom you experience is exactly this: search does not find your document.

**c. What is the file's reading state?** A PDF with a native text layer is read
directly. A scanned PDF with no text layer can be read with OCR. OCR is on
by default. Explain the estimated page count, cost range, time range, and daily spend
cap. Mark the result as machine-read text, and refuse an unusable reading instead of guessing.
An uninspected file or failed extraction remains unknown; neither one proves the
file is a scan. Images, video, and audio still have no general transcription
path. See `07-ingest-source-matrix.md` for the complete matrix.

**d. Is it in an excluded folder?** Anything you excluded at intake was excluded at the source and was never read.

**Fix:** depends which of the four it is, and (a) is the one to check first because it is the most common and takes ten seconds.

**Who:** check (a) yourself, then send me the result.

---

### 9. "This migration was already applied but its content has changed"

**You see:**

```
migration 0002_llm_call_log was already applied but its content has changed.
      applied checksum a1b2c3d4, file checksum e5f6a7b8
      Applied migrations stay as history. Add a new migration for the next change.
```

Every `migrate`, `update`, and `upgrade` stops there, and stays stopped until this is reconciled.

**Why:** the bytes of a database change file are no longer the bytes that ran. The most common cause is not somebody rewriting the SQL, it is a line-ending change made by a different editor or a different machine. The stop is deliberate. If it were allowed through, two installs would silently have different databases while both reporting the same version, which is the worst possible state to debug: everything reports as up to date and nothing matches.

**Fix:** reconcile the recorded checksum. Nothing about your database is wrong, so nothing needs to be re-run or restored. The schema is already in the state the current file describes. Only the fingerprint recorded next to it is stale, and that is the one thing this changes.

First look at what changed. This reads and prints, and changes nothing:

```
node brain.mjs doctor <manifest> --repair-checksum
```

It reads your database, so like `brain setup` and `brain update` it reuses this
Brain's named Cloudflare browser sign-in. If that protected session needs a
refresh, the owner approves the official browser prompt. The bounded hidden
token path appears only when the released CLI offers recovery and the owner
chooses it.

For every migration that no longer matches, it prints the recorded applied time, both checksums, the current file's size in lines and bytes, and whether the difference is only line endings. Older ledger rows may show `applied at: unknown` because that time was not recorded. It never claims the repair applied a migration. That last line is a proof rather than a guess: it converts the current file to LF and to CRLF and checks each against the recorded checksum. If neither reproduces it, it says `not confirmable as a pure line-ending change` and tells you to review the file by hand, because the bytes that originally ran were never kept, only their checksum was.

When the preview is right, confirm it:

```
node brain.mjs doctor <manifest> --repair-checksum --yes
```

That records the current file's checksum for each drifted migration and does nothing else. No migration SQL runs. Then confirm normal work is unblocked:

```
brain status <manifest>
brain update <manifest>
```

`brain update` is the supported repair path. It validates the complete migration
ledger, prints the computed pending range, and coordinates the paused Worker
before it changes D1. Do not run the internal migration step directly.

**`--repair` will not fix this, and it is the wrong reach.** It replays the same update path, which runs the same check and stops in the same place. `--rollback` does not fit either, because there is no bad change to restore away from.

**You do not need Git for this, and you do not need this file's history.** Your install is an unpacked release rather than a checkout, so there is nothing to check out and nothing to revert. Reconciliation is the whole fix, on the machine where the brain actually runs.

**With one honest exception.** When the preview says `not confirmable as a pure line-ending change`, it is telling you the truth about its own limits. The bytes that originally ran were never kept, so it cannot show you what changed, and on an install with no history of that file neither can anything else. Confirming is still narrow in what it touches, but you would be accepting a difference nobody has read. Send that preview to [INSTALLER CONTACT] before you add `--yes`. A drift that is confirmed as line endings needs no such call.

**Prevention:** plain `node brain.mjs doctor <manifest>`, with no flags at all, now checks this on its own and reports `migration checksums` as a FAIL naming the exact migration. That is on purpose: it is meant to find this before an update walks into it, not after.

**If it was an update that hit this, check whether your brain is also paused.** An update can reach the migration step after it has already deployed the paused build, so this stop can leave writes paused as well. `brain health <manifest>` reporting `accepting_documents: false` is that state, and entry 10 covers it. Reconcile the checksum first either way, because `--repair` keeps hitting the same stop until you do, then finish the update.

**Who:** you.

**If you maintain the source repository** and the file was edited there by mistake, restoring it in your own checkout and adding a **new** migration with the next number is the right fix in that repository. That is a separate job from the install above, and doing it there does not repair an install that has already stopped.

---

### 10. An update failed partway through

**You see:**

```
fail  upgrade failed: <reason>
      A restore point was captured BEFORE any change:
        D1 recovery bookmark: <bookmark>
```

The screen shows a short explanation and `Code for support: <code>`.
The full installer detail, with the restore point, is in
`.brain/support/stop-update-<code>.txt` in the owner's user folder.

**Why:** anything can fail mid-update. What matters is what the system did about it. A snapshot was taken **before** anything was touched, the failure was recorded, and **the recorded version was not advanced**, so your install correctly still reports the version it is actually running rather than the one it tried to become.

If the issue code is `MIGRATION_STILL_APPLYING`, the database change is
unconfirmed. The process may have stopped after saving intent but before
sending the change. An absent column proves neither delivery nor ongoing work.
Run the update again. It checks the column first. If it stops here again,
ask the installer to review the saved migration intent and exact column
definition. Do not remove intent or resend an ALTER without
proof of non-delivery. ADD COLUMN statements use a five-minute first request window followed by
column checks every 30 seconds for up to 15 minutes. The runner verifies the
column's type, nullability, default, and declared CHECK constraint before
continuing; it never blindly resends an ambiguous ALTER.

If every follow-up read fails, the issue remains `NETWORK_UNREACHABLE` and the
outcome is unknown. Restore connectivity first. The installer detail names
`PRAGMA table_info(<table>)` for checking the column; update also checks its
exact definition before continuing. A DNS failure or refused connection is
reported immediately. Other statement types receive the same five-minute
request window, but an uncertain result stops before the migration receipt
rather than inferring completion from an unrelated column check.

**A specific version of this is worth naming on its own: the update died AFTER pausing your corpus for the schema migration, and never reached the step that resumes writes.** If so, `brain health <manifest>` reports `accepting_documents: false`, and ingest, forget, and reindex all return 503 until it is fixed. This is deliberate (writing over a half-migrated schema is worse than staying paused) but it used to be silent: nothing told the operator this had happened, and the only way back was reconstructing "run brain update again" from the failure message by hand. It no longer is:

```
node brain.mjs doctor <manifest>
```

now checks the DEPLOYED brain's own live state, not just this machine's, as one more line in its output. A paused install shows up as a `FAIL` for "upgrade state" with the exact stage it stopped at, how long it has been stuck, and the D1 recovery bookmark, instead of silently reporting "ready to install" while your brain sits unable to accept a document.

**Fix, in order:**

1. Read what happened.

```
node brain.mjs status <manifest>
```

That prints your current version and the recent update history, including the failures. A line marked `rolled_back` is one that was reverted, and it is deliberately marked so it can never become the starting point for the next update.

2. Diagnose precisely, then resume. This replays the same verified update path from wherever it stopped, which is safe because every stage of it is already restart-safe by design:

```
node brain.mjs doctor <manifest> --repair
```

Previews only — nothing changes yet. It prints the exact stage, elapsed time, and bookmark. Once that looks right, confirm it:

```
node brain.mjs doctor <manifest> --repair --yes
```

This is equivalent to fixing the underlying cause (usually one of items 1 through 6 above) and running `node brain.mjs upgrade <manifest>` again by hand; `--repair` exists so that reconstructing the right command is not something you have to do while your brain cannot accept documents.

3. **Only if step 2 cannot work**, preview the snapshot restore. `--rollback` reads the exact bookmark straight out of the failed run instead of requiring you to have copied it down:

```
node brain.mjs doctor <manifest> --rollback
```

Confirm it the same way, with `--yes`, once the previewed bookmark is the right one. Or, with the bookmark already in hand from the failure message or `brain status`, the original manual path still works unchanged:

```
node brain.mjs rollback <manifest> <bookmark>
```

The preview changes nothing and names the exact D1 database and bookmark. It also
warns that Vectorize is not restored. If that reviewed target is correct,
perform the D1 restore explicitly:

```
node brain.mjs rollback <manifest> <bookmark> --yes
```

The Worker remains paused after restore. Reindex alone cannot enumerate vectors
written after the D1 bookmark. Under supervised recovery, create and bind a
clean Vectorize index and recreate every metadata index, then run
`brain update <manifest>` against the restored brain. That is what rebuilds the
projection: it re-establishes the pause, migrates, runs the bootstrap to its
exact receipt, and returns active mode only after that receipt passes. Reindex,
drain, health, and test come after active mode is back, not before it. Reindex
and drain are refused while the brain is paused, so running them first only
produces a refusal.

**Restoring is destructive and irreversible.** Everything written since that snapshot is lost. It is deliberately not automatic, because doing it unattended against your only copy trades a broken update for possible data loss. Prefer fixing forward. Use the snapshot when fixing forward is not available, and do not return the brain to use until the supervised rebuild completes.

**Who:** me, during the engagement. After handoff, the commands above are complete and the snapshot ID is printed at the time of failure. Keep it.

---

## If a load brought in the wrong material

Not a failure exactly, but the thing people most fear before authorizing a big import, so it is worth knowing the answer before you need it.

Every load runs under a **name**. That name is the undo. If a load pulled in a folder you did not want, or duplicated something, or reached further than intended, you remove that one load without touching anything else:

```
node brain.mjs forget <manifest> --source <name>
```

**Without `--yes` it removes nothing.** It prints exactly what would go: how many documents, whether a resume position is being cleared, when that source was registered and what it was told to cover. Read that, then run it again with `--yes` if it is right.

If you get the name wrong it stops and suggests the closest match rather than reporting a cheerful success for a source that was never there.

A bad import being one command instead of a support call is the reason you can authorize the big one.

---

## Things that look like failures and are not

### Claude answer setup support codes

- `ANTHROPIC_KEY_NOT_ACCEPTED`: Anthropic did not accept this key. In the Claude Console (API keys), create a new key named Financial Brain, click Copy, and rerun the same command. You can delete the earlier key there. Nothing was changed.
- `ANTHROPIC_ACCOUNT_NEEDS_CREDIT`: Your Anthropic account needs credit before it can answer. Add credit in the Claude Console (Billing), then click Copy again in the key window, or create a new key, and rerun the same command. Nothing was changed.
- `ANTHROPIC_CHECK_FAILED`: Anthropic refused the test message for a reason this installer does not recognize. Nothing was changed. Support code: ANTHROPIC_CHECK_FAILED.
- `CLOUDFLARE_SECRET_READBACK_FAILED`: Cloudflare did not show the saved Anthropic secret after repeated readback checks. The change was rolled back. Wait a few minutes, then rerun the same command.
- `ANTHROPIC_ROLLBACK_INCOMPLETE`: The Claude setup did not finish every rollback step. Leave the saved connection and half-run journal unchanged. Ask the person who set up your Brain for help.
- `ANSWER_MODEL_NOT_REVIEWED`: retrieval.<field> is set to <id>, which this installer has not reviewed. Nothing was changed. For the recommended setup run brain connect anthropic <manifest> --from-clipboard, or for the built-in model run brain disconnect anthropic <manifest>.

### Cleanup says `review required`

This is an intentional safety stop, not an installer crash. It has four
possible causes, and the owner action depends on which one the message names:

1. **The cleanup plan crossed 100 documents or 10% of what the source had
   loaded.** Nothing in the plan was removed, and the source cursor was not
   advanced. Review the printed "X of Y stored documents (Z%)" ratio and
   "Aggregate reasons" counts for source policy, source deletion, and intentional
   skips. Provider workload reviews also show "from N stored families" for the
   affected workload. If the change is expected,
   run the exact printed `--apply-removals <fingerprint>` command, including
   its `--from` selector when shown, `--source`, and additional
   `--approve-removals <fingerprint>` value. Replace `<manifest>` with the same
   manifest used for that ingest. If
   it is surprising, do not approve it. Check the connection and source policy,
   then rerun so a fresh comparison produces a new plan.
2. **Drive stopped returning an item.** A bare 404 is never deletion evidence,
   and Drive's change-feed `removed` flag is not corroboration because access
   loss can produce it too. The flag may add a dated note, but it cannot shorten
   the review window. The Brain keeps its last accessible copy. No UID is
   deleted while its absence is unresolved or its grace window is open. A stale
   retry marker is checked against Drive again, and a temporary lookup failure
   stays protected while the completed cursor is saved. Restore sharing
   if access changed, or wait until the recorded seven-day grace date and run
   Drive ingestion again. Only the same
   not-returned result in two distinct runs with Worker-backed timestamps at
   least seven days apart can create a deletion candidate. The local and server
   clocks must agree within 24 hours. If a private inventory response has no
   valid server time, that run warns and keeps syncing, but its absence
   observation cannot advance this proof. That later approval stop lists each
   eligible item as `- name (folder: ...)`, using locally saved labels or the
   Brain's stored document inventory if local ingest state no longer has them.
   If either label is still missing, the item
   is listed as `label_unavailable`, remains protected and retained, and cannot
   enter an approval fingerprint or deletion plan. The completed cursor still
   advances. Review the displayed labels, then run the exact printed
   `--apply-removals` command with its additional `--approve-removals` value
   within 24 hours only if the owner expects deletion. Nothing is deleted until that
   exact approval, and the review record clears only after deletion readback.
3. **Drive found the item under a reviewed folder after the completed walk
   omitted it.** The message says `present on Drive under a reviewed folder; retained because the completed walk omitted it.` The indexed copy
   remains protected and no deletion approval is available. This is not an
   access-denied result. Run Drive ingestion again so a later completed walk can
   reconcile the inconsistency.
4. **Drive returned an access-denied 403 during the end-of-run absence check.**
   The indexed copy remains in place and outside every deletion plan. Restore
   this credential's access to the file, then rerun Drive ingestion. There is no
   deletion approval to give for this stop.
5. **Stored documents planned for removal could not be verified.** Those rows
   remain stored, and this run cannot produce an exact apply approval. An old
   removal checkpoint alone does not cause this refusal: verifiable legacy rows
   still enter the ordinary review plan. Repeating ingestion while the stored
   membership remains unverifiable will stop again. Keep the checkpoint and ask
   for technician review using `brain support --explain SAFETY_REVIEW_REQUIRED`.
   This release has no owner command that reviews and removes only those
   unverifiable rows. `brain forget <manifest> --source <source>` previews the
   whole source, and `--yes` removes that whole source; it is a separate,
   broader decision. One-file provenance repair covers an accessible registered
   local upload, not an absent remote item. Do not clear checkpoint markers or
   remove rows directly to make the review pass.

When Drive completed the walk and saved its cursor, protected 403, 404,
temporary, grace-window, clock, and missing-label states warn but exit
successfully. A non-zero review exit means a matured, labelled candidate needs
the printed approval now, or the walk itself failed. The private review receipt
still records protected conditions for `brain diagnose` even when the process
exit is zero.

**On a watched local folder this most often means the folder was not there.** A
cloud folder that had not finished syncing, an external drive that was not
mounted, a path that moved: all three look exactly like every file being
deleted. Confirm the folder really does hold what you expect before approving
anything. The local
issue note records only `SAFETY_REVIEW_REQUIRED`; it does not retain the
fingerprint, document identifiers, filenames, or message text.

### `refused: content carries live credential(s)`

A document was refused because it contains a live password or API key. The response names the kind of credential without ever quoting its value, so the message itself cannot become a second leak.

**Nothing was written.** This is the protection working exactly as intended.

**What to do:** rotate the named credential, because it has been sitting in a document. Then remove it from the file and load the document again. Keeping the protection enabled prevents the cleaned retry from recreating the same risk.

### "The documents do not answer this"

Not a failure. It is the feature. A tool that always produces something has taught you nothing about when to believe it. An honest "nothing recorded on this" is a real answer, and it is the reason the other answers can be trusted.

---

## What to send me when you need help

Your install has no support telemetry. Recognized installer failures can leave a
small private issue journal on this machine when its protected local storage is
available. The fixed record contains typed details such as installer version,
operating system, command, and failure category. Its schema has no fields for
document contents, filenames, paths, account details, URLs, questions, answers,
logs, stack traces, or credentials, and a journal problem cannot replace the
original command result.

After a successful note write, the installer makes a best-effort cleanup of
safe expired and overflow notes. Fresh or concurrently written notes are left
alone, and cleanup failure never changes the command's original result.

For an installer or scheduled-refresh problem, say **Help with my Brain** or
use `brain support --send` to review the short help note and choose whether to
send it. Local inspection and export use the exact sanitized journal record:

```bash
brain support --preview
brain support --export brain-support-review.jsonl
```

The installer does not upload or send the export. A sync service may upload it
when the chosen destination is in a synced folder. Share it only after you have
reviewed it.

For an answer-quality problem, the journal deliberately knows nothing about what you asked. Send:

1. The output of `node brain.mjs test <manifest>`, whole thing, including the passes.
2. The exact question you asked, copied and pasted, not paraphrased.
3. What came back.
4. What you expected instead.

Those four get most answer problems diagnosed in one reply instead of four.


## Provider sign-in timeout and interrupted source locks

`OAUTH_SIGN_IN_TIMEOUT` means the browser sign-in did not finish before its
local time limit. Nothing changed in the Brain and no new connection was saved. Run the
same command again and complete sign-in. This is an expected retry, not an
installer defect or evidence of a Cloudflare network failure.

A killed connect or ingest can leave a private source lock. The next command
recovers it immediately only when its recorded host and operating-system user
match this computer and the operating system proves the owning PID is gone.
The command reports that recovery. A live PID, an uncertain process check,
foreign host/user, older lock without identity, malformed record, or ownerless
directory stays protected. Age alone never authorizes removal. A technician
must review ambiguous legacy residue; do not delete a lock just to bypass it.


## BRAIN_DOMAIN_NOT_SAVED: the optional address save could not finish

Setup and update save a missing `brain.domain` only after the exact deployed
Brain and package version verify. An existing address, including a custom
domain, stays unchanged. The save inserts only the new field and verifies its
atomic write without reformatting the other settings.

An older browser profile can be denied the account subdomain read (403/10000).
This optional step leaves the address missing, prints one line and continues;
it requests no additional credential or browser sign-in. A failed identity
probe or a concurrent manifest edit also leaves the address unsaved. The line
is not proof that all later checks succeeded. A later check may still need the
saved address.

Keep the manifest and any update recovery records. Ask the installer to verify
the exact deployed hostname and finish saving it through the reviewed setup or
update path. The address must come from the authenticated account subdomain and
the exact deployed Brain's health response, rather than a display name. Read
`brain support --explain BRAIN_DOMAIN_NOT_SAVED` or
<https://financialbrain.ai/help/BRAIN_DOMAIN_NOT_SAVED> for the next step.
### Microsoft account and file coverage codes

`MICROSOFT_ACCOUNT_NOT_SUPPORTED`: Microsoft did not accept this kind of account.
Use your work or school Microsoft 365 account, the one with your Outlook mail.
Run the same command again and pick that account. Outlook.com personal accounts
are not supported yet. Nothing was indexed and an existing connection is kept.
Help: https://financialbrain.ai/help/MICROSOFT_ACCOUNT_NOT_SUPPORTED

`MICROSOFT_DRIVE_UNAVAILABLE`: Microsoft returned HTTP 404 for optional OneDrive.
Mail and calendar continue; prior file text and its cursor stay protected. Check
whether the plan includes OneDrive and open it once. The run does not establish
that files were checked.
Help: https://financialbrain.ai/help/MICROSOFT_DRIVE_UNAVAILABLE

`MICROSOFT_FILE_SKIPPED`: files over 8 MiB, unsupported files or files without
complete readable text are counted by closed reason. Other files continue and
the terminal cursor can save, while coverage stays partial. Provide a supported
readable export under the limit, then request a fresh file check.
Help: https://financialbrain.ai/help/MICROSOFT_FILE_SKIPPED

A renewal failure before send retains retryable custody. After the network
returns, retry the same source. A timed-out request permits one guarded recovery
on the next run. Exhausted or unverified outcomes keep the reconnect fence.
Neither case authorizes disconnecting or deleting history.
Help: https://financialbrain.ai/help/NETWORK_UNREACHABLE
## Calendar cancellation marking

Normal Google Calendar refresh keeps cancelled meetings and marks them cancelled.
It does not remove their stored text or ask for removal approval. The marker is
shown in search, document readings and answers so an old invite is not presented
as an upcoming meeting.

`INGEST_BUSY_RETRY` in the private journal means another load held the lock.
Let it finish. The next update will try again. Check the source kind in the
journal. A lost lock or a failed read still needs its own review.

`INGEST_FAILED` during cancellation marking means the Brain could not confirm
that marker. Stored records and the sync position are kept. Retry the same
refresh; accepted additions and cancellation markers are safe to replay. If it
fails again, run `brain support --explain INGEST_FAILED` and ask your installer
to check that the CLI and Worker both include cancellation marking. Do not apply
removals to get past a marking failure.
### `GMAIL_MESSAGES_REFUSED`: some emails were skipped safely

Gmail kept updating, but the credential safety check skipped emails that looked
like they held a password or sign-in link. The run summary counts them as refused;
refused content is never copied into the receipt. A refusal alone does not mean
Gmail stopped updating. Other unfinished reads or writes remain visible separately.
Stored emails awaiting removal review stay in the Brain until the owner asks to
apply an exact reviewed removal plan. No removal happens automatically.

Read [the help page](https://financialbrain.ai/help/GMAIL_MESSAGES_REFUSED).
The next scheduled refresh continues; repeating the same ingest command is safe.
If other mail still cannot finish, give the support contact the code and the safe
summary, never an email body, password, key or sign-in link.
