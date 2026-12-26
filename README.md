# Your own brain

A private brain that answers questions from **your own documents**, with
citations, and that tells you plainly when your documents do not contain the
answer.

It lives entirely inside your own Cloudflare account. Your files, your search
index, your keys. Claude Code is included in the owner setup commitment, and
Codex remains an optional second client. The installer connects the Brain to
whichever supported clients are present without placing a key in their config.

---

## Install it

This package identifies itself as brain-installer 0.4.84. Its version alone does
not establish whether it is approved for installation. Before installing or
updating, use the current guided page at https://financialbrain.ai/install and
match the exact approved package version, byte count and SHA-256. If the page
is on hold, identifies a different package, or the required review is missing,
stop before changing anything.

A supervised kit, a development checkout and a public release are different
artifacts. Use only the artifact approved for the current supervised plan.
Earlier candidate records remain historical evidence for their exact bytes;
they do not authorize installation of this package. Maintainers must consult
the release evidence and unresolved gates for this exact package before
approving it for an owner.

The guided install path is at `financialbrain.ai/install`. It uses one immutable
release asset and installs into a folder owned by your user account, so it needs
no Git, `sudo`, or administrator access.

Before running the install command, use a normal terminal as your current user,
not `sudo`, root, or Run as administrator. The computer needs Node.js 22.16.0 or
newer and at least 2 GiB free on the drive that holds the per-user install. On
Windows that is the `LOCALAPPDATA` drive.

Before the first `brain tools` run, explain that it is a local setup action,
not a read-only check. It verifies those prerequisites, installs or updates the
reviewed Financial Brain technician skill, and may write local bootstrap status
and may update the current user's PATH to include the Brain CLI folder. Ask the
owner
to approve those local changes before running it.
Optimize never runs `brain tools`; it uses the non-writing machine-continuity,
MCP discovery, and configuration checks instead.

Get the exact install command and package fingerprint from the current approved
guide. This README does not supply a standalone bootstrap command. Do not use
an example release URL, a package version alone, or a command copied from a
candidate record as installation approval.

On Mac or Linux, use the approved guide's normal current-user terminal flow.
For Windows installs using a separate window, Claude follows the guide's
native package-identity check and tiny LOCALAPPDATA physical-path probe before
the install command runs. If the window is packaged, redirected or cannot
be verified, stop before installing anything. Do not use Run as administrator
or bypass Windows security controls. Preserve any partial-install checkpoint
for review.

For Windows updates, Claude starts from the update page's Windows step. The
reviewed helper starts the update through Task Scheduler at least privilege.
If Task Scheduler refuses, the helper uses WMI to start the same worker in the
owner's session. The worker verifies its package identity and the physical
tools path before npm runs. It can continue after Claude closes.
An interrupted install stages again in a fresh folder.
Once the verified tools are installed, the same approved release resumes the
Brain update. The in-app update verifies the daily task and the existing
installer-owned Claude Code connection. Claude can check those bindings
without reinstalling a completed update. If a check stops, Claude reports the
support code and preserves the saved update.

The full command path below is deliberate. It keeps working after Terminal is
closed, without `sudo`, administrator access, or a shell-profile change.

In setup, enter the code shown in your terminal on Cloudflare's approval page
and click Allow. Wrangler saves this Brain's named local profile. Setup shows
the approval window and replaces an expired code automatically, up to three
codes total. Setup names the only visible account or asks you to choose by
number. Confirm Workers Paid for that account. Setup checks its Cloudflare
permissions before reserving an address or creating anything.
Technicians can explicitly select the existing recovery path with
`brain setup <manifest> --cloudflare-token`. The
recovery-only token is a separate, account-scoped API token from the Cloudflare
dashboard with the minimum reviewed scope: Workers Scripts Edit, D1 Edit,
Vectorize Edit, and Workers AI Read. Give it an expiry of about one year. On a
Mac, the installer offers to keep the key in the login Keychain; other platforms
keep no copy in this release. When a copy exists, updates, deploys, and
verification reuse that account-bound key without asking the owner to enter it
again. Only an explicit recovery choice asks before using a saved key; it names
the exact credential location and account and warns that the key may be old or
revoked. The owner can decline it and choose a different key through the hidden
prompt. It never belongs in chat or a command argument.

Mac or Linux:

```bash
"$HOME/.financial-brain/bin/brain" whatsnew
"$HOME/.financial-brain/bin/brain" doctor
```

Windows PowerShell:

```powershell
& "$env:LOCALAPPDATA\FinancialBrain\brain.cmd" whatsnew
& "$env:LOCALAPPDATA\FinancialBrain\brain.cmd" doctor
```

---

## Set it up

Want to see the owner experience before connecting anything? From a source
checkout, run `npm run rehearse:onboarding`. It opens the real owner-workspace
bundle with synthetic data and an unmistakable local-only banner. No account,
credential, manifest, or deployment is used.

On Windows, use the sealed ZIP and matching `release.json` from
[the Windows onboarding rehearsal](onboarding/11-windows-onboarding-rehearsal.md)
instead of sending a repository link, bare SHA, guide, or script. The sealed
instructions have Claude Code obtain the exact reviewed checkout and use its
checked-in launcher. The launcher verifies the recorded SHA, clean repository
root, non-administrator PowerShell, Node.js 22.16.0+, and the carried non-secret
`identity_scheme` plus `expected_runtime_sha256`, then starts Node directly.
That synthetic route preserves the sealed update identity but does not observe
an installed runtime or run update preview.
The first run may download one additional small set of public frontend packages
and can be quiet for several minutes.

The bounded headless contract is
`npm run rehearse:onboarding -- --smoke --no-open`. It builds the same bundle,
starts only loopback services, verifies the guide, app shell, and synthetic
owner API, then exits with a stable sanitized result. It does not test automatic
browser opening or replace a physical Windows owner rehearsal.

Want to see how recovery behaves before install day? Run
`npm run rehearse:hiccups` from the source checkout. It safely interrupts
synthetic setup, folder, connector, migration, search, owner-action, access, and
technician scenarios. The final receipt separates automatic proof from the
remaining live Cloudflare, provider, and physical-device checks.

The package contains five internal, fixed-campaign entry points for the held
v0.4.8 recovery proof. They are not customer install or update commands:

1. `brain-v048-disposable-keychain-prep help` covers K0. Its local preview and
   exact-approved execute prepare four campaign-only Keychain values before any
   provider call. An interrupted K0 has a separately previewed and approved
   reset. It never touches the shared Cloudflare token.
2. `brain-v048-disposable-deploy help` covers A1 through A4. Source and target
   provisioning and deployment keep separate approvals and ambiguity journals.
   Preview has no network or write capability. Preflight uses bounded
   Cloudflare GETs and writes one owner-private receipt.
3. `brain-v048-disposable-target-eval preview|execute` is the aggregate A12
   lane after recovery promotes the exact active target. It changes neither
   corpus nor provider state, although its private questions may create
   ordinary aggregate usage records. Its fixed receipt is retained for
   teardown.
4. `brain-v048-disposable-teardown help` covers the separate A13/A14 source and
   A15/A16 target ceremonies. Each role removes only its named disposable
   Worker, Vectorize index, and D1 database, in that order, after fresh
   deletion-state proof.
5. `brain-v048-disposable-closeout help` exposes the held A17 review surface.
   A17 is implemented offline and locally fixture-tested, but remains held,
   unfielded, and uncertified. It has no field or live proof and grants no
   release authority. Any execution still requires separately accepted exact
   retained-evidence, four campaign-only Keychain deletion, and shared-token
   preservation gates.

The matching recovery drill stores its D1 export as an encrypted provenance
artifact. Before it promotes the reviewed active Worker, it requires the exact
D1 vector-ID set to equal the provider's complete Vectorize ID set, the
provider's processed mutation watermark to equal the Worker's verified barrier,
and a durable promotion-intent receipt. These paths remain held and
**not field-proven** until the exact disposable campaign passes. They do not
authorize a provider call, release, customer action, or public change.

For an install day, first select one explicit setup intent: `first_brain`,
`existing_this_computer`, `existing_new_computer`, `resume_interrupted`, or
`unsure`. Never infer `first_brain` from a missing file. `brain technician
<manifest> --intent <choice>` prints the eight-step read-only plan. Add `--json`
when a local coding agent is guiding the session. Keep the same explicit intent
on every emitted technician command. Run one
reviewed step at a time with `--run tools`, `cloudflare`, `smoke`, `google`, `zoom`,
`imap`, `passkey`, or `verify`. The owner still handles login, 2FA, OAuth consent,
and the physical passkey gesture. For the supported Google, Zoom, and IMAP
steps, tokens and app secrets go only into hidden terminal prompts or provider
pages. On Windows the Google step reads the Client ID and Client secret from
the clipboard inside the installer instead of a typed prompt, never prints
them, and clears the clipboard before Google's consent page opens. The Windows
path refuses the Zoom and IMAP credential ceremonies until its secure
secret-entry bridge is physically proven. Its first owner source is
one explicitly approved local folder, previewed first and loaded manually.

**Bank connections are not part of ordinary onboarding yet.** They are still
being tested. You did nothing wrong, and there is no bank password,
verification code, Plaid setup key, or SimpleFIN Setup Token to enter here. Ordinary onboarding leaves
bank connections off and the technician will never ask you to paste those
values into chat or a normal command. If this Brain is an already approved
pilot and its manifest enables a bank feed, setup, update, and deploy make sure
the Worker's independent bank wrapping key exists. They create it only when its
secret name is missing, verify the name afterward, and never print, replace, or
derive it from another key. Provider setup remains a separate owner step, but
there is no wrapping-key command for the owner to run. Existing provider setup
is left unchanged. Missing Plaid provider credentials are entered only through
the separately reviewed `brain connect bank` owner flow. An approved SimpleFIN
pilot creates its one-time Setup Token in SimpleFIN Bridge and pastes it only
into the owner-authenticated page on that Brain. The resulting Access URL stays
encrypted in the owner's Worker and is never returned to the installer.

The complete guide is
[onboarding/09-technician-setup-and-rehearsal.md](onboarding/09-technician-setup-and-rehearsal.md).
Claude Code explains each provider, purpose, minimum permission, and next
owner action before anything opens. When browser control is available, it can
handle official-page navigation and non-secret fields. The owner takes over
only for sign-in, 2FA, credential reveal or entry, consent, billing, and the
secure passkey window.

Setup front-loads five prerequisites. After the owner approves the disclosed
local changes, `brain tools` checks the machine and tells you one clear fix for
anything missing. The Cloudflare sign-in can verify the
exact account and product access, but its narrow permission cannot read billing
status. After sign-in verifies the account, setup opens that exact account's
plan page. The owner confirms **Workers and Pages, Plans: Paid** before setup
creates any resource. The same stop applies when setup resumes a prepared
manifest or uses an approved recovery or automation path.

1. **Node.js 22.16.0 or newer.** This runs the Brain CLI and pinned Wrangler.
2. **At least 2 GiB free on the actual install drive.** On Windows the supported
   per-user target is on the `LOCALAPPDATA` drive.
3. **A normal current-user terminal.** Do not use `sudo`, root, or Run as
   administrator. This keeps every local file owned by the person using it.
4. **Claude Code and an eligible Claude account.** Install the current native
   CLI from Anthropic, sign in with `claude auth login`, then run `brain tools`.
   The command proves the version, sign-in, Anthropic installation doctor, and
   pinned Wrangler 4. It also installs and reads back the personal
   `/financial-brain-technician` skill. Open Claude Code, type `/skills` to
   confirm it appears, then type `/financial-brain-technician` whenever you want
   the reviewed install, connector, recovery, or handoff guide. Claude Code's
   normal approval prompts stay enabled.
5. **A Cloudflare account on the Workers Paid plan.** 5 USD a month minimum.
   Cloudflare now lets Free accounts create the meaning-search index, but Free
   has prototype-scale vector, daily database-write, and Worker CPU limits. Paid
   is the supported production baseline so a real corpus does not hard-stop.
Written answers use Cloudflare Workers AI through the same account. There is no
second AI-provider account or API key to create.

Then run the command for your computer. Setup creates the `Financial Brain`
folder if it does not exist and remembers this manifest location for updates.

Mac or Linux:

```bash
"$HOME/.financial-brain/bin/brain" setup "$HOME/Financial Brain/brain.manifest.json"
```

Windows PowerShell:

```powershell
& "$env:LOCALAPPDATA\FinancialBrain\brain.cmd" setup "$HOME\Financial Brain\brain.manifest.json"
```

It asks a few short questions, including whether paid OCR should read scanned
PDF pages, and does everything else itself: creates the
database and search index in your account, deploys the worker, generates and
saves your key, checks it is alive, and connects the brain to Claude Code plus
an installed Codex client. Successful Claude wiring writes an owner-only
`CLAUDE.md` beside the manifest; successful Codex wiring may create
`AGENTS.md` in the same folder. Explain both local writes before setup approval.
These guides contain answer rules, owner-approved account labels, and the exact
Brain CLI and manifest paths. They do not grant whole-disk access, permission bypass, or
unapproved Cloudflare changes. On macOS a standard setup declares and verifies a login-Keychain
item before generating the key. Windows stores only DPAPI CurrentUser
ciphertext; Linux uses an owner-only adjacent file. An existing legacy Mac
`.brain-admin-key` remains authoritative instead of being silently moved.

The local Claude Code and Codex connection uses **Owner assistant** access. It
can answer from the Brain, add or correct durable information when the owner
asks, check that the connection is working, and review the Owner Financial Map.
It may create a bounded, non-authoritative starting-map preview after an owner interview.
It cannot activate that map, delete records, or change who has access. Setup
verifies that the expected tools are actually present,
so a silently read-only owner connection is a failed setup, not a success.
Keep the AI client's normal approval prompt enabled. Every `brain_remember`
write is advertised as a data-changing action so a compatible client can give
the owner the final click.
The owner remains the administrator of their Brain. Deletion and access
changes stay in explicit owner controls instead of becoming silent chat tools.

Optimize asks at most one owner question per response. An installed-Brain
discovery choice uses that same response budget. Within the audit, a material
evidence conflict comes first, then a pending whole-source zoning choice, then
the optional opening goal; a pending conflict or zoning choice skips the goal.
When records cannot support a zone recommendation, Optimize states the
whole-source choices and consequences and lets the owner choose instead of
guessing. Routine Optimize compares actual records, receipts, and provenance;
it does not run Golden Questions or a known-answer exercise by default.

The Owner Financial Map is the denominator for later financial-completeness
work. Immediately after that opening decision, whether the goal was asked or
skipped, Optimize reads whether the map is current, stale, or not established
and reports its unresolved gaps.
Before the private read, it explains that no map snapshot will be sent, nothing
will change, and the assistant may still show an approval prompt for the read.
Before any financial-completeness conclusion, it offers an optional guided,
session-only interview, one short question at a time. It does not start the
interview automatically. If the owner declines, completeness remains unproven.
Structured records remain possible mentions until the owner confirms the
intended scope. The interview submits nothing and changes nothing. Optimize ends before a
separately explained and approved preview may write one expiring,
non-authoritative review copy. The owner can add expected entities and accounts
that do not yet have ledger rows. Each entity-year separately records filing
units, required returns and forms, K-1 roles, books, payroll, and expected
sources. Activation is another separate owner decision and explained
fresh-passkey ceremony bound to that exact map and prior head. It never changes
ledger, source, tax, books, payroll, or account records.

### Repair a missing local assistant handoff

An Optimize audit stays read-only, including on a new computer. After the
report, the owner may select only the missing or stale local pieces they want
repaired. Preview them first:

```bash
brain assistant-repair ./brain.manifest.json --only technician-skill,claude-code-mcp,codex-mcp
```

The preview names every exact file or setting that would change, preserves
custom and disabled entries, and prints one state-bound plan ID. After the owner
approves that complete write set, run the exact apply command shown in the
preview. One approval covers the selected bundle. The command snapshots every
write destination before its first write, reads back each item exactly, and restores
the entire selected write set in reverse order if any item fails. The command
cannot replace the CLI and cannot change Brain records, sources, providers,
access, zones, passkeys, devices, or cloud resources. A CLI install or update
remains a separate release-controlled action.

### Audit a new computer before continuing a sync

Run the continuity audit before reconnecting sources or installing unattended
refresh on a replacement computer:

```bash
brain machine-continuity ./brain.manifest.json --json
```

It checks the exact local manifest and current package entrypoint, the saved owner
credential, connector credential readability, local source folders, supported
schedulers, source checkpoints, the technician skill, and the exact Claude
Code and Codex MCP configuration and protocol discovery. It may reuse the
Brain's authenticated read-only D1 source inventory, but it never opens a
browser, prompts, refreshes a provider, reads Cloudflare's control plane, or
changes anything.

The JSON contains only `ready`, `missing`, `unproven`, and `inapplicable`
statuses plus the smallest safe next step. It contains no customer name,
domain, source name, path, account or resource ID, credential, provider
identity, or cursor value. Today the D1 inventory deliberately masks cursor
values and does not echo Cloudflare resource IDs. Legacy local checkpoints also
do not carry a manifest binding. Local self-inspection cannot prove that its own
CLI bytes are the current authentic public release; that requires an
independently resolved release target and artifact receipt. The audit reports
all of those comparisons as `unproven`; it does not call matching source counts
or a self-declared version proof that a new computer can resume safely.

### Audit source receipts and plan provenance recovery

Optimize can read the Brain's own D1 source receipts without asking the owner
to sign in to Cloudflare or expose an admin key:

```bash
brain sources ./brain.manifest.json --json
```

The CLI resolves this Brain's existing owner credential from its reviewed
manifest and operating-system store, sends it only to the saved HTTPS Brain
domain, and returns one stable, complete source snapshot. It reports registered
source identity, a safe connector/provider label, zone, masked scope and cursor
receipts, first and last ingest evidence, complete-history-through, physical
and logical document counts, readable and unreadable counts, extraction method,
OCR state, derivation lineage, exact missing provenance fields, and the latest
validated Gmail failure receipt when one exists. That receipt is limited to a
closed operation category, HTTP status, canonical provider reason, aggregate
checkpoint counts, and cursor-preservation state. It never returns a provider
message, raw sync cursor or cursor value, configured root values, document
title, URI, provider id, document id, path, content, or secret. It does not infer
an entity, owner, tax year, or whether an empty document was a scan.
This is source-inventory contract v3. Inventory and recovery cursors are bound
to that version; a v2 response or cursor is refused instead of being
misinterpreted.

To inspect the exact records behind the recovery counts, request one bounded
preview page:

```bash
brain sources ./brain.manifest.json --json --recovery
brain sources ./brain.manifest.json --json --recovery --source drive
```

Each candidate has a stable opaque digest, closed reason codes, and only the
stored text and provenance state needed to plan a repair. Use the returned
`--cursor` value to request the next page. A changed corpus invalidates the
cursor instead of mixing two snapshots. Recovery mode does not run OCR,
reingest, repair, or any other write. A later write requires a separately
reviewed and approved repair path.

For one source that has recovery candidates, inspect the legacy recovery plan:

```bash
brain provenance-repair ./brain.manifest.json --source drive
```

The preview is read-only. It checks that the exact source is one
manifest-declared local folder, Drive, Gmail, or Calendar source; that this
computer can still read the required source and saved credential; and that no
supported local scheduler can race the rewalk. Its plan ID binds the manifest,
selected source/configuration and exact saved credential identity, complete
source inventory, exact opaque candidate set and reasons, reset/no-limit mode,
and OCR policy. Worker snapshot
timestamps are shown as observations but do not make an otherwise unchanged
plan stale.

Schema 1 is inventory-only and always reports `can_apply: false`. It has no
durable candidate-resolution ledger, so a candidate disappearing after a
rewalk could mean repair, deletion, replacement, refusal, or skip. The CLI
therefore prints no apply command. Any legacy `--apply` invocation stops before
reading the manifest, credentials, remote state, or source, and changes
nothing.

Migration 0042 adds a separate foundation for direct evidence about one to ten
explicit local-upload originals. A private admin route can seal raw
source-relative locators into stable opaque IDs, append a closed observation
outcome, and later revalidate that observation against the exact stored
document family. Schema 42 accepts only gaps, failures, and adjudicated
exclusions; accepted repair remains blocked. Raw locators are neither copied
into the observation ledger nor returned by that route.
Read-only local assessment disables OCR and does no filename or
content-similarity matching. This bounded contract is not a whole-source
enumeration, is not connected to the legacy repair CLI, and does not itself
authorize OCR, reingest, deletion, or repair.

Migration 0043 makes the missing raw-original binding representable without
enabling repair. The full-admin-authorized local ingest path attaches a private
hash and byte count from the exact file bytes it extracted. The Worker
HMAC-seals the existing `source_id` or structural `part_of` locator, assigns a
fresh
`document_revision_id`, and commits an immutable
`source_original_result_bindings` receipt in the same D1 transaction that
commits the revision's final content hash. The raw locator is not copied into
the immutable receipt or ledger. It remains in the existing document identity
fields needed for retrieval and source lifecycle. Exact replay is unchanged,
but different raw bytes with identical extracted text create a distinct
revision and cannot inherit the prior binding. Structural `#partNofM` families
are supported; ambiguous
multi-record `family_of` exports and legacy rows remain explicitly unbound.
This is a full-admin-authorized assertion, not independent verification of the
producer binary or a server-side recomputation over uploaded raw bytes. Both
the schema-43 D1 guard and the Worker still reject every accepted observation,
and no OCR, backfill, repair, or deployment is implied.

Migration 0044 adds that result-family proof without enabling accepted repair
through its ordinary `result_family` operation.
Raw-bound ingests now commit an opaque digest for every exact stored chunk,
including its title prefix. The private admin route can seal an all-and-only
current family of up to 256 revisions and 500 chunks, then require target and
global outbox zero, exact Vectorize parity, two identical passes through the
production owner retrieval path, and a top citation from the sealed family.
The raw locator, retrieval query, document IDs, titles, text, and citation
references are not copied into durable proof rows. Portable family members and
headers survive recovery; the deployment-local retrieval verification does not
and must be repeated after Vectorize is rebuilt. Historical headers restore
inside a schema-only marker that can open only on an empty recovery target;
the artifact closes it and proves it empty before the target can advance.

This is proof substrate only. A stored result-family verification does not by
itself authorize an accepted observation. Ordinary observation recording and
`result_family` remain non-authorizing. The proof does not authorize OCR,
reingest, deletion, retrospective repair, or whole-source completeness, and it
is not a production or release receipt.

Migration 0045 adds a separate, narrow accepted-resolution gate on the same
full-admin-only `POST /api/admin/brain/source-original-observations` route.
`mode: "accepted_resolution"` accepts exactly one sealed target and supports
the explicit `record` and `verify` operations. Both operations rerun the exact
schema-44 family proof and the deployment-local Vectorize and production owner
retrieval checks. A stale verification, changed family or chunk, changed queue
or projection fence, nonzero outbox, replay conflict, or concurrent corpus
write fails closed.

Before the first accepted-resolution `record`, the exact portable family must
already have been stored by the ordinary `mode: "result_family"`,
`operation: "record"` path. Accepted-resolution admission consumes that
preexisting non-authorizing receipt; it does not create the family header or
members itself.

`record` admits the prior unresolved observation, exact original byte receipt,
family receipt, fresh deployment-local verification, and new accepted
observation atomically through one guarded D1 batch. `verify` is read-only and
requires the same proof to still be current. Portable accepted-resolution
history survives verified recovery, but its deployment-local verification and
activation do not. A recovered Brain must repeat the exact verification and
record a new local activation before that resolution is current there. Every
receipt remains bounded to the one target and reports
`whole_source_complete: false`.

Migration 0046 makes the per-original observation sequence an optimistic,
append-only authority chain. Every new non-accepted observation names the
exact previous observation, or explicit empty history, that its reviewed plan
saw. D1 compares that predecessor while inserting, so two computers cannot
both extend the same head. Accepted admission similarly requires either the
gap it resolves to remain the head or, for exact replay and recovery
reactivation, its accepted observation to remain the head. Any later gap,
failure, or adjudicated exclusion immediately removes the older activation
from the current-acceptance view. Exact lost-response replay remains
idempotent; a request based on older history returns a conflict and performs no
reingest, family reconciliation, or vector drain.

The public one-target CLI handles that retry. A fresh preview recognizes the
exact historical gap and accepted observation, binds current local bytes,
runtime, source inventory, and schema-46 authority history into a new owner approval, and
then runs only schema-44 record/verify and schema-45 record/verify. It does not
repeat discovery, reingest the original, reconcile its family, or drain the
shared vector queue. This is also the safe retry after an accepted-resolution
record committed but its response was lost.

Database currentness is scoped to the fixed retrieval contract and supported
Worker, D1, and outbox-mediated writes. Direct FTS maintenance, an out-of-band
Vectorize mutation, or a retrieval-code deployment is a separate boundary and
requires a fresh `accepted_resolution` proof run before relying on the result.

This route admits evidence only for that exact original. The legacy
`provenance-repair --apply` path remains disabled, and schema 45 does not run
OCR, reingest, delete data, deploy anything, or authorize customer execution.

### Inventory the financial picture

Optimize can read the structured financial evidence without searching prose or
changing anything:

```bash
brain financial-picture ./brain.manifest.json --json
```

The receipt always names entities and possible mentions separately, exact
stored periods, masked accounts, non-disclosing QuickBooks company references, tax and
filing evidence, custody, provenance, supersession, and structured conflicts.
Nested reconciliation targets are keyed references, never raw transaction or
provider IDs.
Optimize uses those records and blocking gaps as an interview map: it resolves
what the stored provenance can answer first, then asks only a material question
the evidence cannot resolve. An interview answer never auto-confirms a mapping
or authorizes a write. Any correction, supersession, OCR, reingest, or
reconciliation ruling remains a separate previewed action that requires the
owner's explicit approval.
Every section reports its total, returned count, truncation, cursor, applied
filters, schema limitations, and page-bounded verification gaps. Each record
names stored extraction state and exact missing provenance or freshness fields,
plus whether the gap blocks financial verification. Payroll applicability,
filing-unit identity, tax form, K-1 issuer-versus-recipient role, rejected
scan-only versus empty documents, and freshness evaluation policy are currently
reported as Unavailable because the schema cannot prove them. An empty list
never stands in for one of those gaps.

Use `--entity <exact-id>`, `--year <YYYY>`, `--period-start YYYY-MM-DD`,
`--period-end YYYY-MM-DD`, `--sections <comma-separated-names>`, or `--limit
<1-500>` to narrow the receipt. Continue a truncated section by requesting only
that section with its returned `--cursor`. Each page is a separate snapshot;
compare `database_version_ref` when it is available before combining pages.
The content hash binds the exact page plus its as-of, consistency, and keyed
database-version metadata, and will differ across separately captured pages. The
command reads the durable admin credential from the owner's configured
protected store only and deliberately ignores an ambient `ADMIN_KEY`
environment variable. It requires a saved valid HTTPS `brain.domain` and fails
before any account lookup, Wrangler session, credential read, or request when
that domain is missing or invalid. It has no flag for a literal key. With
`--json`, even a failure is one sanitized machine-readable error receipt rather
than prose.

To prove that a later ingest did not introduce new provenance debt, pass the
exact `snapshot.as_of` from the earlier receipt:

```bash
brain financial-picture ./brain.manifest.json --json \
  --sections entities,periods,accounts,books,tax_returns,filing_payments,evidence,conflicts \
  --provenance-baseline 2026-09-10T12:00:00.000Z
```

The gate considers only durable rows whose stored `recorded_at` is strictly
later than that cutoff. Future cutoffs are refused. It returns
`insufficient_scope` instead of passing when a page or nested derivation-root
list is truncated, a timestamp cannot be classified, or the selected registry
has no records. Counts are provenance-record occurrences and can overlap when
the same evidence appears in more than one requested section. Source lineage
status and reason codes remain separate from mapping assertions. Because the
current schema has no owner-actor receipt for entity or mapping confirmation,
an `owner_stated` and `confirmed` tuple remains a stored assertion and produces
a current owner confirmation gap rather than an owner-confirmed state. Each
material entity field, including kind, status, holdings, ownership percentage,
tax class, and relationship, carries its own confirmed or unconfirmed state so
Optimize cannot present a stored guess as settled owner truth. A stored
owner-stated assertion also remains provenance debt until the schema can prove
the owner actor and ceremony. Any requested Unavailable section forces a
baseline result to `insufficient_scope`; it cannot be excluded into a pass.
Raw corpus document UIDs, feed keys, source names, and structured source
locators stay inside the Worker because they can contain provider identifiers.
The receipt exposes domain-separated HMAC-SHA-256 references plus explicit
presence and resolution states instead. Those references are keyed by the
Brain's secret, stay equal across its pages until that secret rotates, and
cannot be dictionary-tested without the secret. Missing signing material fails
closed before records are returned. Only connector kinds from a closed
allowlist may be readable; every actual source or feed key remains hash-only.
The Worker and CLI enforce the same closed version-2 response schema and reject
unknown or raw-looking nested identifier fields before output. Orphaned coverage or statement
rows are counted tenant-wide, remain visible as unresolved period evidence,
and force `insufficient_scope` even when an entity filter cannot attribute
them.

This inventory reports what the Brain can cite. It does not decide that the
financial picture is complete or that the books or tax filings are correct.
Its gap output is recovery planning only and cannot OCR, reingest, or repair a
record.

Legacy `documents.text_source` and `text_reliable` values are not extraction
proof. Financial Picture runs every linked corpus row through the shared
`storedProvenanceAssessment` receipt validator and exposes normalized text
fields only when that assessment succeeds. A missing, malformed, or
row-mismatched receipt makes extraction unavailable and counts as provenance
debt. Source coverage is likewise projected by the shared coverage helper from
the registry row and one exact latest sync-run receipt carried through the same
D1 batch. A clean older range is never combined with newer refused, failed, or
unmeasured counts, and the route still does not claim that a source is current
or that the owner's machine is the blocker from a raw registry status. Grouped
QuickBooks provenance materializes at most 50 ordered receipts; the full exact
evidence count remains visible and every unmaterialized member is explicit
unassessed debt.

If a first setup is interrupted after D1 commits only part of a migration, the
next setup does not guess that the database is unused. It stops before another
write and prints two exact commands: run `brain update <manifest>` to establish
the verified paused-writer boundary, then rerun `brain setup <manifest>`. If the
update later stops because setup has not saved its admin key yet, still rerun
setup as instructed; the migration boundary is already safe and resumable.

## Update it

`brain owner-update [manifest]` runs the updater from the already installed,
reviewed release. It uses the updater's existing checks, backup, verification
and recovery state. Run the same command after an interruption to continue.
If Cloudflare opens a sign-in window, finish signing in there.

`brain owner-help [manifest]` runs the existing read-only help check and
review. Use your own interactive terminal to enter a reply email, review the
note and choose whether to send it. A pipe can supply the existing UTF-8 JSON
review input with `reply_to` and optional `note`. That prepares a private
preview only. Run the help command again to make a fresh review.

Both commands print owner wording on stdout and end with exactly one
`SHOW THE OWNER: <text>` line. Relay the preceding owner lines and the text
after that label verbatim. Normal command results use these exit codes.

| Code | Meaning |
| --- | --- |
| 0 | The update finished, including when an answer check remains pending or needs review; or the help note was prepared, kept, sent with confirmation, or handed to the email app. Read the final words for the exact result. |
| 1 | The update or help flow stopped before a verified finish. Follow the printed next step. |
| 2 | The command needs an owner action, a valid Brain location or corrected arguments. |
| 3 | A check needs attention and a finished update was not confirmed. |

The updater migrates the database, switches the tools, restores your approved
daily refresh and reconnects Claude before checking answers. Once those steps
are verified, it says Done. A check that times out or meets a busy service is
saved for another attempt after the next daily refresh. A mismatch stays
recorded for review and never counts as a passed check. With your saved help
reply address, the updater sends one fixed notice to the team automatically;
it includes no answers, figures, documents or technical logs. If delivery
cannot be confirmed, the update still finishes and says so plainly.

The website's short guide is enabled separately for an exact reviewed
release. The existing release and tools installation steps still provide
the reviewed launcher.

First install the exact release named on `financialbrain.ai/update`. Then run
the update command from any folder. It uses the manifest location saved by
setup, even after Terminal has been closed and reopened.

The held candidate's pilot evidence plan requires this exact read-only diagnostic
before any internal-owner update rung:

```bash
brain update [manifest] --preview --expect-runtime-sha256 <64hex> --json
```

The SHA-256 value must come from the independently sealed package receipt. A
valid receipt names `identity_scheme: brain.runtime-payload.sha256.v1` and
provides its package-derived `runtime_payload_sha256` as the command's
`expected_runtime_sha256`; those names are not interchangeable with the whole
tarball SHA-256. The command finishes and rechecks the exact runtime, package,
manifest, D1 binding, recorded version, and bare `brain.domain` before reading
a credential or using the network. Only then does it ignore ambient
`ADMIN_KEY`, read the durable admin key selected by the manifest, and make one
authenticated HTTP 200 read from the saved Brain's existing
`/api/admin/brain/documents` route. It makes no Cloudflare control-plane
request. Document rows are discarded; the bounded receipt retains only the
same-response Worker version, D1 backend, active drain mode, vector counts,
queue aggregates, readiness reason, and classification. The hostname identity
is the pinned manifest's assertion; this diagnostic does not independently
prove Cloudflare account or domain ownership. The supervised field rung must
reconcile that target before live use.

For a target whose manifest records a version below 0.4.7, the same CLI has one narrow
legacy-observation fallback. When that authenticated top-level legacy
`/api/admin/brain/documents` response lacks both `version` and
`vector_drain_mode`, the preview validates only the sanitized D1 backlog and
readiness fields. It returns `status: legacy_observation_complete`,
`error_code: UPDATE_PREVIEW_LEGACY_GENERATION_UNBOUND`,
`projection_ready: false`, and `authorizes_update: false`, then exits nonzero.
The Worker generation and drain mode remain unproven, and mixed generations
are not excluded. This is useful test evidence only and does not satisfy the
update gate. The fallback does not stitch in public `/health` or any other
response. It uses one durable credential read and one authenticated network
request, with zero Brain writes, Cloudflare control requests, deployments, or
installs. Modern same-response behavior is unchanged.

`ready` means the counts are exact and the queue is empty.
`recoverable_queued_work` means queued upserts cover the full projection
shortfall;
`queued_work_present` means counts are currently exact but pending work still
makes the projection non-ready. `projection_work_insufficient` means pending
work exists but its queued upserts cannot repair the full shortfall. That state,
a short projection with no queued work, provider visibility still pending with
no queue, an excess projection, a paused or mixed generation, or any malformed
aggregate stops the preview. The aggregate observation and classification are
part of the receipt fingerprint.
A completed preview reports `projection_ready` explicitly and always reports
`authorizes_update: false`; it performs zero Brain writes, Cloudflare control
requests, deployments, manifest or workspace writes, installs, browser
launches, or support-journal writes. It is not an update, approval to update,
release evidence, or field proof. This candidate contract has only local
fixture evidence until its immutable package, CI, and supervised field evidence
are accepted.

For an authorized stable release, that exact receipt is published as
`brain-installer-<version>-runtime-identity.json` beside both package names.
The stable update manifest binds its URL, size, SHA-256, source commit, package
file count, identity scheme, and runtime payload SHA-256. Do not reconstruct
the receipt from an ambient install or substitute a short-lived CI artifact.

Mac or Linux:

```bash
"$HOME/.financial-brain/bin/brain" update
```

If this Brain was installed before manifest remembering existed, name the full
manifest path once. Every later update can use the no-manifest command above:

```bash
"$HOME/.financial-brain/bin/brain" update "$HOME/Financial Brain/brain.manifest.json"
```

On Windows, Claude starts from the update page's Windows step. Stage the
verified archive and its three scripts in the same ordinary user folder under
`%USERPROFILE%`. Keep `invoke-public-npm-install.ps1`,
`windows-public-update-handoff.ps1` and `windows-public-update-worker.ps1`
together. From Claude Code, call the reviewed helper with the guide's exact
version, archive and SHA-256:

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "<staged-helper>" -Version "<version>" -Archive "<archive>" -ExpectedSha256 "<sha256>" -Update -ClaudeCode -ManifestPath "<manifest>"
```

Omit `-ManifestPath` only when the saved manifest identifies the intended Brain.
The helper verifies the archive, installs into `FinancialBrain-v<version>`, and
tracks progress under `%USERPROFILE%\.brain\update`. A retry uses the same
approved release and Brain. The Windows daily task, the installer-owned
Claude Code entries and any active tools shadow are checked before the
completion lines. Claude Code can then check the new connection after one
full app restart.

The update verifies the Cloudflare account, requires a D1 restore bookmark,
saves and verifies a private receipt under `~/.brain/upgrade-bookmarks/`,
and deploys a temporary paused Worker. Before waiting for older Worker requests
or applying any migration, one authenticated documents response must bind the
exact new Worker version,
`paused-for-upgrade`, D1, equal expected and actual vector totals, an empty
queue, and query readiness. A mismatch stops on that response without retrying
it into a different snapshot; the Worker remains paused and migration does not
start. A legacy corpus is then rebuilt in durable
1,000-vector batches while writes remain paused. Several disjoint batches may
be accepted at once, but exact-generation readback is what confirms each vector
before its batch is acknowledged. An interrupted run resumes from D1 instead of
starting over. Only after that proof does update deploy active mode, run
exact-version health and the full acceptance suite, read the committed version
back from D1, and update the local manifest. Paused mode rejects every
corpus/source write, not only vector drain. A failed update keeps the bookmark
and tells you the safe rerun path. It never restores automatically because
restoring would discard newer writes.

On Windows, update also pauses temporary `daily-refresh-<16 hex>` tasks in
`\Financial Brain\` only after proving they belong to this Brain and the current
Windows user. If it cannot verify an action or its recovery record, the update stops and
reports the repair status to Claude. It verifies each pause before deployment and
keeps a private recovery fingerprint that detects task replacement after restart. After a verified
update, it removes only the bridges it paused, and only when the permanent
daily task reads back correctly. If daily imports are off, the old task stays
paused; run `brain daily on <manifest>` to turn on permanent daily imports.
If update fails before any deployment or migration dispatch, it attempts to
restore the bridges it paused and reports any restore failure. Once deployment
or migration may have started, daily imports stay paused until the update is
retried and proves the migrated Worker active on the exact target version.
After that proof, a failed acceptance check still completes daily schedule
readback and the existing Claude Code and Codex tool switch before reporting
the failure. The command remains unsuccessful, names the failing check, and
offers “Help with my Brain”; it does not claim that acceptance passed.
This boundary survives a restart. Other Brains' tasks
and other users' tasks remain untouched.

The fifteen-minute no-movement check counts only continuously observed waiting.
If the computer sleeps during the rebuild, waking it resumes the durable work
instead of treating the sleep interval as proof that the index stalled. The
separate six-hour wall-clock safety limit still bounds the phase. If that limit
ends the command, rerun the same update; the Worker remains safely paused until
the exact projection proof succeeds.

---

## Load your documents

```bash
brain ingest ./brain.manifest.json --path "/a/folder/that/matters" --dry-run
```

The dry run sends nothing. It reports what it **would** load, and more usefully,
what it would skip and why. Read that list. It is where you find out what your
brain will not know.

Then drop `--dry-run` to load it for real. Large loads are resumable: if it is
interrupted, run the same command again and it continues from where it stopped.

The held Windows x64 pilot does not use that general folder command. Its
bounded contract requires a dedicated manifest source root containing exactly
one direct native-text regular file. Subdirectories, links, junctions,
additional files, and broader source trees stop the pilot. The architecture
gate fails closed unless both the native Windows operating-system probe and the
Node process prove x64 before any manifest, source, credential, or network
access. Use the exact sealed package receipt's `runtime_payload_sha256` under
`identity_scheme: brain.runtime-payload.sha256.v1` for `<64hex>`, not the whole
tarball SHA-256. Preview exactly the canonical source-relative file:

```bash
brain ingest-file <manifest> --source <id> --file <canonical-relative> --expect-runtime-sha256 <64hex> --json
```

Keep that expected runtime value unchanged. Apply only after approval of that
unchanged preview fingerprint:

```bash
brain ingest-file <manifest> --source <id> --file <canonical-relative> --expect-runtime-sha256 <64hex> --apply --approve <64hex>
```

That one-file lane excludes OCR, removal, reconciliation, scheduling, and a
full-source walk. Documentation of the required boundary is not implementation,
test, package, CI, physical Windows, or live-Brain proof.

Drive, Gmail, IMAP, and local-folder refreshes may discover material that was
deleted, newly excluded, or no longer readable. Each refresh combines every
removal reason into one authenticated plan, including obsolete parts of replaced
files. Accepted additions and updates are saved, but no removal runs automatically.
A nonempty plan stops with counts, the source name, and one command:
`brain ingest <manifest> --source <source> --apply-removals <fingerprint>`.
Use the exact command printed by that run. Plans crossing the existing Drive
100-document or 10% limit also require the printed `--approve-removals` value.
Repeated Drive absence reviews remain an additional gate. Microsoft provider
removal notices and calendar aging retain history without requesting removal.
Removing that history remains a separate owner-requested operation.
Apply refuses a changed local checkpoint, stored inventory, policy, or runtime.
It removes only the exact approved document identities and verifies their absence.
Then run ordinary ingestion again to complete the source refresh. A dry run
still has no authenticated removal inventory and cannot produce this approval.
Google Calendar refresh is add-only. Cancelled meetings keep their stored text
and are marked cancelled in search, document readings and answers. No removal
review is created, and a verified cancellation marker permits the sync position
to advance. Existing Calendar removal reviews become retained observations on
the next normal refresh. Only explicit-deletion evidence marks an event cancelled;
window exits and unknown causes stay kept. A failed mark keeps the sync position
for retry and reports `INGEST_FAILED` with a help link. An owner can still use a
previously reviewed exact `--apply-removals` plan before its next normal refresh.

An older CLI cannot remove families through the upgraded Brain's legacy cleanup
route. The Brain refuses that request and tells the owner to update the CLI.
New installations can use the Financial Brain Google app for read-only Drive,
Gmail, and Calendar access when the release configures the app or the private
install kit supplies its Desktop client file. If you chose your own Google project, use
`brain setup --google-connect own`. For sign-in and reconnect steps, see the
[Google OAuth setup guide](docs/google-oauth-setup.md).

To bound Gmail to recent mail, add `"since": "YYYY-MM-DD"` inside
`corpora.gmail`. Changing that floor forces a full comparison; previously
loaded older mail can leave the Brain only through the same removal-review gate.
Drive treats access loss differently. An access-denied 403 remains in the
review record and is excluded from deletion. A 404, or a 403 whose provider
response says `notFound`, proves only that Drive stopped returning the item to
this credential and is never deletion evidence. Drive's change-feed `removed`
flag is not corroboration because access loss can produce the same flag. It may
add a dated annotation to the review record, but it cannot shorten the grace
window. A stale retry marker is checked against Drive again before it can enter
any removal plan; a live file clears the marker. If Drive reports a file present
under a reviewed folder but the completed walk omitted it, the Brain reports
`present on Drive under a reviewed folder; retained because the completed walk omitted it.`,
never `denied access`, and keeps it protected for the next run. A temporary lookup failure is protected too. No UID is deleted
while its absence is unresolved or its grace window is open. It can enter the
`source_deleted` plan
only after the same not-returned outcome is recorded by two distinct runs with
Worker-backed timestamps at least seven days apart and clocks that agree within
24 hours. If the private inventory response has no valid server time, the walk
and cursor still complete, but that run's absence observation has a null server
timestamp and cannot advance the seven-day proof. That stopped approval message
shows each candidate's name and folder,
using local ingest state first and the Brain's stored document metadata as the
fallback. That private metadata request carries only the exact candidate and
existing-review family IDs, in groups of at most 97 whose serialized request is
also kept below 32 KiB. It falls back to one full label
inventory when an older Worker answers the first filtered request with HTTP
400. Against the shipped 0.4.8 Worker, which returns the unstructured body
`{"error":"source-family request has unknown fields"}` for either new field,
the client deterministically retries first without the UID filter and then
without labels. It never treats a later-page 400 or any other status as a
capability signal. A family still missing either label is reported as
`label_unavailable`, remains protected and retained, and is excluded from every
approval fingerprint and deletion plan without stopping the completed Drive
cursor. The fingerprint binds the eligible labels and exact observation, and
it expires after 24 hours. The stopped ingest prints a separate `--apply-removals`
command with both exact fingerprints. An expired observation requires a fresh
walk before apply. The review entry clears on the next ingest after exact
deletion readback. Visible
trash and a visible move outside the reviewed roots remain direct source proof.
When the walk completed and its cursor advanced, these protected review states
warn and exit successfully. A Drive run exits non-zero only when the walk
failed or a matured, labelled candidate observed again in that run requires an
owner approval immediately.

A stored Drive family is actionable only when its source ID uses printable
ASCII U+0021 through U+007E and the complete `drive:<id>` identity is at most
256 UTF-8 bytes. Every other value is quarantined before any provider lookup.
The exact stored identity is retained in the private review record for `brain
diagnose`, while ingest shows only an owner-readable held-item count. Diagnose
escapes non-printable code points and caps display length. Removal plans accept
only byte-for-byte canonical identities and never trim or rewrite a target.
Inventory continuation cursors are separate bounded paging tokens. A malformed
family at a page boundary is still quarantined while the next page continues;
the cursor never becomes a provider lookup or deletion target. An older 0.4.8
Brain can reject a control-character cursor that it emitted itself. That case
stops safely, keeps the prior source cursor, and asks the owner to update the
Brain before rerunning Drive ingest.

Gmail reads additions, deletions, and label changes from its typed history. A
complete pass also compares the filtered mailbox snapshot with the live D1
inventory, so stored messages omitted by the provider remain visible for review
after history expires. Gmail keeps stored copies awaiting removal review and advances a
completed source window without deleting them. Separately approved removals still
require exact readback; retained copies do not certify a new scanner version.
Gmail sets aside malformed, oversized or unreadable messages and isolated
message-level HTTP failures. It finishes the observed window, retries the
affected messages up to four times after the initial attempt and shows
`ok, N set aside` after a completed check. The help note can include the
count and failure codes from the local checkpoint.
Scanner v5 makes local folders, Drive, Gmail, and IMAP recheck previously accepted documents with the corrected
credential rules.
If the Worker returns a recoverable failure for only some Gmail document parts,
the adjacent private checkpoint keeps each exact logical message for retry
before the history cursor advances. The run still reports an error. The next
incremental run retries those messages even when the new Gmail history window
is empty, and clears each retry only after acceptance or a current typed source
decision.
If Gmail withholds a message because it contains a credential, that message
stays out of the Brain and the receipt keeps the count. The private checkpoint
records only its identity, reason code and safety-policy binding, so the same
immutable message is not downloaded again under that policy. A run whose only
non-accepted messages are those credential refusals finishes ready, and its
completed source check counts as current even if every message was refused.
The summary prints `GMAIL_MESSAGES_REFUSED` and its
[help link](https://financialbrain.ai/help/GMAIL_MESSAGES_REFUSED). It still
does not claim a complete history sweep, and any storage failure, retry work,
missing policy evidence, or other coverage gap keeps the run failed.
Microsoft keeps moved or deleted items and cancelled meetings. Provider removal
notices do not prove deletion; retained status says when the current location or
schedule is unknown. Calendar times use your configured mailbox zone,
with the supported event zone as a fallback. Mail received times use your local zone
with the zone named. Files over 8 MiB, unsupported files and unreadable files
become counted skips while readable items continue. Skips remain coverage gaps.
The local Outlook sync also reads supported file attachments from messages
returned by the selected mail folders. Attachment citations show the file name
and the parent message subject. The sync keeps mail moving when an attachment
is too large or unreadable, and continues bounded attachment work on later local
refreshes. Saved mail cursors are retained, so previously indexed mail is read
again only when the provider returns it as a change.

Missing OneDrive does not discard Outlook progress. Personal Microsoft accounts
are not supported yet; use a work or school Microsoft 365 account. These settled D1-D4
behaviors have offline fixture evidence.

If an earlier Microsoft connection has no provable account identity, a fresh
sign-in starts a separate mailbox binding. Earlier items stay in the Brain;
the new mailbox starts fresh cursors and cannot overwrite those items.

Dropbox can resolve one selected folder in a member home or team space when
`corpora.dropbox.path_root` is omitted or set to `{".tag":"auto"}`. An existing
explicit home selection keeps using home. The connection needs Full Dropbox
content access and only the three read scopes `account_info.read`,
`files.metadata.read` and `files.content.read`; no team-admin permission is
needed. Sources reports the saved cursor's custody as `owner_machine` without
copying the cursor or selected folder path to the Brain. Team-space installation
still needs its real-account acceptance check.

Microsoft, Slack, Notion, Dropbox, HubSpot and QuickBooks also finish a completed
provider check when their only omissions have a closed withholding reason.
Credential detections remain held for review. Microsoft can additionally defer
an incomplete calendar event, keep it queued, and retry it on the next refresh.
The load stays partial. Its reason counts must add up exactly to the withheld
total. Sources and daily status retain those closed causes, and daily refresh
shows credential holds separately from calendar items queued for retry.
Source, daily and health status show when the check ran and how many items were
set aside, grouped by reason. A completed check advances the source's last-read
freshness even if every item was set aside. Accepted-document and complete-history
dates remain separate; a failed or unfinished check still needs attention.
Daily status keeps measured set-aside counts visible during failure recovery,
without presenting the failed run as a completed check.
Withheld documents do not count as indexed or prove complete history. Unknown
reasons, count mismatches, delivery failures and other gaps still stop the run
and preserve its cursor.

Promotions, Social, and Forums are excluded by default. Updates stays included
so statements, confirmations, and reminders are not silently missed.

The local-folder guard matters because a folder that failed to mount looks
exactly like a client who deleted everything in it.

Ask directly in the terminal, even if you do not have Claude Code or Codex:

```bash
brain ask ./brain.manifest.json
```

The command prompts for the question so it does not enter your shell history.
Ask something only your documents could answer, then something they definitely
do not cover. The second answer matters as much as the first.

If you run `brain drain <manifest>` after a load, its completion line separates
the total vectors currently available to search from the vectors newly
confirmed during that command. A healthy no-op can therefore report an existing
query-visible total and zero newly confirmed, rather than making the index look
empty. While work is accepted but not yet visible, the command reports progress
and waiting for index visibility. A nonempty queue may be reported as a lower
bound. If the command reaches its safety limit, let the scheduled background
drain continue and check `brain health <manifest>` later. Repeated manual drains
do not speed up provider processing.

## Check changing facts and access zones

For older stored document dates, an installer can preview a bounded repair with
`brain content refresh-dates <manifest> --preview`. Review the counts and approve
only that page with `--apply --approve <hash>`, keeping the same input cursor.
Repeat previews using the returned next cursor until complete. The repair stops
for oversized documents or an indexing queue above its budget. Wait for indexing
to finish, then check dates in representative results. See the content-date
repair procedure in [the developer runbook](docs/README-developer.md).

```bash
brain check ./brain.manifest.json
```

`brain check` is read-only by default. It searches for returned records that
give different values for changing facts such as a mailing address, phone
number, email address, or recurring amount. Each value is shown beside the
source rule that gave it an evidence tier. A source tier is a review aid, not
an automatic winner. A partial or degraded search is labeled as unchecked, and
an empty search result is never called proof that the corpus contains nothing.
The record review first says exactly how many categories completed. If source
history is not yet proven or the search index is still building, an all-unchecked
run is labeled as waiting and makes no agreement finding. It never presents
zero completed categories as a clean result. If even one category is still
unchecked, `brain check --set` exits nonzero without prompting or writing, so
an agent or script cannot mistake a refused partial review for success.

The same report reads the Brain's access-zone readiness proof. It shows the
grouped source, document, and chunk counts for context, while the source
registry remains the authorization authority. The aggregate proof also counts
documents and chunks outside that registry, plus stored zone projections that
disagree with it. Only an explicit `ready` state with none of those gaps is
shown as complete. Missing, partial, or inconsistent proof is unavailable
rather than clear. The command never assigns a zone. Use `brain zone` only
after the owner decides that access boundary.

A zone assignment repairs a bounded pass and saves each completed pass in D1.
If Cloudflare returns the specific HTML 500 seen in the field after one of
those passes, the CLI says that the pass may already be saved and retries the
same idempotent source-to-zone checkpoint after 1, 2, and 4 seconds. It prints
every retry and stops after three. JSON errors, other HTTP statuses, transport
failures, zone listings, and incomplete assignment arguments are never replayed.

The subject defaults to `client.display_name` in the manifest. If the Brain is
about a different person or organization, state it explicitly:

```bash
brain check ./brain.manifest.json --subject "Example Organization"
```

Only add `--set` while the owner is present. It asks one question per returned
conflict and writes one uniquely identified, dated confirmation record from
the answers they give. Pressing Enter or choosing an invalid option leaves that
item unresolved and writes nothing for it. If the owner resolves no item, no
record is written.

---

## What it reads

PDF, Word, Excel, PowerPoint, rich text, email, mail archives, meeting
transcripts and subtitles, calendar exports, CSV, HTML, Markdown, JSON and
plain text.

**A file with many things in it becomes many documents.** A `.mbox` mail
archive is a mail folder, not a document: indexed whole it would be one
enormous blob dated by whichever message came first, and every citation into it
would point at a filename. It is split, so a citation points at one message.

**Transcripts keep their speakers.** A `.vtt` or `.srt` is read as
`Name: what they said`, because "who agreed to that" is unanswerable from an
undifferentiated wall of sentences. It is the same converter the live Zoom
connector uses, so a call saved by hand and a call delivered by webhook read
identically.

To leave photos out of folder, Drive and Microsoft imports, set
`safety.ocr.photos` to `false` in the manifest. This keeps saved copies and
leaves scanned PDF reading alone. Set it to `true` to include new or changed
photos from then on. Leaving the setting out also includes photos.

**Local folders and Google Drive accept photos and PDFs up to 40 MiB.**
For photos over 8 MiB, keep the original in place. Your Brain saves the
transcription, the Drive file ID or relative path, the file size and a SHA-256
checksum. Photos up to 8 MiB still include a copy of the original.

**Scanned PDFs can be read, and are marked when they are.** A scan is a picture
of a page with no text in it, and in a real corpus that is roughly one PDF in
seven. With OCR turned on, each page is sent to a model inside YOUR OWN
Cloudflare account and transcribed. Three things are true about that, and the
product says all three rather than the first one:

- **A machine read it, so it can be wrong.** Every document read this way is
  marked as OCR, and every answer that leans on one says so and scores lower
  for it. A blurry read never looks like a clean one.
- **A page it could not read is named, not skipped.** Unreadable pages appear
  in the text as `[[page N: could not be read]]`. Nothing is quietly missing.
- **A bad reading is still refused.** If the model described the page instead
  of transcribing it, or produced too little to be a page, the file is reported
  exactly as it was before OCR existed. Refusing beats a confident wrong answer.
- **One slow page does not end the pass.** A timed-out page is retried twice
  with longer, bounded deadlines. An already-running call is polled without
  consuming another attempt. Every retry for that source document and page uses
  the same opaque durable request identity, so a late first response cannot
  start a second charged call, while another document with the same page image
  remains independent. The same private page identity deterministically
  recovers the encrypted handoff key on a later pass without storing that key
  or making it derivable from the durable request ID alone. A successful
  receipt keeps hashes, status, and usage only, never the transcription or
  source locator. A provider 4xx or 5xx, timeout, empty text, malformed reply,
  or any other non-success is never replayed as a result. A call with no final
  response keeps its model-start proof for a 15-minute ambiguity window. A
  definite provider failure can retry after 60 seconds, with at most 3 started
  model calls for that page in any rolling 24 hours. The oldest of those three
  starts must leave the rolling window before another call can begin, so the
  page is held rather than permanently abandoned. The
  load report gives a plain count of held pages. If the Brain remains healthy
  but the page stays slow, that
  document is skipped
  and the rest of the pass continues. A transport, authentication, malformed
  reply, unknown status, or model failure defers the document as a system
  problem and can never become removal evidence. A later pass can reclaim a
  reservation only when the model never started. A completed result keeps its
  encrypted handoff until the source confirms that the whole document was
  stored, so even a much later pass can recover it with no new model call. Once
  stored, the acknowledgement is written into the same receipt and expired
  ciphertext may be pruned. Owner image upload uses that same private page
  identity, so an admin-key rotation cannot strand an already-paid result. A
  pending owner image returns a plain retry message with the bounded wait and
  rolling call count instead of becoming a generic service failure. If a
  completed receipt has missing, mismatched, malformed, expired-after-acknowledgement,
  or undecryptable ciphertext, it can make one clearly counted replacement
  call in that seven-day window. The replacement gets a fresh receipt and must
  be acknowledged again after the full document is stored. Owner upload carries
  only the opaque OCR request ID through its content-free intent and
  acknowledges it after exact ingest and upload-finalization readback, so normal
  expiry pruning can apply. A missing completion remains a bounded retry state;
  after its 15-minute ambiguity window, one recorded replacement call can clear
  it. No state can retry more than once in one window. If the health check also
  fails, progress is saved and the pass stops resumably.

Scan reading is on by default under the shared daily AI budget. Update turns it
on once for older installations that lack a recorded owner choice. To opt out,
run `brain scan-reading <manifest> off` and then `brain update <manifest>`.
Updates remember that choice. Use `on` to turn scan reading back on. The
reviewed default is `@cf/meta/llama-4-scout-17b-16e-instruct`; the manifest can
still name another Cloudflare model. Before a run the installer prints what the
pages will cost and how long they will take.

Before enabling it, an owner or technician can inspect a local folder without
spending anything:

```bash
brain ocr-preflight ./brain.manifest.json --path "/path/to/documents" --json
```

This command reads local PDF structure only. It returns one aggregate JSON
receipt with the number of scan-only documents, authoritative affected pages,
pages inside and outside the per-document limit, the existing OCR cost and time
range for the reviewed default model, and the manifest's configured daily spend
cap. It does not show file
names, paths, content, document hashes, or parser errors. A missing daily cap remains
`null` with source `not_configured`; it is never replaced with a guessed value.
The exact OCR model and pricing-basis version are part of the receipt and plan
fingerprint. A nondefault model or changed pricing contract is explicitly
unpriced, with no cost or cap result borrowed from the default model.

`estimated_fits_configured_cap` compares the unrounded high value behind the
complete estimated range only with the full configured cap. Display rounding
cannot turn a slightly undersized cap into a positive result. It is not a
promise that OCR can finish today. The cap
is shared with other model calls, this read-only command does not ask the Brain
how much has already been used, and the estimate's high value is a planning
bracket rather than a guaranteed upper bound. Therefore the remaining shared
daily budget and actual affordability are always reported as unknown. Unknown
pages or incomplete traversal also make the configured-cap comparison `null`.

A complete zero is reported as zero. If a folder, document, or page count could
not be inspected, the estimate stays unavailable or is explicitly a known-page
lower bound instead. The receipt includes a state-bound plan fingerprint for a
future approval check, but this command does not approve or run OCR. It reads no
Brain or Wrangler credential or ingest checkpoint, makes no application HTTP
request, and performs no application-controlled Brain, cursor, state, manifest,
or source-file write. A read can cause Google Drive, OneDrive, iCloud, or another
operating-system file provider to hydrate a cloud-synced file. Whether that
provider used its network, credential, or local filesystem is explicitly
unknown rather than reported as false.

---

## Undo

```bash
brain forget ./brain.manifest.json --source documents
```

Shows you exactly what would be removed. Nothing goes until you add `--yes`.
The preview also proves that the deployed Worker can remove the source registry
row and record the audit event behind the same write barrier. If it cannot,
the CLI refuses before authorizing document deletion. Confirmation is bound to
that preview's exact document count, row high-water mark, and durable corpus
mutation generation. If a document is added or reingested before confirmation,
the command refuses and asks for a new preview.
The final receipt reports what this operation actually removed; if another
forget overlapped it, the receipt says the counts are not exact rather than
claiming the original enumeration as the removal count.

---

## Honest limits, so none of them are a surprise

- **OCR is on by default and can be turned off.** Local synthetic scans prove the
  extraction, refusal, provenance, spend-cap, and citation paths. A private
  real-scan field gate is still required before calling it production-proven.
- **Outlook .msg and PST are not supported.** Export to .eml or .mbox and load
  the folder. Both of those are read: an `.eml` is one document, and an `.mbox`
  is split into its individual messages, each keeping its own subject, sender
  and date. (Before this version half that sentence was false — there was no
  `.mbox` reader and the archive was silently skipped.)
- **Google Drive loads already-present files from approved folders.** Setup
  starts with up to three files. The daily refresh resumes the first load from
  its saved page, including when another folder is approved later. Indexed
  files keep their existing copies during this walk. Manual runs read the
  change feed in bounded windows for up to 30 minutes.
  Use `--max-minutes N` to lower the cap. The next run resumes from the saved
  checkpoint. Removal signals become owner decisions and cannot pause
  additions. `brain ingest <manifest> --from drive
  --status` reads local token-check time, file counts, pending decisions, and
  exact failures without network. Too-large, unreadable, unsupported and bounded
  storage-admission skips remain visible with their reasons while later changes
  proceed. A skipped update retains the older accepted text; coverage stays
  incomplete until the gap is resolved. Historical additions can also recover
  automatically after a review is proved to concern an item the Brain does not
  hold. A saved repair audits held families, walks approved folders in bounded
  pages, and uses the ordinary additions writer. It never removes a document or
  replaces the saved change token. Folder reviews settle only after held
  descendants receive their own checks. The daily refresh repeats the answer
  check after repair; interrupted repairs resume. Provider-only previews report
  unsupported files as set aside, without claiming stored removals. General
  live coverage of first loads, changed-folder descendants, and the new runner's lifecycle
  remain field gates. The paired schema-65 writer retains interrupted and
  superseded revisions; an invalid saved checkpoint stops for recovery. See the
  [backup-first apply procedure](docs/drive-incremental-recovery.md). Use `--full-walk-review --dry-run` only for an explicitly reviewed
  provider comparison. The legacy mutating full walk is disabled. Gmail is covered by
  the same OAuth and cursor-safety test harness, including typed deletion,
  relabeling, guarded cleanup, and exact D1 readback. Promotions, Social, and
  Forums are excluded by default; Updates remains searchable. Gmail has not yet
  completed a real-account production run. Owners who choose their own Google
  project register a Desktop OAuth app for it.
- **Google Drive can refresh itself on macOS.** Its schedule is declared in the
  manifest and installed as a per-user LaunchAgent. Windows and Linux still
  require manually re-running the Drive refresh.
- **WhatsApp exports are the safer path.** The separate live paired-device
  connector is unofficial, violates WhatsApp's Terms of Service, and may lead
  to an account restriction or ban. Business automation should use Meta's
  official WhatsApp Business Platform, which is not built into this Brain yet.
- **One local folder can refresh itself too, also macOS only.** Name it in the
  manifest and `brain schedule <manifest> --install --folder` reloads it on a
  schedule: new files load, edited files reload, deleted files are removed. It
  is what makes "export it into this folder and forget about it" true for a
  folder that is not inside Google Drive. Hourly by default, so it is a drop
  box, not a live feed. Elsewhere, run the same load yourself.
- Say **“Load this folder into my Brain”** with a folder selected, or **“Load Scans into my Brain”** for a Google Drive folder by name. The technician runs `brain folder load <manifest> --path <path>` or `--name <name>`, reads existing files and subfolders, and reports scan, photo and set-aside counts. When several names match, choose the location once. The receipt confirms whether daily refresh covers the folder.
- **Brain Feeds are append-only landing folders.** Add an existing local folder
  with `brain folder <manifest> add --path <absolute> --source <name>`, or use
  `brain folder <manifest> create-feeds` to make two empty folders under your
  local home. The command refuses cloud-managed roots, links, retired roots,
  overlaps, and missing add paths before changing settings. A placeholder,
  excluded folder, or file moved away never removes content already loaded into
  the Brain. Check counts and newest-file times without exposing file names with
  `brain folder <manifest> status`. To stop one feed, run
  `brain folder <manifest> remove --source <name>`. Documents already in your
  Brain stay and nothing on disk is deleted. Other feeds, the watched folder,
  and upload settings stay as they were, even when the last feed is removed.
  If daily refresh is on, run `brain daily on <manifest>` to rebuild its job.
- **The admin key is operator-only; people use passkeys.** An owner passkey has
  the owner's full workspace. A scoped person sees only exact documents granted
  to that session, and an unknown or unavailable grant fails closed. These
  contracts pass locally against the real Worker and migration code. A physical
  passkey ceremony on the final customer domain and devices remains a required
  field test before calling this production-proven.
- **Facebook Messenger has an export path, not a live connector.** Select
  Messages and JSON in Meta's Download Your Information flow, then load the
  exported `message_*.json` files through Drive or the watched folder. The
  parser is fixture-tested and has not yet processed a reviewed real export.
- **Slack and Notion are built behind field gates.** Their OAuth, pagination,
  incremental read, retry, and disconnect paths pass scripted provider tests.
  Neither has completed an accepted real-workspace run, so use an approved
  export or watched folder until that gate passes for the client.
- **Meeting transcripts arrive two ways, neither of them a transcription
  service.** Zoom cloud recordings deliver themselves to a webhook on your own
  worker. Worker maintenance checks an initial recent 30-day window and then a
  two-day overlap, but it does not provide complete historical backfill. A paid
  Zoom seat is required. A transcript you save by hand as `.vtt` or `.srt` is
  read from any folder that is ingested. Nothing here transcribes audio; there
  is no speech recognition in this product.
- **On your phone and on claude.ai you can ask and check. Some work still starts
  on your computer.** Ask "is everything loaded?" there and you hear what is up to
  date, what is behind and since when. For an update, a new connection, a file or a
  saved report you get the one sentence to type in Claude Code for desktop on your
  computer. The phone never starts that work itself.

---

## If something goes wrong

Installer commands are designed to resume or adopt completed work. The typed
recovery guide below says whether the same command is ready now, ready after one
step, or worth reviewing with the technician first.

```bash
brain doctor                          # what is wrong with this machine
brain health ./brain.manifest.json    # what is wrong with the brain
brain diagnose ./brain.manifest.json  # what is missing or stored incorrectly
brain secrets ./brain.manifest.json   # reapply durable secrets; rotates ADMIN_KEY only with a reviewed replacement
```

Fresh setup and `brain tools` require signed-in Claude Code. Once a manifest
contains its provisioned Cloudflare resource identities, `brain doctor
<manifest>` may continue its read-only checks when `codex login status` proves
Codex is signed in, while reporting missing or signed-out Claude Code as an
optional local-client gap. This does not prove or repair Claude Code, its skill,
or its MCP registration. If neither supported client is signed in, doctor still
stops.

`brain diagnose` is read-only and safe to rerun. On a large corpus it fixes one
chunk high-water mark and checks bounded keyset pages, so no individual page has
to scan the whole database. The report says `not verified` instead of zero when
a page, statement budget, or closing corpus marker prevents a complete count.
Duplicate-chunk and per-document outlier measurements are explicitly marked as
not observable when their exact grouping would require another whole-corpus
pass.

The failures most likely to hit a working install, each with what you see, why
it happens, and the exact command, are in
[onboarding/06-runbook-top-ten-failures.md](onboarding/06-runbook-top-ten-failures.md).
It ships inside this package, so it is on your machine already and readable with
no network.

For an admin-key rotation, use an approved no-history credential launcher to
provide the replacement only to `brain secrets`, keeping it out of shell
commands and exported environment values. After a read-only Cloudflare account check, the
command updates and verifies the manifest's declared Keychain item or adjacent
protected file, then applies that durable desired value to the Worker. If the
remote write fails, rerun the same command without supplying the replacement
again; the verified durable copy is reused. Standard macOS setup creates the
non-secret Keychain locator
automatically; it is not a credential and is safe to keep in the manifest.
Setup, secrets, and upgrade also remove only the known Supabase or Anthropic
Worker secrets that the manifest does not allow. Other secret names are left
untouched, and every removal is read back from Cloudflare.

For technical detail on any error, put `BRAIN_DEBUG=1` in front of the same
command.

Recognized command failures attempt to leave a private, sanitized issue note on
this machine whenever its local journal is writable. A note contains the
installer version, command, platform, and a typed failure code. Its fixed schema
has no place for document text, filenames, paths, account IDs, URLs, questions,
answers, logs, stack traces, or credentials. The installer keeps these notes on
this machine. An export written to a synced destination may be uploaded by that
sync service.

When you see a short explanation and a support code, look for the details in
`.brain/support/stop-<command>-<code>.txt` in your user folder. Notes, previews
and exports leave this file out. Clearing the notes removes it.

Each typed code also has a calm recovery guide. It explains what happened, what
stayed protected, whether retrying is safe, and the next useful step:

```bash
brain support --explain AUTH_REQUIRED
brain support --explain AUTH_REQUIRED --json  # for a local coding assistant
```

Preview and export contain only recent shareable notes: at most the newest 200
valid events from the last 30 days, capped at 2 MiB. After a successful write,
the installer makes a best-effort cleanup of complete private events outside
those retention bounds. Fresh and concurrently written files are protected by
a grace period. Partial or unsafe artifacts are not deleted automatically and
may remain. Confirmed clear removes partial or invalid regular files after
safety checks; links and special files are refused for manual review. Cleanup
failure never replaces the command's original result.

```bash
brain support                                  # recent shareable count and limits
brain support --preview                       # exact bounded shareable bytes
brain support --explain <issue-code>           # plain-language recovery
brain support --export brain-support-review.jsonl  # destination sync may upload
brain support --clear --yes                    # clear the journal after safety checks
brain support --send                           # review a short help note and choose whether to send
```

Say **Help with my Brain** in Codex, Claude Code, Claude chat or ChatGPT. When
your connection lists `brain_send_help_note` (local) or `send_help_note` (cloud),
the assistant shows your exact short note and reply email and asks once before
each send to help@financialbrain.ai. Leave out account numbers, balances, tax IDs,
passwords, codes and private records. This tool sends no diagnostics and runs no
checkup. It confirms delivery only with the intake reference. Three attempts per
Brain per hour share one durable limit across apps, including librarian connections.
Existing remote connections with saved tool permissions need fresh consent to add
the send action. The current v1 intake has no custom email subject field.

If the tool is absent, use the CLI exact-preview route above, then your own
connected email if available, then one email link: **Click it, then press Send.**
Every route uses the exact approved note. On failed or uncertain delivery, keep
the note and offer the email link; never retry or send another copy automatically.
These tools are an offline candidate for a release after 0.4.44/0.4.45.

---

## For developers

A macOS chosen-folder candidate is available through the machine JSON
`brain chosen-folders` entry for the installer and later settings. It binds
physical folder identities, counts original files separately from documents,
and uses the normal daily task. Synced files still in the cloud wait for a later
run. Removing a selection keeps files already brought into the Brain. See the
[chosen-folder contract](docs/README-developer.md#chosen-synced-folders-on-macos-offline-candidate)
and complete its Mac field checks before enabling it for an owner.

Architecture, testing, the storage design and the retrieval measurement gates are in
[docs/README-developer.md](docs/README-developer.md).

```bash
npm ci --ignore-scripts
npm ci --prefix frontend --ignore-scripts
npm --prefix frontend run test:browser:install
npm test
npm --prefix frontend test
npm run audit:regressions
```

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
claims challenges require Reconnect Microsoft. See [Microsoft cloud connection](docs/microsoft-cloud-connect.md). Defaults remain off; live acceptance is pending.
