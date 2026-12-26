# What your brain can read, and what it cannot

Daily ownership is derived from the owner's manifest, never from a product
source list. `brain daily status <manifest>` and
`brain schedule <manifest> --status --all-configured --json` classify every
configured row before scheduling it. Machine-pull rows belong to the one
per-Brain/per-user native daily task unless an installed faster connector
scheduler already owns them. Bank feed and custom API remain Worker cron;
webhook rows remain push; message capture remains resident capture; one-time
imports remain snapshots; disabled rows remain unscheduled. An enabled source
with no supported descriptor fails the plan visibly.

Every status row reports its local or server owner beside the remote
contract-v3 `last_successful_run_at`. A green native task without an advanced
source receipt is not a successful refresh.

The honest version. If a source is not on the built list below, assume it is **not connected**, and do not let anyone, including me, imply otherwise in a proposal.

I would rather lose a sale to an honest table than win one and spend week three explaining.

---

## Summary

Setup starts by asking where the client's useful context actually lives. Native
connectors are offered when this release has one. A reviewed export or a synced
local folder is the fallback for Box and any other file service without an
accepted native path. The Brain prepares recent, high-signal context first,
only when the technician chooses that source order. In this release, each
connector still performs its sweep in the foreground. The owner now sees
starter, freshness, history, and meaning-search status separately, so useful
never gets confused with complete. Durable work items, a separate live-update
lane, and bounded background history are the next scale implementation described
in ADR 003; they are not claimed as current connector behavior.

**One command loads all of it:** `node brain.mjs load <manifest>` sweeps every source below that your manifest has switched on and that is connected, in one run, and prints one report saying what went in and what did not. See [One command that loads everything](#one-command-that-loads-everything-brain-load) for exactly what it does and does not do. The per-source commands in the table stay available for loading one thing at a time.

| Source | Status |
|---|---|
| Chosen synced folders on macOS | **Offline candidate; native field proof pending.** `brain chosen-folders` serves installation and later settings. `corpora.chosen_folders` saves physical root/ancestor identities, counts original files without the ordinary first-pass ceiling, and skips/counts cloud-only originals without downloading them. Each chosen root uses the existing upload pipeline and normal daily task. Removing a selection keeps local originals and previously stored documents. |
| Google Drive | **Built.** Bounded incremental add/update-only with local owner removal decisions; new runner has offline tests and awaits live lifecycle proof |
| Direct upload and API push | **Built.** Live-service smoke proof exists with a synthetic corpus; no authorized real-document receipt is accepted yet |
| A custom read-only business API | **Built, locally proven only.** The owner's Worker fetches declared HTTPS JSON endpoints, stages one durable full-snapshot job, and advances one bounded slice per cron tick. Its bearer secret must use the dedicated `CUSTOM_API_TOKEN_` namespace; deploy, connect, and runtime fetch refuse every other binding name. Compact rows keep exact hashes, historical missing rows are excluded from current totals, and readable documents include monthly cross-store plus per-store rollups. Missing revenue streams are named at the store-month boundary in both layouts rather than rendered as zero. Inventory and cost search contains only the current snapshot; stored rows keep prior values as effective-dated history, with no daily history documents. A partial refusal carries and visibly marks the last verified value without advancing its last-seen time, while source status says ready with warnings and reports the count. The identical-response shortcut proves current row chunks and every mapped live document; missing documents regenerate, and status counts exclude staged or superseded versions. Saved state is reported separately from source-specific empty-outbox meaning readiness. Windows defaults to clipboard key entry with clearing and secret-name-only verification; macOS supports the same mode explicitly and retains the hidden prompt by default. Masked Cloudflare dashboard entry remains the fallback. `brain load` states this server-managed source as a skip; preview or run it with `brain custom-api`. No provider endpoint or deployed Brain has crossed this build, and rows do not feed the financial ledger or map yet |
| A watched folder on your own machine | **Built.** Name one folder in your manifest and it reloads itself: the existing faster per-source LaunchAgent owns it on macOS when installed, otherwise the per-Brain daily task can own it on macOS or Windows. New files load, edited files reload, and deleted files use the guarded removal plan. Linux remains manual. Real multi-tick sleep, wake, and deletion behavior is not yet field-proven |
| Brain Feeds landing folders | **Built locally, field proof pending.** `brain folder <manifest> add --path <absolute> --source <name>` adds an existing owner-selected folder, or `brain folder <manifest> create-feeds` creates two empty folders under the owner's local home. Cloud-managed roots, links, retired roots, overlapping feeds, missing add paths, and a seventh feed are refused before the manifest changes. Feed loads are append-only: placeholders and `corpora.upload.exclude` matches are counted and skipped, and a missing file never removes Brain content. `brain folder <manifest> status` reports only source, existence, file count, and newest-file time, never file names. The daily load plan reads each enabled entry from `corpora.upload.folders` as a separate upload pull. `brain folder <manifest> remove --source <name>` stops one feed without deleting stored documents or local files; rebuild an enabled daily job with `brain daily on <manifest>`. |
| Gmail | Built: `brain connect google --scopes gmail`, then `brain ingest --from gmail`. Incremental via historyId; bulk mail excluded by default. Not yet run against a real mailbox |
| Any other mailbox, over IMAP (Yahoo, Fastmail, iCloud, a host) | Built: `brain connect imap`, then `brain ingest --from imap`. Read-only, so nothing is marked read. Inbox and Sent by default; Junk, Trash and Drafts skipped; **an Archive folder is NOT read**, and a folder whose role cannot be identified is not read either. Every folder is named in the run with the true reason it was or was not read. Incremental via UIDVALIDITY plus a per-folder UID watermark. Bulk mail is filtered locally on headers, which is weaker than Gmail's. **Never yet run against a real mailbox** |
| Google Calendar | Local `brain ingest --from calendar` and staged D1 scheduled refresh for one reviewed cloud calendar. Incremental coverage uses Google's sync token. Cancelled events retain their stored text and receive a cancellation marker. Cloud acceptance requires a real scheduled refresh and verified citations. |
| Meetings (Google Meet) | **Built, with no extra work.** Meet's own Gemini notes land as a transcript document in Drive, which is already read |
| WhatsApp | **Built two ways.** The safer one is your phone's own "Export chat" .txt. Load the export from its own folder with `brain ingest <manifest> --path <folder> --source <name>`; use one named source per folder. The other is `brain connect whatsapp --accept-risk`, live capture through an unofficial paired-device client. It is Mac-only, off unless you turn it on, violates WhatsApp's Terms of Service, and is not proven against a real account. Meta's official WhatsApp Business Platform connector is not built into this Brain yet. |
| Text messages (Android, and Google Voice) | **Built, as an export.** Load SMS Backup & Restore's .xml export, or a Google Voice Takeout, from its own folder with `brain ingest <manifest> --path <folder> --source <name>`; use one named source per folder |
| iMessage (Mac) | **Built, Mac-only live path.** `brain connect imessage` checks Full Disk Access, loads history, then uses scheduler-tick capture. There is no accepted receipt from a real `chat.db` read yet. **Apple only exposes message history on a Mac; there is no path on Windows** |
| iPhone messages, no Mac (Windows too) | **Built, as a one-time history load.** `brain ingest --from iphone-backup` reads an **unencrypted** local iPhone backup and loads the iMessage and SMS history inside it. A point-in-time snapshot, **not** live capture: nothing new arrives afterwards. Runs on Windows and macOS. Never yet run against a backup Apple wrote |
| Facebook Messenger export | **Built as an export.** Select Messages and JSON in Meta's Download Your Information flow, then load the exported `message_*.json` files from their own folder with `brain ingest <manifest> --path <folder> --source <name>`; use one named source per folder. Exact epoch timestamps, stable thread/session identity, rerun idempotency, explicit attachment-only/unavailable counts, and family deletion are fixture-tested. No current real export has been accepted yet; there is no live Facebook API connector. |
| Zoom | **Built.** `brain connect zoom`: a webhook on your own worker loads each cloud-recording transcript automatically, while bounded reconciliation checks the most recent 30 days for missed events. **Needs a paid (Licensed) Zoom seat** because the free tier cannot cloud record. Not yet run against a real Zoom account |
| Plaid | **Built behind a held field gate. General bank invitations are closed.** Owner-only Link, signed webhooks, staged transaction sync, account-to-entity assignment, retry, and provider-confirmed disconnect are wired. The owner may run `brain connect bank` for their own owner-present pilot: it asks for the Plaid client ID and secret at a hidden prompt only when the Worker lacks them (or for both again with `--replace-keys`), checks the pair with one harmless Plaid read in the manifest's environment before saving, generates a missing wrapping key, verifies all three secret names, then opens Link. Customer invitations stay closed until the full release-gate journey passes. No Plaid Sandbox Item or real account has crossed this build yet |
| SimpleFIN Bridge | **Built offline behind the same held bank field gate.** `brain connect bank` opens an owner-only page without collecting provider credentials in the CLI. The owner pastes a one-time Setup Token only into their own Brain; its Worker claims and encrypts the Access URL, asks for at most 45 days at a time, deduplicates overlapping transactions, waits for account-to-entity assignments, and surfaces `errlist` and request-budget status. The saved synthetic demo response is green. No live Setup Token, Access URL, institution, or account has crossed this build. |
| Slack | **Built behind a field gate.** OAuth, channels, direct conversations, threads, scheduling, and explicit partial deletion truth are scripted-provider tested. No real workspace proof yet |
| Notion | **Built behind a field gate.** OAuth, page search, properties, recursive blocks, trash reporting, and scheduling are scripted-provider tested. No real workspace proof yet |
| Microsoft 365, Outlook, Calendar, SharePoint, OneDrive | **Built behind a field gate.** OAuth, immutable Outlook mail and event IDs, a rolling 30-day-past and 90-day-future calendar view, independent delta sync, file extraction, tombstones, and scheduling are scripted-provider tested. Existing connections must re-consent once for delegated `Calendars.Read`. No real Entra tenant proof yet |
| Dropbox | **Built behind a field gate.** Read-only user OAuth, automatic home/team-space folder resolution, bounded extraction, scoped cursor resume, masked cursor receipts, tombstones, baseline reconciliation and scheduling. Team-space account acceptance and the complete seeded gate remain required |
| Box | No native connector. Use a reviewed export or a locally synced Box folder through the watched-folder path. That fallback is only as current as the local sync and Brain schedule |
| QuickBooks Online | **Built behind a field gate.** Sandbox OAuth, company binding, rotating refresh, paginated read-only snapshots, scheduling, and disconnect are wired. No Intuit sandbox company has crossed the full acceptance run yet |
| HubSpot CRM | **Built behind a field gate.** OAuth, contacts, companies, deals, archived records, scheduling, and disconnect are scripted-provider tested. No real portal proof yet |
| Airtable | Not built |

---

## Granola supervised export boundary

Granola meeting JSON normalization and an internal registered-source batch
importer are built with synthetic offline proof. A reviewed file carries an
exact meeting ID and owner email, offset-aware meeting date, unverified attendee
labels, optional private notes, and ordered transcript segments. Missing
transcripts remain labeled notes-only; summaries alone refuse. The disabled
manifest block declares the export contract and owner-only directory.
There is no owner CLI, live API/MCP connection, daily scheduling, or
cross-provider dedupe yet. Ordinary JSON folder ingest does not provide this
meeting contract. Host gates and an approved real-export acceptance remain open.

## Built

### Google Drive

Fresh setup can connect Drive, Gmail, and Calendar through the Financial Brain
app when the release configures its public client ID or the private install kit
supplies the Desktop OAuth download. Owners
can choose their own Google project during prework. Existing owner apps keep
their connection. [Google OAuth setup](../docs/google-oauth-setup.md)

Connected with **read-only** access. It can look at documents. It cannot change, move, or delete anything, and that is enforced by the permission itself rather than by good behavior.

Normal refresh uses the change feed, with at most 100 events per run and a
60-second budget checked between files. Setup starts a first load from the
approved folders. The scheduled refresh resumes from the saved page, and a
folder approved later gets its own first load. Previously indexed copies are
kept during first load. Removed, trashed, and
out-of-scope files become pending owner decisions and never pause additions.
Use `brain ingest <manifest> --from drive --status` for local token-check time,
file counts, pending decisions, and exact failure reasons. Too-large, unreadable,
unsupported and bounded storage-admission failures become visible skipped items
without holding later changes. A skipped update retains its old accepted text
and leaves coverage incomplete. Transient failures resume the saved page.
A token-expiry error needs reviewed
recovery. Folder changes need
descendant review. `--full-walk-review --dry-run` selects read-only provider
comparison; mutating full walks are refused before credentials or database work. No live proof is claimed for this new runner.

**Which folders:** `corpora.google_drive.root_folder_ids` selects folder trees.
In 0.4.14, `include_my_drive_root_files: true` also selects files sitting directly
in My Drive without walking its folders. Use an empty root list to select only
those loose files. Existing exclusions and content limits still apply. To
exclude `Design` inside a root named `Reviewed Root`, use
`exclude_paths: ["Reviewed Root/Design"]`. This excludes its contents, but keeps
the sibling `Reviewed Root/Design Notes`. Loose-file path exclusions use the
filename. Review a preview after changing scope; removal from the index still
requires the separate exact approval.

**What it reads:**

| Type | How |
|---|---|
| Google Docs | Full text |
| Google Sheets | Cell contents as rows |
| Google Slides | Text from the slides |
| PDF | Text layer. A scanned PDF with no text layer can be read by OCR, if you turn OCR on |
| Word (.docx), PowerPoint (.pptx), Excel (.xlsx) | Full text |
| Rich text (.rtf) | Text only; font tables, styles and embedded pictures are dropped |
| Plain text, Markdown, JSON, XML, YAML | As written |
| Meeting transcripts and subtitles (.vtt, .srt) | Speaker-tagged text; cue numbers, timings and positioning removed |
| Mail archives (.mbox) | Split into individual messages, each one its own document with its own date |
| Calendar exports (.ics) | Each event with its date, attendees, location and description |

**What it does not read, and why:**

| Type | Why not |
|---|---|
| PNG, JPEG, HEIC and TIFF in local folders, Google Drive and OneDrive | The scan reader extracts searchable text and keeps the original up to 8 MiB. Files beyond the page or byte limit and unreadable photos have a set-aside reason. |
| Other images, video, audio | No transcription step |
| Scanned PDFs, when OCR is OFF | Scan reading defaults on under the shared daily AI budget. To re-enable it, run `brain scan-reading <manifest> on` and then `brain update <manifest>`. |
| Scanned PDFs whose reading came back unusable | Reported, never indexed on a guess. If the model described the page instead of transcribing it, repeated itself, or produced too little to be a page, the file is refused with the reason |
| Code, stylesheets, build output, lockfiles | Matches a lot of questions and answers almost none of them. Left out deliberately, because it crowds real documents out of your results |
| Database dumps and backups | Same reason, larger. One dump can flood an index and make everything else harder to find |
| Anything in a folder whose name starts with `_Private` | Owner-only by convention. Never read, enforced in two independent places |
| Anything you excluded at intake | Excluded at the source. It is never read, not read and filtered |
| Files whose names suggest credentials | Anything looking like a key file, an environment file, or a certificate is refused by name before it is opened |

**How it stays current:** scheduled refreshes use the bounded change feed. Re-running resumes its checkpoint; an unchanged accepted document is not submitted again. Historical backfill and descendants of changed folders need separate review. A full comparison is available only as a read-only preview.

**When a file disappears from Drive**, its indexed material stays. Local status records a pending owner decision, and additions continue. No removal is applied by the incremental runner. Any later removal needs a separate preview and explicit owner approval.

**One honest note about how this runs.** Drive is a standard, packaged connector inside the installer, not a private script. You connect your own Google account once and load it with the normal ingest command. The existing faster Drive LaunchAgent remains the owner when it is installed on macOS; otherwise the manifest-wide daily task can own Drive on macOS or Windows. The Google sign-in still requires the account owner. Linux remains manual.

### Staged cloud refresh boundary

The cloud switch remains off by default. A bounded ownership/cursor kernel now has
offline fake-adapter tests. Gmail has a registered incremental native-text
adapter and a matching ownership-aware laptop bridge. Drive has a bounded,
selected-folder cloud adapter and matching laptop cursor bridge, tested only with
synthetic Google responses through the real Worker and daily paths.
Gmail's offline tests prove scheduled imports, durable page progress, retries and
return to local reading, without an account or deployment. Attachments, expired
history and removals of stored mail still require recovery/review. Unsupported
Drive folder policies, incomplete extraction and unreviewed legacy cursor
conversion remain held. Owner-use status does not advance until the joined
provider, native task, answer and release gates pass. Enrollment remains explicit;
turning on consent alone enrolls or activates no source. The owner can use
Access > Google after the installer runs `brain connect google --cloud <manifest>`
with a reviewed source plan. The page separately verifies consent and source
enrollment. See [the cloud procedure](../docs/google-cloud-connect.md). A new
Gmail mailbox still needs its complete baseline before incremental enrollment.

### Gmail and email

Built as a connector. Connect your Google account with the Gmail scope, then run the normal Gmail ingest command. Later runs are incremental through Gmail's history cursor, and bulk mail is excluded by default.

**The honest production boundary:** the connector has passed the product test suite but has not yet completed a real-mailbox production run. The manifest-wide daily task can own Gmail on Windows or macOS when the connection is present. Treat Gmail as built but not yet production-proven.

Gmail reads Excel, CSV, Word, plain text and PDFs with text layers on the laptop
and in scheduled cloud refresh. Files are limited to 8 MiB each. The next run
resumes after twelve files. Unreadable files remain visible in coverage.
Attachment reading does not import transactions, unlock passwords or run OCR.
The laptop also has a separately checkpointed 90-day attachment pass.

#### If you are not on Gmail

Most mailboxes are not Gmail, and email is a financial record for about half the people reading this, so there is a second door. `brain connect imap` reads any mailbox that speaks IMAP: Yahoo, Fastmail, iCloud, a mailbox your web host gave you.

```
node brain.mjs connect imap <manifest> --host imap.mail.yahoo.com --user you@yahoo.com
node brain.mjs ingest  <manifest> --from imap
```

Most providers, Yahoo included, need an **app password** rather than your normal password, and generating one usually requires two-step verification to be switched on first. You type it once, hidden, and it is stored in your own Mac Keychain or Windows credential store under an item named for IMAP. It is never accepted as a command flag and never put in an environment variable.

What it reads, and what it deliberately does not:

- **Inbox and Sent**, because half of what you promised anybody is in Sent.
- **Junk, Trash, Drafts and an "All Mail" folder are skipped.** On Yahoo the spam folder is called "Bulk Mail", which is handled.
- **An Archive folder is not read either.** It is identified, and it is named in the run as identified-but-not-read, because only inbox and sent are read by default. If you archive aggressively, most of your mail is in there and this is the limit that will matter most to you. Including it needs a rule that does not exist yet.
- **A folder whose purpose it cannot identify is reported and left unread**, rather than guessed at. Folder naming is localized and differs per provider, and reading your spam folder because it was named in Spanish is a worse outcome than telling you a folder was skipped.
- **Nothing is marked as read.** It opens every folder read-only at the protocol level, so it cannot change what your unread count says.

Three limits worth knowing before you rely on it:

1. **Bulk mail filtering is weaker here than on Gmail, and the mechanism is different.** Gmail excludes newsletters with a server-side query against Google's own classifier. IMAP has no such thing, so this reads the mail and then filters on message headers, requiring two independent signals before it drops anything. It will keep some newsletters Gmail would have dropped. Everything it did drop is listed at the end of the run with the reason.
2. **Deletion proof depends on a complete source view.** Gmail uses its history
   feed and guarded reconciliation. IMAP compares the complete authorized Inbox
   and Sent snapshot before it removes missing messages. If enumeration,
   ingestion, or exact post-delete readback is incomplete, the run keeps the old
   material and does not advance its cursor. Skipped Archive and unidentified
   folders remain outside that deletion proof.
3. **Very short messages are dropped**, the same floor every document clears. A one-line "approved, go ahead" is usually below it, which matters more for correspondence than for documents.

**The honest production boundary:** this connector has passed the product test suite, driven end to end against a scripted IMAP server. **It has never been run against a real mailbox**, on Yahoo or anywhere else, so provider-specific behavior is documented from the specification rather than observed. The manifest-wide daily task can own IMAP on Windows or macOS when the connection is present.

Shared mailboxes and group threads contain messages from people who never agreed to be indexed. Your material stays in your own accounts throughout, which handles most of the exposure, but a business indexing a shared inbox should have a written note about it. Cheap to write now, expensive to retrofit after an employee asks.

### Direct upload and API push

Anything you can turn into text can be put into your brain directly, one document at a time or in bulk. This is the built fallback for every source with no connector. Its live-service proof uses a synthetic corpus; an authorized real-document receipt is still pending.

Everything arriving this way passes the **credential gate**: if a document contains a live password or API key, it is refused, the kind of credential is named, and its value is never quoted back. Nothing is written. That gate runs on every door into your index, because a gate on one door is not a gate.

### One command that loads everything: `brain load`

Install day used to be seven separate commands, run in an order nobody had written down, producing seven separate reports. `brain load` is that whole day in one line:

```
node brain.mjs load <manifest>
```

It reads your manifest, works out which sources you actually have, runs every one of them that is both **switched on** and **connected right now**, and prints one report at the end.

**What it does.**

- **It takes the work from your manifest, not from a list in the code.** If your install does not use WhatsApp, WhatsApp never appears as work. If a new connector is added later and your manifest declares it, it is picked up without anyone editing a list.
- **One source failing does not stop the others.** A dead Gmail token does not prevent Drive and Calendar from loading. The failure is caught, the sweep carries on, and every failure is listed at the end with what to do about it. This is deliberate: a partial load with an honest list beats an aborted run.
- **It tells you what this run did and did not load**, in four separate lists:
  what loaded, what was deliberately skipped and why, what was enabled but
  unavailable, and what failed while running. A failed or unavailable status
  means the source was not loaded successfully in this run. It does not prove
  D1 has no older records from an earlier run. Use the authenticated
  `brain sources <manifest>` inventory before calling older material absent. If
  a count is unavailable it says *unknown*, never zero. If a source loaded in
  part it says so in those words.
- **Submitted is not accepted.** For iMessage, WhatsApp, and iPhone-backup loads, the report counts only Worker-accepted conversations as present. A conversation refused by the credential gate is named as not indexed and makes that source partial.
- **It is resumable.** It keeps no progress file of its own. Every source already remembers where it got to, and re-running the command is how an interrupted load finishes. For that same reason it refuses `--reset`: resetting everything at once is almost never what anyone means. Reset one source deliberately with `brain ingest <manifest> --from drive --reset`.
- **It runs cheap sources first.** Calendar, then messages, then your folders, then Gmail, then Drive, with a one-time iPhone backup last. You see something working in the first minute rather than after forty silent ones.

**What it does not do.**

- It does not connect anything. If a source is switched on in your manifest but not yet authorized on this machine, it is skipped with the exact command that would connect it. Connecting is a decision, not something a load should do on your behalf.
- It does not load Zoom, ever, and this is not a gap. Zoom **pushes**: a finished cloud recording calls your brain's own webhook and the transcript loads itself. There is nothing for a sweep to fetch, so it says so rather than printing a reassuring line for work it did not do.
- It does not pull a custom business API from the laptop. That source runs
  inside the owner's Worker on its own cadence. The load report states the
  skip, and `brain custom-api <manifest> --dry-run` remains the first-pull
  preview. That preview prints each endpoint's returned rows, readable documents
  it would write, and refused rows without persisting the pull.
- It does not reach anything your manifest does not name. Local upload roots live in `corpora.upload.folders`; the separate chosen-folder candidate uses bound physical roots in `corpora.chosen_folders.roots`.
- It does not make a source work that is not built. A corpus your manifest declares that this version has no loader for is reported as exactly that, out loud.

**Options.**

| Flag | What it does |
|---|---|
| `--dry-run` | Reads every source and reports what it holds, and **sends nothing**. Nothing is written, no progress is saved. Calendar, iMessage, WhatsApp, and iPhone-backup previews report the exact event or conversation-document count they would submit. Run this in front of the client before the first real sweep: they see the exact scope of what is about to be read, before it is read |
| `--only <a,b>` | Run only these sources. This is how you rerun one source after fixing it, without redoing the whole sweep |
| `--skip <a,b>` | Run everything except these |
| `--limit <n>` | Cap every source. Useful for a fast demo; everything it touches is reported as an incomplete load, because it is |

Source names are the keys under `corpora` in your manifest, and the obvious short forms work too: `drive`, `mail`, `gcal`, `iphone`. A name that is not in your manifest is refused rather than silently sweeping nothing.

**Reading the report.** The bottom of the output is the part that matters:

```
  totals: 4 loaded, 2 skipped, 2 unavailable, 1 failed, of 9 declared
  943 created, 14 updated, 127 unchanged, 7 conversation document(s) sent
  5 of 9 declared source(s) did not load in this run. Check authenticated inventory for older stored records.
```

If an enabled source failed, was unavailable, or loaded only in part, the
command exits non-zero **after** printing the whole report. A script cannot
mistake an incomplete sweep for success, and a person can still read what did
work. That status describes this run only. It does not prove older stored
records are absent. Deliberately disabled and push-only sources remain stated
skips.

### Every load has a name, and the name is an undo

This applies to all of the above and it is worth knowing before you authorize the first big import.

Every load runs under a name, and the name is how you take it back:

```
node brain.mjs forget <manifest> --source <name>
```

That removes everything that load brought in, and nothing else. Without `--yes` it removes nothing and prints exactly what would go first.

This matters more than it sounds. The import most worth doing is usually the biggest one, and the biggest one is the one people hesitate over, because a first import you cannot reverse is a decision rather than an experiment. It should be an experiment.

`node brain.mjs sources <manifest>` lists every named load with its status and when it last ran.

### Google Calendar

Your brain already holds transcripts and email threads, and until this was built it was **inferring** who works with whom from how often names appear together. Calendar hands that over directly: who met, when, how often, for how long, and with whom.

It rides the Google permission you already grant, so it costs no additional setup on your side beyond a checkbox. Connect it and load it:

```
node brain.mjs connect google --scopes drive,gmail,calendar
node brain.mjs ingest <manifest> --from calendar
```

Later runs are incremental through Google's own sync token, same idea as Gmail's historyId. The token advances only after every event and cancellation is accepted; a failed or refused event is retried from the same Google window rather than silently skipped. A cancelled meeting keeps its original stored text and is marked cancelled in search, readings and answers, so it is not presented as upcoming. No removal review is created. Existing pending Calendar plans become retained observations on normal refresh: explicit deletions are marked cancelled, while other causes stay kept. A failed marker readback keeps the sync position for retry and reports `INGEST_FAILED` with help. By default it reads your primary calendar; more than one calendar, or a shared one, is a manifest setting.

A Calendar dry run reports the exact event count it could preview. If any declared calendar cannot be read, it prints the partial scope and exits nonzero with the reconsent or provider fix. An unread calendar is never presented as an empty one.

**The honest production boundary, same shape as Gmail's:** the connector and the command that runs it have both passed the product test suite against scripted Google responses, including custom source namespaces, resume state, and cancellation targets. Neither has completed a real-calendar production run yet. Treat it as built but not yet production-proven.

Same publishing consideration as the rest of your Google connection: on Workspace it registers inside your own organization and simply works. On a personal gmail.com address the app must be published, or access is revoked every seven days.

### Meetings (Google Meet)

**No connector needed, because Google already writes the transcript where your brain already looks.** Turn on Gemini notes for a Meet call (or take notes yourself and save them), and the transcript lands as a document in your Drive. Drive ingest reads it like anything else. Nothing to connect, nothing to authorize beyond what Drive already has.

If your meetings are on Zoom instead, there is a connector for that — see the Zoom entry below. It needs a paid Zoom seat and about ten minutes of setup, and the same zero-build pattern (save the transcript into Drive) works there too if you would rather not set anything up.

### WhatsApp

**Built as an export, not a live connection.** WhatsApp's own per-chat "Export chat" produces a `.txt` file (choose "without media"). Load the export from its own folder with `brain ingest <manifest> --path <folder> --source <name>`; use one named source per folder. It is detected automatically by its content, not by asking you to say what it is, and loaded as sessionized conversation documents rather than one giant wall of text.

**Also built, and deliberately hard to turn on: live capture.** `brain connect whatsapp <manifest> --accept-risk` pairs this machine with your WhatsApp account as a linked device, the same way WhatsApp Web does, and from then on captures new messages continuously into the brain. It is off unless you ask for it twice: the manifest has to declare `corpora.whatsapp.enabled`, and the command needs `--accept-risk` on top of that. Leave both alone and nothing about your install changes.

**Please review this tradeoff before turning it on.** Pairing joins your account through an unofficial reimplementation of WhatsApp's protocol rather than an official API. WhatsApp treats unofficial clients as a Terms of Service violation and may restrict, temporarily ban, or permanently ban an account that uses one. If keeping the account available matters, the export path above is the safer choice. Separately, the history available at pairing time is only the window your phone chooses to transfer, typically weeks to a few months rather than the full archive. The export path is also how you bring in the full history of an important chat.

**A WhatsApp Business App account does not make this unofficial connector compliant.** Business automation should use Meta's official WhatsApp Business Platform Cloud API. That requires a Meta business setup, a WhatsApp Business Account, and a registered business phone number. The official Business Platform connector is not built into this Brain yet.

**What live capture actually needs, stated plainly:** a Mac, and a daemon binary you build yourself. The capture process is kept alive by a per-user LaunchAgent, and no Windows service or Startup-task supervision is built in this installer — the daemon itself compiles for Windows, so that is a missing installer rather than a missing capability, but nothing here will pretend to install something it cannot keep running. There is also no download-on-connect: how a signed binary should reach a client machine is an open decision, so today you either build it from this checkout (`cd daemons/whatsapp && ./build.sh`) or point the command at a binary you already have with `--daemon`. If it is absent, `brain connect whatsapp` says so and installs nothing.

**How it behaves once running:** a resident daemon holds the connection and writes every message to a local file on your own machine; a separate once-a-minute pass moves them into the brain. So a new message is answerable within about a minute, not instantly. Nothing is stored anywhere except your machine and your own brain, and the daemon itself holds no keys of any kind. Voice notes, images and video are captured as markers only, never transcribed, and a marker with no caption never becomes a document. `brain sources` shows the load, `brain forget --source whatsapp` removes it, and `brain disconnect whatsapp` stops both processes, loads whatever was still waiting, and leaves your phone's link in place for you to end from the phone.

**What has NOT been proven, and you should weigh it:** no part of live capture has ever run against a real WhatsApp account. The drain, the resume-after-interruption behaviour, the install and uninstall, and the wizard's reading of the daemon's output are all tested against fixtures, thoroughly. But a genuine pairing, a genuine history transfer, and a genuine live message have not happened — those need a phone scanning a QR code, and that has not been done yet. Treat live capture as first-run software until someone has done it.

**The one real gotcha, handled rather than ignored:** WhatsApp writes its export date in whatever order your phone's regional setting uses, with no marker saying which. "3/4/26" is March 4th on a US phone and April 3rd on nearly every other phone in the world. This is resolved automatically from the fact that a chat is chronological — every date in the file is checked for a reading that stays in order start to finish — and on the rare export too short or too regular to tell, it is refused rather than guessed, so you never end up with a chat silently misdated by weeks. You would see that refusal named in the ingest skip report if it happens.

### Text messages (Android, and Google Voice)

**Built, as an export, same posture as WhatsApp above.** Two sources:

- **Android:** the SMS Backup & Restore app (free, on the Play Store) exports your whole message history as one `.xml` file, covering every conversation, not just one.
- **Google Voice:** a standard Google Takeout export of your Voice data includes one page per conversation.

Load either export from its own folder with `brain ingest <manifest> --path <folder> --source <name>`; use one named source per folder. It is detected automatically and loaded the same sessionized way WhatsApp is. Unlike WhatsApp, neither format has a locale-dependent date to get wrong: both write an exact, unambiguous timestamp, so there is no disambiguation step here, only correct reading of it.

**iPhone note:** this Android path does not apply to you if you carry an iPhone. With a Mac, your texts arrive through the iMessage connector (see above) — turn on Text Message Forwarding and SMS rides in for free alongside iMessage. Without a Mac, the iPhone backup load below is the way in, and it is history only. There is no live SMS path for an iPhone without a Mac in the loop, and there is not going to be one.

### iMessage (Mac only)

**Built, as live capture on a Mac — and only on a Mac, with no way around that.** Apple only exposes your message history to a local app through `chat.db`, which exists on macOS and nowhere else. If your business runs entirely on Windows, this connector does not help you directly — it needs a Mac physically present and awake to run on, even if the rest of your install is elsewhere. The one thing that does work without a Mac is a **one-time history load from an unencrypted local iPhone backup**, which is a separate thing described below and is a snapshot rather than live capture.

**What `brain connect imessage <manifest>` is designed to do, in order:** verify Full Disk Access by actually reading the database (macOS requires a one-time grant on the exact Node binary; the command prints the precise steps and refuses to install anything until a real read succeeds), run the full history load in the foreground so you see its counts, then install a per-user LaunchAgent that runs a short capture tick about once a minute. The automated suite proves that control flow with fixtures; a reviewed real-database receipt is still pending.

**Capture is scheduler-tick, not instant push.** A new message appears in the brain within about a minute of arriving, when the next tick runs — there is no resident daemon watching the database continuously. A Mac that is asleep or shut does not capture; the next tick after it wakes catches up from exactly where the last one stopped, and `brain sources` reports the staleness honestly in the meantime.

What it captures, and what it does not:

- **Texts, both directions, iMessage and SMS.** SMS conversations arrive in the same database when your iPhone's Text Message Forwarding is on, and are tagged `sms` so they stay distinguishable. Without forwarding, only iMessage traffic exists on the Mac to capture.
- **Conversations are grouped into bounded sessions** (per thread, per day, split on a six-hour quiet gap) — the same shape WhatsApp and SMS exports produce — so a citation points at a conversation, not one floating text.
- **Contact names are not resolved.** People you text appear as their raw phone number or email address, not their Contacts-card name. Your own messages carry your name from the manifest.
- **Who was in the chat.** When your Mac can match a chat, it adds the other participants even if only you wrote. A direct chat shows their number or email address. A group shows up to six members and a count of the rest. Your Mac checks a few older chats after each completed capture. Your saved messages stay intact.
- **Tapbacks, reactions and attachment-only messages are skipped and counted** — the run report says how many — so a thread in the brain is thinner than the same thread on your phone, and that difference is stated rather than hidden.
- **A full run can prove its own history, and says exactly what it proved.** A capture started with `--reset` and no `--limit` walks this Mac's whole message database from its first row to its last, and records that as a completed history sweep. What the claim covers is this Mac's database end to end and nothing wider: messages you deleted, messages that only ever lived on the phone, and attachment-only content sit outside it, which is what the iPhone backup load below is for. Tapbacks and attachment-only rows do not block the claim — they are read, counted and reported — but a row the walk cannot place in time at all does, and that count is named too. **A conversation still in progress is held, not closed early, and the run says so.** Closing it would make the document boundary depend on the minute the sweep ran, so the same messages would land in different documents on the next full run and the earlier tail document would be orphaned. Instead the sweep declares only what it delivered: its date range ends at the newest message inside a closed conversation document, the run report and receipt say how many conversations are still open, and ordinary capture delivers each of those once it has been quiet for six hours or the day turns. Until a full run like that has happened, `brain check` calls every category provisional rather than presenting unproven history as proven.

The load is the named source `imessage`: `brain sources` shows its freshness against the once-a-minute expectation, and `brain forget <manifest> --source imessage` removes every captured conversation. `brain disconnect imessage <manifest>` stops and removes the capture agent, flushes still-open conversations so they remain searchable, and leaves already-captured history in the brain unless you forget it explicitly.

### Zoom

**Built, and not yet run against a real Zoom account.** Every part of it is tested — the webhook's signature checks, the transcript parsing, the setup command, and the handshake between the two — but the tests use fixtures, not Zoom. Nobody has yet pointed this at a live paid Zoom account and watched a real meeting become a document. Treat it as built and unproven rather than proven, and expect the first live run to be the one that finds anything the fixtures could not.

**A paid (Licensed) Zoom seat is required, and that is not a soft requirement.** Zoom's free Basic tier has no cloud recording at all. No cloud recording means no transcript, which means there is nothing here to read. `brain connect zoom <manifest>` checks the plan while it runs and refuses to connect a Basic account, so you find out during setup rather than after the first call you wanted read. That check needs one extra read-only permission; if you leave it off, the command says the plan could not be confirmed instead of assuming it is fine.

**How it works.** You create a Server-to-Server OAuth app in **your own** Zoom account and copy four values it shows you. `brain connect zoom` checks them against Zoom for real, writes them as secrets on **your own** Cloudflare worker, then runs Zoom's own validation challenge against your worker to prove the endpoint will pass before you paste its URL into Zoom. After that, Zoom notifies your worker each time a recording's transcript is ready, and your worker fetches that one transcript and stores it. We hold none of it: not the Zoom app, not the four credentials, not the recordings.

**What lands, and what does not:**

- **Automatic delivery plus a bounded recent recovery window.** New transcript
  events arrive through the webhook. Scheduled reconciliation also checks a
  recent 30-day window, then keeps a two-day overlap so a missed webhook does
  not become silent loss. This is not a complete historical backfill. To bring
  in older calls, use the manual path below.
- **Cloud recording with audio transcript must be on** in your Zoom recording settings, for the meetings you want read. A meeting that was not cloud recorded produces nothing, and a recording with transcription turned off produces nothing.
- **The transcript only.** Not the audio, not the video, not a summary, and no analysis of the call. One meeting becomes one searchable document.
- **Speaker labels come from Zoom**, so people appear under whatever display name they joined with.
- **It arrives when Zoom says it is ready**, which is typically several minutes after the call ends and can be longer for a long meeting. This is Zoom's own transcription lag, not a delay we add.
- **Nothing about who attended.** Participant lists are a different Zoom permission and are not requested.

The load is the named source `zoom`, so `brain sources` shows it and `brain forget <manifest> --source zoom` removes every transcript it loaded. `brain disconnect zoom <manifest>` deletes the four secrets from your worker, which makes the webhook refuse every further delivery; removing the subscription inside your Zoom app is yours to do, and the command tells you where.

**The zero-build alternative is the way to load old calls, and it now actually works.** Save a recording's transcript, such as the `.vtt` file Zoom writes, an `.srt`, or an Otter export. Load the export from its own folder with `brain ingest <manifest> --path <folder> --source <name>`; use one named source per folder. It is read as a speaker-tagged transcript like any other document, exactly the way Google Meet's own Gemini notes already do with no setup at all.

Being honest about the history here: until this version there was no `.vtt` reader, so a transcript dropped in a folder was silently skipped for having no extractor, and this paragraph described something that did not happen. It reads them now, through the same converter the live Zoom connector uses.

### iPhone messages without a Mac, from a local backup (Windows or macOS)

**Built, as a one-time history load. It is a snapshot, not a connection.** This reads an **unencrypted** local iPhone backup — the kind Finder on a Mac or the Apple Devices app on Windows makes when you plug the phone in — and loads the iMessage and SMS history that backup contains.

**Say this part out loud before anything else:** nothing new arrives after the load. A message sent one minute after that backup was taken is not in it. Bringing history forward means taking a fresh backup and running the load again. Only the Mac connector above keeps up with an ongoing conversation, and that needs a Mac. This exists so that a business with no Mac still gets its message history in on install day, which is otherwise unreachable.

**How to run it:**

```
brain ingest <manifest> --from iphone-backup                 # find the backup automatically
brain ingest <manifest> --from iphone-backup --backup <path> # or name the folder
brain ingest <manifest> --from iphone-backup --dry-run       # count first, send nothing
```

With no `--backup`, it looks in the usual place for your operating system — `Library/Application Support/MobileSync/Backup` on a Mac; on Windows, classic iTunes' `%APPDATA%\Apple Computer\MobileSync\Backup`, the Apple Devices app's folder under your user profile, and the Microsoft Store build of iTunes' package cache. If it finds two backups it stops and asks which one, rather than picking for you.

**The encrypted-backup catch, which will affect some of you.** If the backup is encrypted, Apple encrypts its file index too, and this loader does not decrypt backups. It detects that and tells you the exact steps to make an unencrypted one, along with the two things worth knowing first: an unencrypted backup is readable by anything else running on that computer (so make it, load it, delete it, and switch encryption back on), and health data and saved passwords only ride along in an encrypted backup.

**What it loads:**

- **iMessage and SMS, both directions**, tagged `imessage` or `sms` from the conversation's own service, exactly as the Mac connector tags them.
- **Conversations grouped into bounded sessions**, per thread, per day, split on a six-hour quiet gap — the same shape WhatsApp, SMS and iMessage produce, so a citation points at a conversation rather than one floating text.
- **The same documents the Mac connector would produce.** The extraction is literally the Mac connector's own code, so loading a conversation from a backup and later capturing it live on a Mac lands as the same document, recognised as unchanged rather than duplicated. Running the same backup twice is safe for the same reason.

**What it does not:**

- **Contact names are not resolved.** People appear as their raw phone number or email address, not their Contacts-card name. Your own messages carry your name from the manifest.
- **Tapbacks, reactions and attachment-only messages are skipped and counted** — the run report says how many — so a thread in the brain is thinner than the same thread on your phone, and that difference is stated rather than hidden.
- **Attachments themselves are not read.** Only message text.
- **It does not decrypt anything**, and it does not read a pre-iOS 10 backup (those index files differently). Both are refused by name rather than failing obscurely.

The load is the named source `iphone-backup` (or whatever you pass to `--source`, if you would rather name it by date). `brain forget <manifest> --source iphone-backup` removes every conversation it loaded and nothing else. `brain sources` lists it as its own kind, so a finished snapshot is never presented as live capture that has gone stale.

**The honest boundary:** this has been proven end to end against a synthetic backup built in the test suite — the file index, the property lists, the write-ahead-log sidecar, the encrypted refusal and the message extraction all have tests. It has **not** yet been run against a backup Apple itself wrote, and it has not been run on a real Windows machine; the Windows path handling is proven by construction rather than by a Windows run. Expect the first real backup to surface something, and tell me what it says rather than working around it.

### A watched folder on your own machine

**Built. The load runs anywhere; the owned daily schedule runs on Windows and macOS.**

Several parts of this document tell you to drop a file into "a folder you already ingest": a WhatsApp export, an SMS backup, a Google Voice takeout, a saved meeting transcript, a mail archive. That sentence used to be true only if the folder happened to live inside Google Drive, because Drive was the only source that refreshed itself. Anywhere else, "already ingest" quietly meant "remember to run a command by hand, forever" — and the day you stop, your brain stops matching your world while still answering confidently from what it has.

So you can now name one folder and have it reload itself:

```json
"corpora": {
  "local_folder": { "enabled": true, "path": "/Users/you/Brain Dropbox", "source": "documents" }
},
"operations": { "folder_ingest_cron": "0 * * * *" }
```

```
brain schedule <manifest> --install --folder    install it (macOS)
brain schedule <manifest> --folder              is it installed, did the last run work
brain schedule <manifest> --remove --folder     remove it, keep its logs
```

**What each run does:**

- **A file you added since last time is loaded.**
- **A file you edited is reloaded**, and only that file. Sameness is judged by the file's contents, not its timestamp, so a sync or a backup restore touching every file does not cause a re-index of everything.
- **A file you did not touch costs one read** and is not sent again.
- **A file you deleted is removed from your brain.** That is what makes the folder a mirror of your intent rather than a pile that only ever grows. Removals are counted and capped: a run that would remove more than 100 documents, or more than a tenth of what that source loaded, stops and asks you first, printing counts and an approval code but never a filename. A cloud folder that failed to sync looks exactly like you deleting everything in it, and that difference is worth one deliberate confirmation.
- **An interrupted run resumes.** Progress is saved continuously, so a closed lid costs one file, not the whole pass.

**The honest limits:**

- **The existing faster folder schedule needs macOS**, because it is a per-source LaunchAgent. The manifest-wide daily task can own the same folder on Windows or macOS without duplicating that faster job. On Linux the same load is manual: `brain ingest <manifest> --path <folder> --source documents`.
- **It is hourly by default**, not instant. It is a place to drop exports, not a live feed.
- **The path must be absolute.** A scheduled job does not run from your shell, so a relative path would point somewhere neither of us intended.
- **The folder must exist when you install the schedule.** Pointing at a folder that is not there would load nothing and report success forever, so it is refused at install time instead.
- **`_Private` prefixes still apply**, exactly as everywhere else.

The load is the named source you chose, so `brain sources` shows it and `brain forget <manifest> --source documents` removes exactly what it loaded.

### Brain Feeds landing folders

Brain Feeds are separate from the watched-folder mirror above. They are safe
landing inboxes for owner-chosen files and transcripts. They are append-only:
moving a source file away does not remove the document already in the Brain.

```text
brain folder <manifest> add --path <absolute> --source <name>
brain folder <manifest> remove --source <name>
brain folder <manifest> create-feeds
brain folder <manifest> status
```

`create-feeds` makes empty `Brain Feeds/Client files` and
`Brain Feeds/Transcripts` folders under the local home and records the sources
`client_files` and `transcripts`. It does not move or classify any existing
material. `corpora.upload.exclude` accepts folder names or globs. A matched
subtree and an empty placeholder are both counted and skipped without becoming
deletion evidence. The same enabled manifest entries are ordinary `upload`
legs in `brain load`, so a manifest-derived daily runner does not need a second
folder list.

Use `brain folder <manifest> remove --source <name>` to stop one feed. Documents
already in your Brain stay and nothing on disk is deleted. Other feeds and the
watched folder stay unchanged. Upload settings, including the enabled flag,
stay unchanged even when the last feed is removed. An enabled upload block with
no roots reports that it has no folder to read. If daily refresh is on, run
`brain daily on <manifest>` to rebuild its approved job after removal.

---

## Additional export paths and field-gated providers

Named plainly, with what it would actually take, so you can plan around it rather than wait for it.

### Slack

**Built behind a field gate.** OAuth, channel and direct-conversation history,
threads, scheduling, rate-limit retry, and partial deletion reporting pass the
scripted provider harness. No real workspace has completed acceptance. Use an
approved export or watched folder until the client's own workspace passes that
gate.

### Microsoft 365, Outlook, Calendar, SharePoint, OneDrive

**Built behind a field gate.** OAuth, immutable Outlook message and event
identifiers, independent delta sync, a rolling 30-day-past and 90-day-future
calendar view, OneDrive and SharePoint extraction, tombstones, scheduling, and
disconnect are scripted-provider tested. The connector requests delegated
`Calendars.Read`, not a calendar write scope. A Microsoft connection created
before this addition must run `brain connect microsoft <manifest>` again and
approve the updated read-only consent screen because refresh cannot add a
scope. A verified same-account re-consent preserves the existing mail and drive
cursors; a different or unprovable account is refused before replacement.
Calendar events then use immutable Graph IDs. Any earlier mutable-ID calendar
cursor takes one guarded baseline migration while mail and drive remain on
their exact saved cursors. No real Entra tenant has completed acceptance, and
tenant consent may still require the client's Microsoft 365 administrator.

For a verified handover from exported mail digests, the optional manifest
`corpora.microsoft.mail_start_at` is the inclusive UTC start of unexported mail.
The first load and every later delta exclude earlier mail; old digests and
citations remain in place. Mail removals are retained for separate approval.
The boundary is visible in `brain sources`. Verify actually loaded coverage
and export timezone before setting it; a dated filename is insufficient.
This does not reconcile old calendar digests or prove real-tenant acceptance.

### Notion

**Built behind a field gate.** OAuth, page search, properties, recursive block
reads, trash reporting, scheduling, and disconnect pass scripted provider
tests. No real workspace has completed acceptance. The setup must still prove
which pages the owner shared with the integration so partial workspace access
is visible.

### QuickBooks

**Built behind a field gate.** Sandbox OAuth, company binding, rotating refresh,
paginated read-only snapshots, scheduling, and disconnect are wired. No Intuit
sandbox company has completed the acceptance run.

### HubSpot and other CRMs

**HubSpot is built behind a field gate.** OAuth, contacts, companies, deals,
archived records, scheduling, retry, and disconnect pass scripted provider
tests. No real portal has completed acceptance. Other CRM vendors still need a
reviewed export or a separate connector contract.

### Dropbox, Box, Airtable

**Dropbox is built behind a field gate.** User-linked read-only OAuth, automatic home/team-space folder resolution, masked local-cursor receipts, bounded file extraction,
cursor resume, tombstones, baseline reconciliation, scheduling, and disconnect
have scripted provider coverage. A member-home live receipt was supplied with this candidate; team-space live acceptance and the complete seeded gate remain required.

**Box has no native connector.** Use a reviewed export or a locally synced Box
folder through the watched-folder path. The source-status page must show that
this is a folder fallback and that freshness depends on both Box sync and the
Brain schedule.

**Airtable has no native connector.** Use a reviewed export. Its table meaning
also needs an explicit mapping before the Brain can treat fields as business
facts.

### Facebook Messenger

**Built as a credential-free export path, not as a live connection.** In Meta's
Download Your Information flow, select Messages and JSON. Load the exported
`message_*.json` files from their own folder with `brain ingest <manifest>
--path <folder> --source <name>`; use one named source per folder. Each
thread becomes bounded conversation documents through the same sessionizer as
iMessage, SMS, and WhatsApp. Exact epoch-millisecond timestamps are preserved,
newest-first exports are reordered chronologically, duplicate same-time messages
remain distinct, and the export-file family is retained for reconciliation and
deletion.

Attachment-only, unsent/unavailable, malformed, and empty records are counted
separately rather than becoming fake message text. The parser repairs Meta's
known legacy UTF-8 mojibake only when the repair is lossless. It has fixture and
common-ingestion proof, but no current real Facebook export has been accepted.
There is no scraping, cookie capture, developer app, or live Messenger API.

---

## What I will not build

Not "not yet". Not planned.

**Unreviewed permission models.** The product now has exact-document grants and
entity-scoped owner retrieval. New documents are owner-only by default, and a
scoped user sees only explicitly granted documents. That does not authorize an
ad hoc role hierarchy, folder inheritance, or a connector-specific permission
model. Any request beyond the reviewed exact-document and entity boundaries
needs a separate security contract rather than a manifest toggle.

**Developer tools** (issue trackers, support desks, engineering dashboards). Almost nobody in this business segment runs on them, and building for a customer who does not exist is how a product gets slower for the ones who do.

---

## The two options for anything not on the built list

1. **Export it into Drive.** Whatever you can get out as a document, PDF, or spreadsheet gets read like anything else. Unglamorous, immediate, and it covers more cases than people expect.
2. **Push it in directly.** If your system has an export or an API, its contents can be sent straight into your brain. This is a quoted piece of work, and I will tell you the cost before starting rather than after.

---

## How to read this page in six months

I will keep this table current, but status never replaces the proof boundary. If something moves from "not built" to "built", runnable product code and its named automated gate exist. It moves to production-proven only after the exact real-boundary test has a reviewed receipt.

If you are ever unsure whether a source is connected, do not consult this page. Ask your own brain what it holds:

```
node brain.mjs sources <manifest>
```

The owner list shows source names and any positive readable-record counts.
For the technician table, add `--diagnostics`.

One line per source with the actual concise columns: `name`, `kind`, `zone`,
`physical`, `readable`, and `freshness`. The stored and readable counts come
from records in the Brain. Refresh status describes the connector's activity.
A failed refresh can leave earlier text available to search. Confirm exact
files, history coverage, and search results with their own evidence.

For the detailed receipt and coverage evidence, use the machine-readable form:

```
node brain.mjs sources <manifest> --json
```

Require source-inventory `contract_version: 3`, `kind: source_inventory`,
`complete: true`, `truncated: false`, `cursor: null`, and `returned` equal to
`total`. Each row exposes only the reviewed fields: `source_id` and `name`,
`kind`, `registered`, `zone`, `connector`, `configuration`, `storage`,
`readability`, `provenance`, `recovery_plan`, `receipt`, `last_failure`, and
`freshness`. Use `receipt.logical_matches_reported` with
`storage.logical_documents` for registry-versus-D1 drift, and use the receipt
and `freshness.coverage` fields for run and history claims. Do not reconstruct
those claims from the concise terminal columns.

## Microsoft cloud Outlook (offline candidate)

`brain connect microsoft --cloud <manifest> --dry-run` plans an owner-owned
single-tenant Entra app without credentials or network. Omit `--dry-run` for owner
device-code setup, Worker secret custody and the admin-consent link. Access >
Microsoft then uses the owner's passkey session and PKCE to connect and enroll
sources `outlook` and `outlook-calendar` (kind `microsoft`). Mail and calendar have
independent bounded daily delta cursors and canonical D1/outbox commits. Calendar
uses delegated Calendars.Read for the default calendar, 30 days back and 90 days
ahead. Cancellations retain prior text with explicit provider status. Older mail-only
grants show a plain calendar reconnect line; mail remains available. Attachments
are metadata only. Connected does not certify complete mailbox or calendar history;
OneDrive, SharePoint, shared calendars and older-source reconciliation remain outside
this slice. Revocation and
claims challenges require Reconnect Microsoft. See [Microsoft cloud connection](../docs/microsoft-cloud-connect.md). Defaults remain off; live acceptance is pending.
