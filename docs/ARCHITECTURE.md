# Architecture

## Explicit owner correction and photo saves (schemas 104 and 106, offline candidate)

The existing curated-save permission and MCP tool accept structured correction
and photo variants. The owner's explicit save request authorizes that exact
save; host tool approval stays enabled. Remote connections still require the
existing save-notes opt-in. Corrections use the owner-notes lifecycle with an
exact statement, owner-reported authorship, date, prior/new figures and known
record/account references. They never update ledger rows. Reversals use the
existing exact memory-supersession lifecycle. Money and linked document reads
include bounded correction citations beside the original figures and lower
internal confidence when reconciliation or the correction read is incomplete.
Older schemas keep their prior reading behavior and cannot accept these saves.

Owner photo saves accept up to 10 MiB decoded. PNG and JPEG up to 512 KiB
still use schema 104's single row. Larger photos and HEIC use schema 106's
revision-bound `folder_photo_originals` in 512 KiB base64 parts. Both stores
participate in recovery and deletion. A successful save requires a live chunk,
matching original hash and exact original readback. Photos without a known
business remain unassigned.

The installed and remote MCP tools share the private owner upload, OCR
idempotency and daily spending guard. Only a validated photo save gets the
additional base64 allowance. The public page OCR limit stays unchanged.
An off, blocked or unavailable reader leaves a record with unknown text source
and no reliable text. A fresh approved save can finish transcription under the
same document ID. There is no automatic retry. The host must supply the bytes.
Synthetic tool-path tests do not establish live host attachment support.

## Provider sign-in state (schema 92, next-update candidate)

Migration 0092 follows the 0091 source progress migration. `provider-signin.js` admits only
closed, structured Google and Microsoft grant/interaction/consent codes. Two
consecutive completed attempts for one source raise `needs_you`. A retry of the
same attempt is one observation; later-started results win over late finalizers.
An intervening non-auth failure breaks the streak. HTTP status alone never
proves expired consent. Successful refresh resets the state.

`provider_signin_attempts` is control metadata, separate from ingest coverage and
answer evidence. Local receipts and fenced cloud finalizers use the same record.
Owner status and help carry `provider`, `code`, `category`, `last_attempt_at`, and
`last_success_at`; public health aggregates lapsed sources into at most one
closed record per provider, without source or account identifiers. A failed
sub-read cannot prevent the owner app from opening or turn unknown health green.

The owner shell renders one recovery link per affected provider. Cloud Google
uses the existing consent page; local Google and Microsoft route the owner to
their connected assistant on the source computer, which retains credential
custody. The local handoff displays the authorization request before OS dispatch.
The cloud page retains that link if navigation fails and bounds its own requests
to eight seconds. Gmail reconnect verifies the reviewed mailbox, replaces only
the consent binding, preserves its cursor, and fences older writers. Changed
mailboxes cannot adopt a saved cursor. This does not prove import completeness.

## Owner status answer (next-update candidate)

"Is anything missing, stuck or behind?" has one reader, `owner-status-report.js`,
and three doors: the owner's think route, the local `brain_health` tool and the
remote `ask` tool. `owner-status-question.js` recognises the question with a
closed word list, never a model; one unknown word leaves the ordinary answer in
place. The reader uses saved state only and asks no provider. Each source shows
its own last good load, each bank its own last good check. The newest saved
document (`last_ingested` in the documents report) is neither and is not shown.
Each part is read on its own, and a part that fails is named, so a failed read
can never look like an up-to-date Brain.

Times need the owner's time zone. The local connector sends its own in
`X-Brain-Owner-Time-Zone`; other callers use `BRAIN_TIMEZONE`. Without either
the answer says "about 3 hours ago" and never shows a UTC clock. A connection
without `money:read` gets no bank detail.

A file source's receipt may carry `unread_names`: at most ten names with a
reason, in the receipt's own transaction. They live in `source_events` as
`unread_names`, replace the list before them, are cleaned as untrusted text and
leave with a forgotten source. Counts stay in `unread_inputs`; names never
enter the public health route, support records or help payloads. No migration
is needed.

## Owner saved reports (schema 88, next-update candidate)

`saved-report-contract.js` shares a closed declarative recipe schema with the
installed owner MCP runtime. `saved-reports.js` owns `/api/admin/brain/reports`,
authenticated only by the owner key. No OAuth or source-agent grant gains report
authority. The MCP host must obtain the current owner's approval for report
actions; the server cannot infer conversational intent from a key or flag.

`owner_report_versions` is an append-only D1 control table separate from the
corpus. Single-statement version comparison prevents lost edits. Unique request
IDs plus content hashes make exact retries idempotent. Deletion is a confirmed,
version-bound tombstone. Update pauses stop recipe mutations but preserve reads.
Migration 0088 and the existing updater preserve every historical recipe row.
The ordinary corpus ingest, retrieval, model and scheduled paths cannot invoke
report mutations or execution. No document can become an executable recipe.

Report runs resolve owner-local dates, enforce exact entity/account scope and
read the existing money-query evidence pipeline or exact active document quotes.
Figures are never produced by a model. Missing inputs, overlapping source
lineage, conflicting dated balances and failed reads stay visible. The report
renderer retains all five answer parts, including in CSV. Internal assessments
are inherited from the data and may only be lowered. See `SAVED-REPORTS.md` for
the owner-intent boundary, bounded v1 shape, exports and remaining field gates.

`brain-installer` is one shared installer that creates many isolated brains.
The product code stays the same. Each install differs through its manifest,
source selections, credentials, local resume state, and resources inside the
owner's Cloudflare account.

Expected-income settlement has three states: paid, not yet, and can't tell.
Paid requires one exact payer deposit for the full expectation, available once,
with clear period evidence and no competing evidence or coverage gaps. One
deposit must identify one obligation; competing contracts or weekly dues within
the same invoice month remain uncertain. Excluded inflows and refunds from the
same payer are checked before allocation, preserving uncertainty and the upper
forecast when they conflict with an ordinary deposit. Month-only invoice evidence
cannot certify payment when that invoice month extends outside the requested
window; an earlier weekly or one-time due may otherwise be mistaken for this one. Partial,
multiple, oversized, prior-period, mixed invoice clauses, and memo amount or
allocation annotations cannot certify full settlement. A memo without invoice
wording must be a plain deposit description to support a new expectation;
unclassified descriptions stay uncertain. No matching deposit with
complete coverage is not yet; other uncertainty is can't tell. Each expectation
includes a plain reason, also included in its ready-to-say line. Cash remains
actual; uncertain overlap preserves the lower and upper likely estimates.

Schema 62 adds `fin_expectations`: document-backed, initially unconfirmed USD
contract proposals. These are durable metadata, included in current recovery
exports without changing historical inventories. They never write transactions
or balances. The `expected_income` tool joins confirmed expectations to deposits
through the existing effective-account reader, keeps cash and likely remaining
income separate, and returns partial figures with named gaps. It also reads a
bounded three-month deposit history and lists evidenced monthly repeats as
likely income separately, without duplicating exact-payer confirmed expectations.
Possible payer-name overlap stays visible. Current cash and optional history
have independent read budgets, so history overflow cannot discard current cash.
Only dates attached to invoice wording establish a payment's invoice period;
processing dates cannot override it. Unsupported invoice evidence remains
uncertain even for a newly starting expectation; it cannot fall back to absent
evidence and certify settlement. Ambiguous continuing-invoice
settlement keeps an uncertain status and lower/upper estimates. Owner-confirmed
notes count with their source date. Its bounded v1
extractor uses existing keyword search and requires a complete explicit terms
block and reliable document date; unsupported terms remain visible for review.
Tool registration and an explicit owner confirmation surface are integration
work, not implicit authority granted by extraction or by reading a forecast.

## Unattended source ingestion (schema 86, offline candidate)

`source_ingest` is an isolated machine capability, issued by the owner through
the existing grant action. It cannot be combined with human capabilities. Only
the credential hash is stored; expiry and grant/credential revocation use the
existing grant lifecycle. A nullable JSON binding on `grants` names one exact
registered `upload` or `custom_api` source, a slash-terminated source-ID prefix,
client label and entity slug. No existing grant gains authority from migration.

The token uses `X-Admin-Key` exclusively at
`POST /api/agent/brain/ingest/batch`. It grants no search, document fetch, money,
health, single-ingest, registry, drain, administration or deletion access.
Zone reassignment cannot widen the binding. Missing, malformed or unreadable
constraints deny admission. The route bounds the complete UTF-8 body to
1,048,576 bytes and 1–50 envelopes before calling the existing batch writer,
which retains its aggregate content and D1 statement-budget limits.

Every envelope must match the source, prefix and client/entity labels before
any mutation. Existing matching identities must retain the same labels and have
unverified text/date flags; trusted or differently labeled evidence requires
owner review. Agent reports cannot assert reliable extraction/dates, original
byte receipts, lineage or family provenance. Native QuickBooks custody remains
owner-only. These reports are unreconciled document evidence, not ledger rows
or a new authority for monetary answers.

After admission, the shared D1 batch pipeline owns secret scanning, conservative
provenance, applicable owner-removal checks, upsert/replay, indexing debt and
resumable finalization. The upgrade write pause covers the new route. Receipts
contain submitted scoped identities, statuses, counts, safe labels and retry
codes; they never return stored content, prior revisions or raw database errors.
Whole-batch authorization precedes writes; content processing remains resumable
per document and does not promise an all-or-nothing batch transaction.

## Deployment model

```text
Source systems and local files
           |
           | local extraction, quality checks, credential refusal
           v
brain CLI on the owner's machine
           |
           | HTTPS with this brain's admin key
           v
Cloudflare Worker in the owner's account
      |                         |
      | durable text/metadata  | derived semantic vectors
      v                         v
     D1  ---- vector outbox -> Vectorize
      |
      +---- FTS5 keyword index
```

Normal owner setup and updates start with a per-install named Cloudflare browser
profile in the operating-system credential store for control-plane work such as
verification, provisioning, deployment, migration, and Worker secrets. Pinned
Wrangler 4.131.1 cannot request Vectorize permission for that profile. Its
read-only preflight therefore fails closed at the Vectorize read and may offer
an explicitly selected, account-scoped API token before any mutation. A saved
token is named by account and protected-store location, described as possibly
old or revoked, and reused for update, deploy, and verify. Only an interactive
recovery choice asks before using it. Scoped API tokens otherwise remain
limited to explicit automation, recovery, and older manifests.
Routine use goes through the deployed Worker with the Brain's own admin key.
Removing the control-plane profile or revoking a recovery token does not disable
retrieval, health, ingest through a configured domain, evaluation, drain, or
reindex.

The standard backend is D1 plus Vectorize. Legacy Supabase adapters and
migration tools remain so an existing corpus can be moved or temporarily
compared, but they are not a separate product tier and are never selected from
corpus size alone.

### Shared product versus one install

| Shared installer | Per-install instance |
|---|---|
| CLI, Worker, migrations, connectors, tests | Manifest and Cloudflare resource IDs |
| Manifest schema and public template | D1 database, Vectorize index, Worker, routes |
| Extraction, safety, retrieval, and evaluation logic | Source policy and resumable ingest state |
| Public docs and onboarding | Durable admin key and Google OAuth record |
| Blank eval template | Private golden questions, baselines, reports, receipts |

Instance material never belongs in the published package. A manifest is not a
secret, but it can still identify an owner and infrastructure, so it receives
the same packaging caution as private evaluation data.

## Code map

Ledger ownership selection uses the confirmed owned-entity join before account
nickname matching. Business entities supply business scope; person and household
entities supply personal scope. Ownership words remain constraints inside compound
hints such as "business checking" and "company savings". Possessive wording is
outside the supported 0.4.27 scope. Unmatched remaining
words cannot restore accounts outside that ownership denominator. A residual
nickname selects within it; an unresolved residual yields no figure. Conflicting
ownership words fail closed. Other kinds and conflicting linked members stay
unknown. The shared ownership resolver retains selected accounts, unknown accounts
and an empty-selection status. Readers preserve that denominator, unknown ownership
prevents a complete scoped answer, and empty scopes never widen to all accounts.
Outside an ownership scope, an unresolved nickname retains the existing broad
single-reading answer and its explanatory note. Explicit multi-operand scope
plans still refuse unresolved nicknames before reading activity; ownership
selection cannot bypass their inventory fence or authorize an exact difference.
Committed plans retain exact entity/account identities before generic compound
ownership readings, including names made from ownership and account-type words.
A known type-word identity outside the ownership set cannot widen to that set.

| Area | Primary files | Responsibility |
|---|---|---|
| CLI lifecycle | `brain.mjs`, `doctor.mjs` | Dispatch, setup, control-plane calls, command UX, health, ingest orchestration |
| Worker data plane | `worker/src/index.js` | Authenticated routes, retrieval, answer generation, admin operations, scheduled drain |
| Storage | `worker/src/lib/store.js`, `store-d1.js`, `supabase.js` | Backend selection, D1 and legacy storage behavior, vector outbox, source lifecycle |
| D1 schema | `migrations/d1/` | Append-only schema and data migrations |
| Extraction | `ingest/` | File walking, format extraction, quality checks, dates, splitting, batching, resume state |
| Google and Microsoft sources | `connectors/google-auth.mjs`, `google-drive.mjs`, `gmail.mjs`, `google-calendar.mjs`, `microsoft-graph.mjs` | OAuth storage and source-specific listing, cursor, export, and envelope logic |
| Local operations | `operations/` | Admin-key persistence, Claude owner-workspace guidance, and macOS unattended scheduling (Drive, iMessage capture, watched folder) |
| MCP | `components/brain-mcp.mjs`, `brain-mcp-calendar.mjs`, `brain-mcp-runtime.mjs` | Tool surface and runtime resolution of the current durable admin key |
| Acceptance and eval | `acceptance.mjs`, `eval/`, `report*.mjs` | Install checks, retrieval measurement, regression comparison, owner-facing reports |
| Migration | `migration/` | One-time Supabase corpus and message-session import |
| Support evidence | `support-journal.mjs` and CLI failure handling | Privacy-safe local issue classification, retention, preview, and export |
| Product contract | `manifest.schema.json`, `templates/`, `README.md`, `docs/`, `onboarding/` | Configuration shape, current capability claims, and operating instructions |

`brain.mjs` is currently large and contains several command domains. New work
should move toward focused command modules with explicit arguments and injected
dependencies. Preserve behavior with characterization tests before extracting a
live path.

### Supported package surface and local trust boundary

`brain-installer` is a CLI-only package. Its supported executable surface is the
fixed `bin` map in `package.json`. The package has a closed `exports` map, so the
package root and all package subpaths are unavailable through Node package
resolution. Files under `operations/` and `scripts/` are implementation details,
not supported import APIs. In particular, the v0.4.8 recovery ceremonies must be
entered through their installed fixed command entry points. Direct internal
imports and dependency-injected runners are test and implementation seams, not
operator authorities.

This boundary constrains package consumers. It is not an operating-system
sandbox against arbitrary code already running as the owner account. Such code
could call the credential store or provider independently of this package. Field
proof therefore requires an owner-controlled machine, the reviewed package and
commit, and the fixed command entry points. A same-user machine compromise is
outside the ceremony's proof claim.

## Install and upgrade lifecycle

The private-package update parent takes the canonical lifecycle lease and
captures, persists and verifies the current user's daily-task pause before npm
runs. On Windows this includes historical daily bridge and separate accounting
tasks through the normal update's full owned-task inventory. npm uses a separate private prefix, an empty user npmrc and an offline
cache. Signed package rows must read back exactly before a same-volume rename
replaces the CLI; the original runtime stays in the private staging directory.
The child adopts the occupied lease and the saved original task snapshot.
Its bounded outcome receipt records whether remote dispatch started. A failed
install leaves the original CLI in place. A proved pre-dispatch child failure
restores and hashes the entire original runtime before restoring the task's
original enabled state. All pre-dispatch task restoration stays with the parent.
Every captured scheduler must restore exactly before its transaction and fence
can clear. A failed task restore retains original enabled intent for retry.
The private staging directory also contains a saved executable recovery entry
and a durable swap-phase journal, independent of the renamed package. A denied
restore puts the verified candidate back when possible. After process loss,
the saved entry reacquires the canonical lease and restores exact original
bytes only with pre-dispatch authorization; it never clears scheduler recovery.
Missing dispatch proof, possible remote changes or
failed rollback keep recovery material and never authorize enabling imports.
The release workflow separately requires an approved Ed25519 offer public key
and a matching approved signature over the synthetic fixture. Either missing
proof holds publication; a generated test key cannot establish trust. Public
metadata authoring has no key handling, and the stdin-only signer is the only
signing path. The child updater receives an explicit environment allowlist
separate from npm's installation environment. Windows directory sharing locks
have bounded retries only while the source remains and the destination is absent.

`brain setup` is intentionally ordered:

1. Run local preflight checks, including a signed-in Claude Code CLI for an
   owner-machine install and pinned Wrangler 4. A deliberate `--no-connect`
   technician-machine install keeps Claude advisory on that machine.
2. Approve the named Wrangler profile. Setup replaces expired device codes
   up to twice, then reads the account roster through the approved profile.
   Setup verifies the sole or selected account and confirms its Workers Paid
   plan before checking product access or reserving a web address. The same account-bound
   plan prerequisite applies to resumed, recovery, and automation setup.
   Create or resume the manifest, declare durable admin-key storage, and
   prepare the exact desired key before provisioning the Brain's resources.
3. Provision D1 and Vectorize. A new install with no existing Worker can migrate
   and deploy directly. A resumed D1 install with an existing Worker first
   captures a required bookmark, deploys and verifies the paused compatibility
   Worker, and requires one authenticated same-response proof of the exact new
   version, paused writer mode, D1 binding, equal vector totals, empty queue,
   and query readiness. A mismatch stops before the old-invocation wait and
   migration and leaves that Worker paused. Only an exact proof permits the
   declared 20-minute old-invocation window, migration, and active deployment.
4. Persist and read back the admin key, set Worker secrets, and verify health.
5. Register locator-only MCP entries for supported AI tools with the local-only
   `owner-assistant` profile, then verify the advertised tool list includes
   curated write and diagnostics. When Claude Code is connected, write an
   owner-only `CLAUDE.md` beside the manifest with exact locators and safe
   approved-folder rules. Preserve an unrelated existing file.
6. Optionally ingest the first folder and report the vector backlog.

Deploy must happen before Worker secrets because Cloudflare attaches secrets to
an existing script. Health after deploy must observe the expected package
version, not merely any HTTP 200, because the previous Worker can remain visible
briefly during propagation. Setup saves a missing `brain.domain` after its last
deploy check and before keys and health. Upgrade keeps its execution copies
immutable and saves the address to the owner manifest after all verified stages.
Both use the existing subdomain/health identity proof and an atomic insertion
that preserves all other bytes. Existing domain fields are preserved. A denied
optional read uses already-held access without renewal and prints
`BRAIN_DOMAIN_NOT_SAVED`; it cannot escape to credential recovery. This warning
is not proof that subsequent address-dependent checks succeeded.

An update first establishes control-plane access through approved adoption or
sign-in repair. Authentication can refresh stored credentials, but manifest
adoption persistence, daily-import changes and deployment wait for proof of the
exact Worker's `ANTHROPIC_API_KEY` secret name when the resulting answer or
check setup uses Claude. Missing or unreadable names stop before those changes.
Preview can use a typed missing-key state to stop without a control-plane read;
older Workers need the names list. Preview uses only already acquired in-memory
access with renewal disabled. A durable profile alone is unverified because
pinned Wrangler's token command can refresh and persist credentials. Preview
never calls that command or a credential store. Neither path reads the key value. The remedy uses the masked Worker Secret
field in the dashboard, so a legacy model guard cannot block key repair.

The one-window Setup 0.4.36 installer used product ledger slot 73 for
`0073_installer_attempts`. Only its exact recorded SHA-256 prefix
`7de7b01371711747` is recognized as installer history. Read-only update preflight
excludes that row from the product prefix. After all ledger, checksum and writer
guards pass, migrate atomically moves the receipt to `(-1,
installer_0001_attempts)` and reads it back before applying product 0073 onward.
The installer table and receipt timestamp survive. New Setup databases use that
negative key directly; no other negative key, name or installer checksum is
accepted. Product migrations retain their positive, contiguous history.

Provisioning adopts only resources whose identity and stored install state prove
they belong to this client. Migrations are checksum-protected, append-only, and
restart-safe after every independently committed statement. A D1 upgrade
captures a required bookmark, saves and exactly reads back an owner-only local
receipt under `~/.brain/upgrade-bookmarks/`, then deploys and verifies the paused
compatibility Worker. Accepted pause-window queue work may complete through the
existing leased bootstrap-v2 protocol at that authenticated boundary, with a
15-minute/256-round bound and a fresh exact readiness proof. A modern paused
retry enters custody checks before this completion; active queued work still
refuses. Legacy, unreadable, or rebuild projection state cannot use the narrow
completion path. The update accepts one exact authenticated aggregate as the pre-migration gate,
waits the same old-invocation window, migrates, deploys active mode,
reconciles allowed provider secrets, waits for the new version, and records
the outcome. Standalone acceptance and the founder release canary retain their
hard gates, including answer-contract, money correctness and query-readiness
failures. Owner update completion is a separate result.

From the upload that closes the Worker until the update ends, a request that
only reads is asked again after 5, 10, 20, 40 and then 60 seconds, for five
minutes of busy answers in a row (`operations/patient-update-reads.mjs`). Busy
means HTTP 408, 425, 429 or 5xx, a timeout, a lost connection or a passing D1
fault. Every other answer still stops the update at once, a request that writes
is never repeated there, and only the verified later stages open the Worker.

Before an update can resume daily writers, its durable corpus witness must
still agree with the database. Known document loss or an empty inventory without
verified writer quiescence retains the recovery fence. A resumed, exact-runtime
checkpoint still re-proves schema, checksums, active health and corpus history.
The empty-writer proof precedes migration and active-runtime checkpoints, so a
failed first attempt cannot give a retry permission to bypass that proof.
After that structural boundary, update commits and reads back the version,
switches the tool launchers, restores the approved daily schedule and reconnects
the existing assistants. Assistant repair runs with control credentials
suppressed. Only then does it collect answer and connection observations.
The original approved control scope remains available for secret-name reads
and the private acceptance history; no new sign-in is started by a finish check.

Each finish observation returns passed, not_finished or mismatch. Independent
readers and each money question have separate 120-second budgets, with bounded
429/5xx retries. An expired acceptance reader cannot dispatch later requests or
publish a late result. Numeric disagreements and definitive negative citation
proofs remain mismatches; incomplete legacy receipts remain unverified. Both
non-passing states retain private evidence. Version, schema, daily and assistant
proofs determine Done and exit zero; pending checks never claim they passed.
Unexpected optional finish errors use that same completion boundary and queue a
recheck. A failed lifecycle lease proof revokes the boundary and still withholds
Done; a diagnostic or optional registration failure cannot revoke it.
The fixed mismatch help notice uses only the saved reply preference and the
existing Worker sender. One durable attempt marker prevents automatic resend
after a lost acknowledgement, and a matching receipt preserves confirmed status
on reruns. Missing reply preferences and failed delivery remain explicit gaps.

A private manifest-bound marker queues observations for the next daily pass.
After releasing its source lease, daily takes a new lifecycle lease, re-proves
the active runtime and repeats the pending observations. Previously passed
connection categories have private receipts so they do not require another
control-plane sign-in. The recheck never migrates, deploys, switches launchers,
changes a schedule or rewires an assistant. Changes in manifest identity or an
unavailable read keep the marker pending. Successful update completion resolves
only captured older UPGRADE_FAILED event IDs in that Brain's bound checkup view.
The unscoped historical journal, other Brain views, immutable original files,
unrelated issue classes and newer events are retained.

The forward updater persists private phase markers through the verified receipt
writer in `operations/update-progress.mjs`. Each marker contains only hashes,
a schema version and a closed phase name. A fully flushed staging directory is
renamed into place, so interrupted writes leave no trusted partial checkpoint.
The marker binds the exact manifest bytes and update-engine/Worker/migration
inventory. A verified active-Worker or completed remote phase can omit deployment
only after fresh account, checksum-complete schema, permitted version and
authenticated active-health proof. Pending version commits still run after
current acceptance. A configured cloud writer also requires an open write barrier. Provider,
projection, answer acceptance, versions, native daily definitions and existing
assistant connections are checked again. Earlier remote phases retry through the
existing guarded migration and cutover protocol. A marker never releases a fence
or certifies an answer. Completion is published after lifecycle cleanup.

Only the forward `brain update` lease opts into immediate dead-holder recovery.
It confirms the nonempty owner's dead PID twice under the existing reaper guard,
with exact token, timestamp and directory identity checks. Live owners, incomplete
publication, ordinary writers and executable rollback retain their existing
lease rules. No migration or owner-facing update flag is added.

Schema 13 changes that ordering only for an existing legacy
projection: after migration, the verified write barrier stays active while the
Worker rebuilds durable 1,000-row batches. A bounded number of disjoint provider
mutations may be accepted concurrently. Every row carries its D1 generation,
and exact `getByIds` readback must match that generation before the batch
receipt can be cleared. Only a fully verified projection permits the active
deployment. Direct `brain migrate` refuses a live D1 install that needs the writer
protocol migrations because it cannot prove that older Worker invocations are
quiescent. Rollback is explicit and does not pretend Vectorize is
transactionally restored with D1. It leaves the Worker paused until supervised
recovery recreates/rebinds a clean Vectorize index, because reindex cannot
enumerate provider-only post-bookmark ids.

Verified recovery keeps its stage machine provider-neutral. The disposable
Cloudflare adapter supplies the live boundaries and binds the reviewed
manifests to the exact D1, Vectorize, Worker deployments, runtime values, secret
names, package, implementation snapshot, private release golden, and deployment
receipt before source export or target access. For the fixed v0.4.8 campaign,
the plan also carries an operator-approved continuous Vectorize
mutation-quiescence claim. It covers the exact target from its creation or
provisioning through acceptance of the final active composite proof and
includes every dashboard, API, Wrangler, token, and non-campaign writer
surface.

D1 remains the durable authority. FTS and Vectorize are rebuilt derived state.
Recovery control files contain fingerprints and bounded evidence only. The
owner-only SQL export is the sole encrypted provenance artifact that contains
corpus data. The Vectorize drain owner and expiry are invocation-local
coordination, not recoverable state. Recovery therefore excludes `install_state`
from the raw provider export, recreates its reviewed singleton row with lease
and mutation fields forced to SQL `NULL`, a corpus-derived bootstrap
status/epoch, and the exact `MAX(chunk_uid)` high-water. It resets the derived
outbox generation and bulk-bootstrap base to zero, forces the bootstrap protocol
to `NULL`, and excludes provider-specific queue and batch receipts before
hashing the remaining durable data. Exact older migration prefixes remain
offline-inspectable only. The field runner requires the package's exact current
migration prefix on source and restored target before export, current bootstrap,
or promotion.

Projection completion is set equality, not count equality. The adapter pages
all non-null D1 `chunks.vector_id` values and every provider Vectorize ID,
requires the two complete sets to be identical, and fingerprints that set. It
also brackets the check with the provider's processed mutation watermark and
requires the stable watermark mutation ID to equal the Worker's verified
projection barrier. The D1 snapshot, outbox, exact Worker execution, ID set,
watermark, and barrier are captured repeatedly while paused and again after the
active deployment. Before the promotion request, an owner-private durable
promotion-intent receipt binds those proofs, the exact active version, command,
plan, implementation, wrapper, and quiescence approval. A lost deployment
response can be reconciled only to that exact already-active state; it never
authorizes a blind retry.

Source export verification and final target evaluation each capture a complete,
role-and-resource-bound D1 deletion-state fingerprint. It includes migration
checksums, integrity, table and schema inventory, raw durable and FTS
shadow-table bytes, the exact reviewed SQLite sequence rows, and FTS count.
Release evaluation is a declared `isolated_target_audit_write`: every
non-`llm_call_log` durable table and sequence must remain byte-for-byte
unchanged. `llm_call_log` may only append sequential rows within the reviewed
labels, model, call bounds, and time window; its own SQLite sequence must match
the final row ID, and every captured cost field must be nonnegative. Because a
lost evaluation result can still have appended usage rows, the recovery journal
refuses an automatic second attempt.

The v0.4.8 deployment seam uses
`cloudflare-disposable-deployment-transport.mjs` as its sole Cloudflare HTTP
layer. The split `brain-v048-disposable-deploy` dispatcher opens only the source
for the source phase, then opens the target only after the source and fixed-seed
receipts exist. Local preview has no provider access or writes. Preflight uses
GETs and writes one private receipt. A2 can mutate only the source and A4 only
the target. Every POST is preceded by a durable ambiguity journal; a confirmed
prefix may resume explicitly, while `sent_unconfirmed` always refuses. Exact
version-ID readback closes uploads, while exact deployment-ID readback closes
traffic deployments. The source and target semantic receipts bind the exact
Worker identity and reviewed code generation and prove
closed network surfaces: the workers.dev identity, previews disabled, and no
routes, custom domains, schedules, tails, extra Worker exports, assets, or
logpush. Target
preflight and final receipt also prove complete campaign custody by checking
that no traffic-bearing non-campaign Worker binds either campaign D1 database
or Vectorize index, and they preserve the exact continuous mutation-quiescence
claim.

The separate v0.4.8 teardown is receipt-bound and mutation-capable only for the
two fixed campaign roles. It requires the completed recovery plan and state,
source and final deployment receipts, both stored D1 deletion fingerprints,
the exact Worker generations, continuous Vectorize mutation quiescence, and a
second operator-attested lifecycle-quiescence interval spanning the first
source preview through final target absence proof. Source teardown must finish
and seal its private receipt before target preview. Each role deletes strictly
Worker, then Vectorize, then D1, with adjacent full-campaign custody reads and
exact absence checks after each mutation. Immediately before D1 deletion it
double-captures and matches the approved deletion-state fingerprint. The source
D1 admits no writes from accepted `verify_export` evidence through its teardown
commit; the target D1 admits no writes from accepted `verify_eval` evidence
through its later commit. This separate D1 evidence freeze includes audit-log
writes and is not implied by either lifecycle or Vectorize quiescence. Ambiguous
provider results or any D1 drift stop without being reported as cleanup success.

The deployment, recovery, evaluation, and teardown implementations are
packaged or locally fixture-tested only. They have not completed the named live
Cloudflare campaign and do not authorize deployment, deletion, release, or
customer action.

## Present originals with unread contents (offline candidate)

Local-folder and Drive readers keep a versioned `unread_inputs` queue in the
existing private source checkpoint. Exact source identities stay local; entries
hold closed reasons, original availability, observed page/attachment coverage,
attempt counts and a supported recovery action. Unchanged scans, unsupported
formats, large originals and partial readings wait for review. Transient
extraction failures get three attempts across refreshes, then wait for review.
A local or full Drive pass attempts at most ten queued recoveries; the existing
bounded Drive feed retains its own admission budget. Healthy siblings continue.
Changing the original revision or approved OCR policy permits a fresh attempt.
A complete readable replacement clears its entry only after stored acceptance.
Existing closed Drive reader failures join the queue on the next quiet check.
A folder walk that finished apart from a few unreadable files keeps the files it
saved, reports how many are left and leaves the daily slot open for another try.
A file that was never stored leaves the queue once a whole walk no longer finds
it in the folder.
An explicit owner reset can request one retry per held identity in that run;
ordinary retries remain bounded. A complete OCR reading clears unread work
while its machine-derived text remains unverified in answer scoring.

Mail bodies remain readable when an attachment cannot be read.
The Gmail and IMAP extraction-policy fingerprints change so older accepted mail
is rechecked through the existing resumable mailbox path.
The supported recovery is to save attachments to a selected folder or Drive
source and load that source. Loading an unrelated file cannot certify that a
particular attachment was recovered; the original gap remains until proved.
Gmail attachment reading does not authorize OCR spending. OCR keeps
its existing approval, page and daily cost limits.

An owner sees one number of unread Gmail attachments. `attachmentCount` in
`owner-source-status.js` makes it for the page, the checkup, the phone guide and
the status answer, from the attachment records among the newest 20,000 saved
documents (`readUnreadAttachments`). Mail reports, calendar entries, contact
cards and signatures are left out by their MIME type. The daily report about a
mail domain is a plain zip, so it is known by the fixed form of its name. A
signature picture is known by coming back: small, the same type and the same
number of bytes, in three or more mails of one sender. Any other picture sent as
a file stays in, because it can be a photo of a bill. What is left out is still
told when the owner asks which attachments were not read. The load counts emails, not files, so its count never stands beside
that number. When the records do not explain it, the number reads "at least". A
view that does not look at the records says only that some could not be read.

Source receipts carry only closed aggregate counts, encoded beside existing
omission evidence in `sync_runs.refusal_reason`. The Worker acknowledges the
committed aggregate, and the client rejects a silent older acknowledgement
while preserving its private queue. No migration is needed.
Inventory and checkup expose those counts; local health reads adjacent private
checkpoints with bounded regular-file reads. Relevant unread inputs add a plain
missing-evidence explanation and cap internal document/answer scoring at 69.
They do not prevent an answer. Owner answer text retains its five-part contract
and does not print confidence labels or percentages.

## Ingest lifecycle

The local Gmail reader (Mac and Windows) verifies MIME children independently of their parent body. MIME tree paths supply child identities;
the registered mailbox source remains the zone and removal boundary. The child
title is the citation origin (attachment filename, sender, email date), with
sheet/page labels in extracted text. Scanned provenance retains MIME, byte size,
original SHA-256, parent link and sent/received dates. A same-source byte root
prevents reattached copies from adding independent corroboration, while physical
message families remain separately removable. This does not establish
cross-source dedupe or extend the path-only original-receipt signing contract.

One RFC 822 reader decides what a mail says, for `.eml` files and for every
local Gmail message. Gmail's list of parts is written as a small RFC 822 mail
for it, with every file as an empty part under its name. The same mail therefore
reads the same in the raw and the structured form, whether Google sends the text
as it was written or as UTF-8. When the parts do not add up, or a readable file
comes with neither bytes nor an address, the whole mail is read raw.

The historical file pass covers the configured Gmail period with an independent
page token, frozen upper bound and time allowance. The local queue stores up to
512 message and part pairs, ordered by receipt time, with a refill pointer.
Mail cursors and removal review proceed before child delivery. Missing content
still limits coverage. The local health snapshot retains counts and closed
reasons tied to the exact checkpoint file. Real-mailbox proof remains pending.

Generic single-document, batch, owner-upload, and owner-note entry points share
one registered-source custody check. Only an authenticated owner may file into a
registered QuickBooks source, including overwrites. Non-owner admissions resolve
the source kind from D1 before staging; a failed registry lookup aborts the write.
Envelope metadata cannot confer provider authority. The reserved owner-note route,
provenance, scope, and credential-scanning rules still apply independently.

All producers converge on the same document envelope and batch write path:

```text
list or walk
  -> enforce private paths and source exclusions
  -> extract text
  -> judge format and content quality
  -> scan the complete logical document for credential-like material
  -> split oversized content into one document family
  -> send bounded authenticated batches
  -> validate every per-document receipt
  -> save accepted, skipped, refused, failed, and removal state
  -> advance a remote cursor only after the run is complete
```

Calendar keeps revision-bound credential safety omissions in private local state.
Only a locally confirmed safety omission permits cursor progress; unrelated send
refusals, transport failures and unverified cancellations still hold delivery.
Quiet incremental checks retain the omitted count until a clean event edit is
accepted or its cancellation is confirmed. These checks can be operationally
current with explicit missing evidence, but cannot prove complete history.
Daily Calendar lock waits, page reads and deliveries use the shared daily
deadline; checkpoints remain replayable after that deadline.
Answer scoring checks the latest Drive/Calendar/Gmail omission and failure evidence
even when an older complete sweep remains saved. Gmail safety omissions survive
quiet incremental windows until a later complete sweep proves coverage. These
gaps lower the internal assessment and name missing evidence in a normal answer;
they do not prevent an answer or add assessment labels to owner text.
An unclassified Calendar omission also survives quiet incremental windows until
a later complete traversal proves reconciliation; a zero-work window cannot
identify which earlier skipped event was resolved. Typed safety omissions retain
their narrower revision-bound edit/cancellation reconciliation path.

Gmail can also advance after every failed stored part is covered by a durable
logical-message retry identity. It retries those identities before new mail,
including during reset and full sweeps, and clears them only through the
existing acceptance or typed source-policy decisions. Temporary finalization
failures have up to five attempts per batch, with four retries shared across
the source run. This limits added retry backoff to 30 seconds rather than
resetting it per held group. Every later group still gets an initial attempt
and unresolved members require the same durable coverage before cursor advance.
The private per-source retry list stores ids only; the receipt stays incomplete until it is empty. A newly held
failure exits nonzero, while an unchanged backlog reports its held count.
The shared load report treats either an explicit incomplete result or a nonzero
held count as partial with no successful refresh.
Other source cursors and removal approval boundaries retain their existing
rules.

Gmail uses durable identity windows for incremental history and bootstrap.
One invocation reads one history page with at most 1,000 identities plus 100
durable retries. During recovery beyond the first mailbox page, it also checks
the newest mailbox page for unseen identities. History transport stops at 256 KiB
before parsing. Larger responses enter checkpointed mailbox recovery. Bounded oversized
records use a digest-fenced page offset;
provider continuation tokens stay in private state, and the mailbox marker
stays before unread work. Accepted batches atomically checkpoint their suffix.
The runner verifies stored identities only in groups of 97 with `require_index`;
an older Worker or unfinished projection cannot widen this read or use the
legacy documents scan. The first load of a new Brain waits for its projection
(see Indexed source-family inventory). Scanner/policy recovery first walks mailbox pages,
then walks stored families in separately checkpointed indexed 1,000-family
pages, classifying omitted old items without inferring deletion from absence.

Inventory preparation saves a fair offset in the fenced window, retaining no
presence or absence evidence across runs. It spends at most one third of the
remaining daily budget admitting indexed groups, with each request/retry also
bounded by the overall deadline. Only freshly checked identities enter message
work or absence-based bookkeeping. Unvisited work remains in the window.
Missing policy/date evidence, item permission failures and preparation failures
retain the exact identity and visible reason in the durable fair retry queue;
they preserve prior copies and allow healthy siblings and later history through.
Account, auth and transport failures still stop the run. Pending retries keep
coverage incomplete and prevent scanner certification of retained old content.

The daily consumer drains at most 32 Gmail windows under its runtime budget
and stops when the history, window and retry state show no progress.
Closed unreadable content outcomes settle once and retain stored copies.
An isolated read that fails on five invocations moves to visible review, so
later mail can continue while the coverage gap remains open.
One ordered per-message boundary observes metadata, policy, download,
extraction, admission, split preparation, send, retry and family settlement.
Read-only acquisition overlaps up to eight messages until Gmail signals a
quota limit. A run-wide queue lets in-flight reads settle and serializes later
Gmail requests across windows. Quota waits honor Retry-After and exponential
backoff with jitter within a two-minute cumulative wait and the run deadline.
Exhausting that budget defers the source with its remaining work checkpointed.
Each logical message flushes its own bounded parts and saves accepted state
before the next deadline check, so later slow reads cannot discard an unsent
healthy prefix.
Each validated accepted part also saves an exact message/revision/index/content
hash receipt in private `gmail_part_progress` state before another dispatch or
finalization retry wait. Restart regenerates and scans the logical message,
then reuses only matching receipts whose exact content hash and complete active
chunk range read back from current D1. The owner-only `ingest-part-proof` route
reads at most 50 exact identities per snapshot, with the schema-52 database
instance, generation and random fork nonce. A restored or imported database
cannot inherit local acceptance from family presence or equal counters. Missing
parts are resent; intact parts are reused after fresh proof. A changed revision
restarts that message alone. Logical acceptance, cursor settlement and
obsolete-family review require a final current readback of every part, including
zero-send settlement. This bounded finalization finishes the in-flight write
before the next admission deadline. Complete Gmail and Drive version receipts
retain private part proofs and revalidate them before an unchanged shortcut.
Both connectors audit the entire private accepted-version map, including entries
behind saved window/page offsets and entries absent from the current provider
feed. The shared bounded recheck binds its continuation to the current database
instance, mutation generation, random nonce, policy and exact acceptance map.
Drive requires the same marker throughout its recheck. Gmail can resume an
unfinished pass across a forward generation on the same database with the
same acceptance set. A database change, generation decrease or ambiguous
nonce restarts it. An unfinished recheck keeps coverage incomplete; a missing part atomically
invalidates acceptance and saves an exact retry identity before cursor settlement.
Gmail admits and accepts current-window mail before the historical recheck,
excluding receipts freshly verified in that run. Each slice groups up to 50
part identities per request and uses up to one third of the remaining
deadline, capped at two minutes. Its durable coverage hold does
not pin a settled history window; missing historical parts and unproved legacy
acceptance survive as exact retries for later admission. Drive retains
a separate recovery queue through page advancement and quiet later feeds.
Legacy page prefixes without exact proof rewind to their first unconfirmed file.
Legacy receipts without exact proof replay through the normal writer. Missing active chunks
prevent that writer from returning an unchanged no-op.
With capacity for P accepted parts per invocation, N unchanged parts settle in
at most `ceil(N/P)+1` runs, allowing one initial zero-progress interruption.
This bound assumes successful receipts and enough budget for preparation and
P sends. Lost responses or local durable-write failure retain uncertainty and
may require idempotent transport replay; they are not acceptance proof.
Ordinary entry failures save a visible reason, failure class and record version
with the exact retry identity. Account, authentication, transport, lease and
durable-state failures stop the run. Policy-read prefixes and resolved skips
checkpoint; a deadline flushes any buffered resolved outcomes. Failed
retry identities rotate behind unvisited work. Deferred work
resumes on the next scheduled daily run. No automatic removal is authorized
by load or daily. Gmail records removals as durable owner decisions while
continuing additions and advancing completed windows; exact preview and separately
approved apply remain available. Kept decisions cannot stop the daily run.
Retries and unread history keep source coverage incomplete; pending decisions
still prevent a complete-history or new scanner certification. Single-part replacements issue no reconciliation. Split families
retain protected current parts and bounded owner reviews. See
`docs/gmail-bounded-rollout.md` for backup, readback and rollback ordering.

Partial indexed inventory can add or confirm an owner decision. It clears an
absence-based decision, accepted marker or reconstructed skip only when that
exact identity was checked in the current invocation and proved absent.
Unvisited decisions survive both history advancement and subsequent prefixes.
The fault sweep and checkpoint deadline sweep are in
`test/gmail-entry-sweep.test.mjs`; both have positive and global-stop controls.
`test/gmail-part-resume.test.mjs` exhausts every recurring prefix capacity for
N=1 through 50, including an initial deadline before the first send, and tests
the real daily/load runner with default three-part geometry and finite budgets.

Local OCR planning stops before the mutating half of this lifecycle. `brain
ocr-preflight <manifest> --path <folder> --json` runs the same link-refusing
walker and PDF extraction boundary with an explicit null OCR callback. The PDF
extractor's closed observation now survives `extract()` and `prepare()` even
when a scan is refused for having no text layer, preserving its authoritative
page count without parsing human error prose. The operation module receives
only these content-free observations and produces an exact aggregate schema.
It reports known scan-only documents/pages, per-document-cap eligibility,
cost/time ranges for the exact reviewed default model, the manifest cap, the
unrounded-high full-cap comparison, and typed uninspectable cases. A nondefault model
or pricing-contract mismatch is unpriced rather than estimated at the default
model's rate. Remaining shared daily budget and actual affordability are unknown
because this local command deliberately does not ask the Brain for today's model
spend. Traversal gaps cannot read as zero, and adjudicated source-policy or
external-junction subtrees do not read as in-scope gaps.

The command is outside the process-wide Wrangler credential session and never
loads the admin key, source state, checkpoints, or cursors. It has no OCR,
application HTTP, application key-store, receipt, or application-controlled
write call. Reading a cloud-synced local file may cause its operating-system file
provider to hydrate it. Provider network, credential, and filesystem effects are
therefore explicit unknowns. A state-bound SHA-256 fingerprint commits to the
private root identity, PDF byte receipts, exact OCR model, versioned pricing
basis, policy, observations, and skip set; only that fingerprint and aggregates
leave the boundary. It is groundwork for a later approval flow, not
authorization to perform OCR.

Live OCR is page-idempotent across the installer and Worker. The installer
hashes the exact source, source item id, page index, model, prompt, and rendered
page bytes into one opaque request identity and retains it across the 60, 90,
and 120-second bounded attempts. Identical bytes in different documents remain
independent. Migration 0047 adds `ocr_page_requests`, which the Worker claims
before calling Workers AI. A short pre-call reservation may be reclaimed after
exact expiry; an exact transition to `in_flight` closes that window before the
billable call. An active duplicate returns 425 without starting another model
call. The installer polls that state with backoff inside the active deadline;
425 is not an attempt and carries a bounded polling wait. An in-flight receipt
with no final response may start one recorded replacement call only after its
full 15-minute ambiguity window. Before the first attempt, the installer
derives one AES-GCM replay key with a domain-separated hash of the exact private
page identity. That key is not persisted and cannot be derived from the durable
request ID alone, but a later source pass over the same page can reproduce it.
Owner image uploads derive their replay key from that same private page
identity, so the same upload can recover after a later ingest failure even if
the Brain admin key rotates. Only a verified 200 response with nonblank
transcription text bound to the exact request ID becomes a completion. That
completion keeps a permanent, content-free, identity-bearing tombstone with
only a response hash, status, bounded numeric usage, source acknowledgement
time, and bounded re-read count. It may also
keep ciphertext that the matching replay key can open. The source acknowledges
the page on that same receipt only after the full logical document family has
been stored and reconciled. The consolidated migration 0047 includes that
acknowledgement and the one-re-read bound on the original receipt. Until acknowledgement, cleanup
never prunes the ciphertext,
including after the former seven-day expiry, so a response that finishes after
every client deadline remains replayable without a second model call or durable
plaintext. After acknowledgement, expired ciphertext may be pruned. Any
completed receipt whose ciphertext is missing, mismatched, malformed, expired
after acknowledgement, or undecryptable can be rearmed once in that seven-day
window. The one-call decision uses the same exact compare-and-swap for every
unusable handoff. That replacement clears the prior acknowledgement and is
recorded by the `ocr_reread_after_expiry` receipt field and counter, which the
installer reports in its load summary. Its fresh ciphertext remains until a
fresh source acknowledgement. Owner upload carries the opaque request ID in
its private content-free intent and acknowledges only after exact ingest and
finalization readback. It preserves active reservation, ambiguous-call,
failure-backoff, and rolling-cap 425 receipts through the owner response with
their bounded delay, pending flag, and rolling call count. A replacement with
no ciphertext waits for the next bounded window instead of looping or becoming
a permanent hold. Provider 4xx and 5xx results, terminal model errors, empty
text, malformed replies, and all
other definite non-successes retain the model-started receipt but record that
the call ended. They become eligible for one compare-and-swap replacement after
a 60-second backoff, never a replayable completion. The same consolidated
migration 0047 durably retains the last three model-call start timestamps. A page can start at most 3
calls in any rolling 24 hours; after that it returns a typed 425 until the
oldest start leaves that rolling window, and the load report counts held pages
plainly. Rows from the initial fixed-anchor implementation retain their full
count at the latest known receipt timestamp until the next accepted start
rewrites the exact timestamp array. Exhaustion is bounded but never a permanent hold. A legacy
stored non-success follows
the same compare-and-swap replacement path as an unusable handoff. Each
ambiguity or backoff window can authorize at most one replacement call.
Neither the key nor plaintext, plaintext source locator, file name, or
plaintext document identity is stored, and this table is not part of a recovery
export.

Every idempotency-evidence failure, non-timeout transport failure,
authentication failure, malformed reply, unknown HTTP status, and Worker or
model 5xx is a system-level source stop. Only a validated transcription can
reach the local content-quality decision that may definitively refuse an
unreadable page. The client preserves the prior revision, sends no partial
replacement, enters no removal plan, and withholds both the cursor and
terminal-ready source receipt.

After the last timeout, the installer probes `/health`. A failed probe stops
the source run with its existing resumable marker. A healthy probe records the
page and document as `ocr_page_timeout`, continues the pass, preserves any
previously stored document revision, clears the accepted source marker, and
withholds a remote cursor so the same document is checked again next pass.

`ingest/outcome.mjs` is the shared source-level result contract. Only
`completed` is success-shaped. `partial`, `unavailable`, `retryable`, and
`refused` carry distinct flags, and a dry run carries no ingestion outcome.
`test/ingestion-contract.test.mjs` applies that contract across folders,
Calendar, message capture, source planning, cursor settlement, document
families, and deletion planning. It is an automated conformance gate, not a
real-source acceptance receipt. `brain load` prints the full sweep first, then
returns non-zero when any enabled source is unavailable, retryable, refused, or
partial; disabled and push-only sources remain explicit non-error skips.
The iMessage, WhatsApp, and iPhone-backup command adapters report submitted,
accepted, and refused conversation counts separately. A refused conversation
therefore makes the sweep partial instead of being counted as present. Their
dry runs count the conversation documents they would submit while sending no
request and writing no resume state. An explicit `--limit` is also partial,
whether or not the current source had more records beyond the bound. Refusal
receipts keep a redacted reason for audit without storing the refused content.

Local and remote state is saved adjacent to the manifest as
`.brain-ingest-<source>.json`. Content hashes and source versions make reruns
resumable. A failure stays retryable. Drive defaults to bounded add/update-only
change-feed ingestion. With no saved token, the first run seeds a token without
walking or changing existing indexed documents. Existing tokens survive policy
changes, old full-sweep dates, reset, and errors. An expired token stops visibly;
it never silently triggers a walk or reseed. `--full-walk-review --dry-run` explicitly
opts into provider-only comparison. Mutating full walks are refused.
For Gmail, a recoverable Worker part failure adds the exact logical message to
the private `gmail_retry` map before the history cursor can advance. The source
receipt stays failed, and the next incremental run retries that map even if the
provider reports no new history. Acceptance or a typed current source decision
clears the entry; malformed retry state stops cursor settlement.
Gmail credential refusals remain measured in `docs_refused` but do not make a
run fail when they are its only non-accepted outcome. The ready receipt records
the count in its detail and keeps `complete_sweep` false, because the Worker
does not credit a complete history sweep with refused documents. Its explicit
completed-check flag and closed credential-refusal aggregate do certify current
source freshness, including refusal-only runs. The identity-only private refusal
map prevents repeated body downloads under the same policy. Owner output uses
`GMAIL_MESSAGES_REFUSED` with its help link. Failed parts,
durable retry backlog, missing history or label proof, and other non-policy
skips remain receipt gaps.
The shared provider runner (Microsoft, Slack, Notion, Dropbox, HubSpot and
QuickBooks) treats a complete set of known credential-scanner labels as a
permanent refusal for that content. Microsoft can also defer a known calendar
event whose required fields are incomplete. That event stays queued for retry
instead of becoming accepted content or a deletion. Exact batch acknowledgement
remains mandatory. Unknown labels or reasons, custody refusals, missing
identities, failed members and transport errors keep the cursor. A completed
walk containing only accepted items and these closed omissions can save its
cursor and close ready with a partial coverage outcome.

The versioned `provider_withheld_v1:` aggregate in the existing
`sync_runs.refusal_reason` column has a closed reason map:
`credential_detected` for every shared provider and
`calendar_event_incomplete` only for Microsoft. Every count is positive and the
canonical reason-map sum must equal `docs_refused`.

Dropbox additionally carries the seven closed `dropbox_file_` extraction causes
from its live journal inventory. Their exact sum and the saved terminal provider
boundary can prove a current folder check while the durable unread revisions
still prevent complete-history and answer-completeness claims. These causes
cannot certify another provider's check.
The Worker's Dropbox receipt acknowledgment identifies this coverage contract.
The installed background loader requires that exact version before provider
access, preventing an older Worker from accepting gaps it cannot score safely.

Source inventory projects that validated aggregate as `docs_withheld` and `withheld_reasons`, and retains
the most recent aggregate as `last_withheld` across bounded receipt pages. Daily
verification requires the completed walk and saved provider boundary, carries
the exact map into its source receipt, and renders credential review separately
from calendar retry. A withheld-only check advances the source's last-read
timestamp, just like a verified quiet check, so health and source status agree
on operational freshness. It advances no accepted-document timestamp or
complete-history claim. Other connectors retain their refusal
behavior.
Daily status displays validated withholding aggregates independently of that
completed-check predicate. Failed and unfinished receipts retain their measured
count and closed causes; a missing valid cause map falls back to the measured
count alone. Neither display path authorizes freshness or a completed-run claim.

Mutating local-folder, Drive, Gmail, and Calendar runs share one cross-platform
owner lease keyed to the canonical adjacent source-state path. The lease is
acquired before credential or network access, checked before every document or
batch send and before each OCR, removal, state, and source-receipt mutation,
and released in `finally`.
Direct commands, scheduled children, and `brain load` enter the same writer
boundary exactly once. Legacy provenance repair apply is disabled before this
boundary; any future repair executor must enter it. Its private owner token and heartbeat
allow an interrupted process to be recovered immediately only after the recorded
host/user digests match and the operating system proves its PID is gone. Age
alone cannot evict a live process, legacy record, or ownerless directory. Dry
runs do not take the lease because they write no state or source receipt.
Manifest-file symlinks resolve to the target before the state identity is
derived. A multiply hard-linked manifest is rejected before the runtime lock,
credentials, or network because it has no portable single adjacent state path.
Google source writers acquire that source lease first and then one shared
`provider:google` lease before opening the credential record. The Google OAuth
connect ceremony uses the same shared lease. A Calendar writer waits up to
twelve hours at this shared boundary when a long Google source or connection is
active, while retaining its own source lease. The provider credential therefore
cannot change during either run, another Calendar writer remains excluded, and
an unattended Calendar refresh can be delayed rather than dropped. Mutating
load preflight reads only credential-store metadata; dry-run connectors use a
full-record reader that cannot migrate legacy Windows or macOS storage.

The authenticated HTTP batch route preserves one receipt per input document.
For D1 it reads prior rows for unique document identities in one batch preflight,
so an unchanged 50-document safety rescan is one database round trip rather than
50 sequential reads. Each changed attempt owns a revision-unique pending marker.
When one document's complete stage fits our conservative 100-statement
transaction slice, its document row, old-vector queue, chunk replacement, and
new outbox rows commit in one
document-isolated transaction. Documents are deliberately not combined, so one
bad row cannot roll back a neighbor. A larger document retains the resumable
multi-call stage, slices derived writes to the same internal bound, and
keeps its pending-marker recovery path.

Binding round trips and paid D1 queries are different units. The normal maximum
50-document, one-chunk message request uses 53 binding round trips but submits
352 SQL statements. Before its first D1 read, the Worker reserves a deliberately
pessimistic statement cost for every eligible document and refuses a request
above 900 statements, leaving margin below Cloudflare's 1,000-query invocation
ceiling. A byte-valid request can therefore still receive a pre-write 413 with
guidance to send fewer or smaller documents; it never discovers that ceiling
after creating partial pending revisions.

Every chunk delete, chunk write, outbox write, and final commit is conditional
on still owning the exact marker. The compare-and-swap and one candidate-bound
freshness update commit together per touched source, followed by exact
readback. The refresh derives freshness only from markers that still belong to
that transaction, so an all-stale finalizer leaves counts and `last_ingest_at`
unchanged. The same atomic rule covers ordinary one-document ingest. A final
content hash by itself is not proof because same-content revisions can carry
different metadata. The CAS uses exactly one `UPDATE ... RETURNING` row as its
statement-local proof, never D1's trigger-inclusive `meta.changes` count. Both
single and batched paths then recheck the current document's exact source,
revision, content hash, provenance digest, binding pointer, and live state;
raw-bound revisions also revalidate their complete immutable receipt. A lost
or contradictory result stays failed even if writes may already have committed.
The batch's `corpus_stats` upsert is proved the same way, from its own returned
row, but it owns no document and so condemns none: its candidate join carries
exactly the CAS predicates and runs first in the transaction, so a legitimate
miss already fails each document's own proof, and what is left when its proof
fails is freshness bookkeeping; source-wide counts are left to the bounded report.
Repeated identities in one request deliberately use the
original sequential path because revision order is part of their correctness
contract.

Folder, Drive, Gmail, IMAP, and generic provider ingestion separate accepted
writes from removals. Completed replacement families remain in resumable state
until the authenticated removal preview proves that they have no obsolete members
or a separately approved plan removes those exact members. Source deletions and
replacement cleanup enter the same boundary. A nonempty plan always stops before
removal and cursor advancement; accepted additions and updates remain durable.

The shared load orchestrator keeps automatic removal disabled for every source,
including explicit Gmail provider deletions. Google Calendar is add-only: provider
cancellations retain stored text and update only the event status after exact D1
readback. Search, full readings, MCP fetch and citations expose the cancelled state,
and the temporal answer guard reads it before allowing an upcoming event claim.
Calendar's sync token advances after accepted event writes and cancellation markers.
Unconfirmed marking keeps the prior token and reports `INGEST_FAILED` with help.
Saved Calendar plans become kept observations on normal refresh; only explicit
deletion evidence marks cancellation, while other causes stay kept. A confirmed
current-window upsert supersedes an older cancellation observation. The separate
exact apply executor remains available for a previously reviewed plan.
For other sources, removal evidence creates
an owner decision; it does not authorize apply. The separately approved exact-
fingerprint executor requires the removed count and successful readback before
a source replay can settle its removal checkpoint. A failed apply/readback retains
the review and records `waiting_for_owner`; daily receipts and local status retain
aggregate counts, reasons, the apply command and the readback outcome without
target identities.

Each adapter supplies a per-item removal cause from a closed set:
`explicit_deletion`, `window_exit`, `scope_or_filter_change`, `blank_or_quality`,
`permission_or_visibility`, or `unknown`. Both source and exact-plan fingerprints
cover these causes. Authenticated previews bind each physical family member to
its cause; approved apply rechecks the saved causes at every mutation boundary.
Missing or legacy evidence stays held. Gmail filtered-list absence is unknown,
including after history expiry. Microsoft blank-quality events retain
their cause and remain outside automatic apply. Provider tombstones,
cancellations and window exits do not become Microsoft removal candidates. Owner review text
describes the cause without claiming who deleted an item.

QuickBooks Desktop also persists its exact pending tombstones and binds the
review to the complete company checkpoint. Its refresh and separate apply both
take the company-binding lease before the source lease. Apply rechecks both
leases at each mutation boundary and never advances the Desktop checkpoint.
Repeated accepted additions cannot waive an existing aggregate approval for
the same pending scope. This does not establish Desktop money freshness.

`operations/ingest-removal-plan.mjs` binds the exact family selectors and physical
document targets to the local checkpoint, manifest and external Drive exclusion
policy, installed runtime bytes, and an authenticated Worker inventory marker.
The runtime digest covers the complete literal package allowlist, package entry
points and metadata, the optional lockfile, and installed production dependencies
including hoisted dependencies and optional peers. An absent or unsupported
manifest, missing required file, link, or special file refuses approval. Changes
in components, build helpers, scripts, or other shipped subtrees invalidate apply.
`--apply-removals` applies only a saved matching plan. Existing aggregate and
workload gates require their additional `--approve-removals` fingerprint, and
repeated Drive absence observations still expire after 24 hours.

The owner-only `POST /api/admin/brain/ingest-removal-plan` route previews with the
same family resolver used by forget. Its apply action accepts at most 50 exact
physical document identities. Migration 0052 changes a corpus generation and
random nonce on every document or chunk mutation, including metadata-only edits.
The nonce also distinguishes divergent histories after a database restore.
A version metadata binding identifies the deployed Worker generation. Each
bounded D1 deletion transaction checks the inventory fence before any mutation,
returns its own resulting marker, and queues vector cleanup in the existing
outbox. Exact readback must prove absence and the returned generation. Drift or a
lost response with a changed or unverifiable marker requires a fresh plan; the
client never adopts a newer marker to continue an old approval. Preview retries
429, 5xx, transport failures and timeouts up to three times using the inventory
retry schedule with jitter. Each request has a 60-second timeout and a shared
four-minute budget including backoff and any apply readback. A failed apply can
retry only after an authenticated empty-family preview proves the original
marker unchanged; the transaction fence still protects against a later race.
Every retry rechecks local approval and lease validity before sending a write.
The route returns fixed codes distinguishing marker drift, invalid input,
unverified readback, unavailable storage and D1 CPU capacity failures, without
returning raw database errors. Repeated capacity failures halve preview batches;
apply batches can shrink only with the same unchanged-marker proof. Neither
batch exceeds 50, and a one-item failure stops. Large plans report checked
families and confirmed removals using counts only. Apply keeps the source cursor
unchanged. An ordinary refresh after apply completes the source checkpoint.
There is no durable fingerprint replay receipt: an interrupted completed batch
cannot be resumed or confirmed with its old approval.

The legacy family arm of `POST /api/admin/brain/forget` is preview-only. A bare
`confirm: true` returns HTTP 409 with `INGEST_REMOVAL_PLAN_REQUIRED` and guidance
to update the CLI, including for an older ordinary-ingest orchestrator. Explicit
source forget retains its separate exact-preview confirmation. Exact-target
provenance repair retains its independently verified owner approval and passes
that approval to a dedicated structural-family adapter. That adapter previews
the authenticated inventory, applies only those exact physical targets through
the fenced route, and reads back absence. It cannot use the legacy family writer
or widen a repair into whole-source removal.

### Connector status

Drive's scope combines recursive `root_folder_ids` with optional
`include_my_drive_root_files` (default false). The latter enumerates only direct
My Drive files and never expands its child folders. Both paths use the same
exclusion and extraction pipeline. A root-only selection may have an empty
root list. The canonical My Drive root is retained as a nameless folder-index
entry so loose files keep null folder metadata and remain in scope during
absence classification. Unselected child folders never enter that index.
The default runner rechecks current file metadata and ancestors before reading
content. It never inventories the corpus or invokes removal planning. Removed, trashed,
policy-excluded, and changed-folder events become local owner decisions. Files
outside scope produce a visible skip and open a removal decision only when the
checkpoint records a retained copy. These outcomes cannot block additions.
It persists each exact changes page and
its settled offset before requesting the next token. Defaults are 50 events per
page, two pages or 100 events per window, and a 60-second admission budget. A
manual run repeats windows until the terminal page, a run-wide failure, or a
30-minute admission cap. Owners can lower the cap with `--max-minutes`. A
healthy unfinished feed leaves a resumable checkpoint receipt. An
in-flight extraction/request finishes under its existing timeout; the budget
stops admission of the next file. Existing batch byte and statement limits apply.
Unknown current-page transport failure retains that exact page and position.
Per-document retries and deterministic skips,
including the 40 MiB photo and PDF ceiling and 8 MiB ordinary download ceiling,
remain in a durable per-file failure map even after
page settlement. Legacy parent branches are checked in sorted ID order with a
shared limit of 100 ancestor visits per file. Recognized file-specific ancestor
denials and an exhausted walk budget leave an unresolved skip when no path can
be proved. Scope must be proved before reading content.
Auth/account errors and unknown transport keep the page for retry. Cycles and
malformed per-file metadata are visible retryable gaps. Ordinary runs fairly
retry these gaps and family holds; `--reset` also admits permanent held skips,
up to ten identities using a durable cursor
saved before each attempt, without erasing holds, resetting accepted versions or
replacing the saved token. Retry admission reserves one feed slot when the file
budget exceeds one; at one, checkpointed turns alternate retries and the feed.
A held-item retry failure remains durable and incomplete while unrelated feed
work continues. Before retry admission, a pending feed turn is saved; if recovery
exhausts the time budget or is interrupted, the next run starts with the feed.
Every daily reads new change pages before held retries, restores and the
first-load walk, newest change first, and reports how many files still wait.
The same entry boundary handles current-page and held work, including typed
OCR pending-page retries. A failed current item also saves a feed turn so a slow
PDF cannot own the saved-page suffix on every restart. Family readback errors
flow through that boundary; no helper hides authentication or ownership loss.
Auth/account failures, OCR system errors, unconfirmed batch transport/receipts,
source-lock loss and checkpoint errors remain run-wide. Offset/token save failure
restores the replay boundary before later diagnostic saves. The CLI reports
outstanding retry gaps to its scheduler after independent bounded work finishes.
Current-page transport failures retain their own unsettled position.
After item work, Drive rechecks every approved root before promoting the page.
Completed root batches can resume from the same saved page and configured scope
under the next lease. Scope changes and replayed item work invalidate that
progress. A root access denial keeps the cursor parked and explains what access
to restore. A mixed receipt records accepted documents and the count of failed
files without advancing the certified check or history timestamps.
`--status` reports local token-check time,
file counts, pending decisions, and exact failed file/reason without credentials
or network. Incremental completion never proves historical backfill or Vectorize
drain completion. Folder moves require descendant review because Drive emits no
change for every descendant. Split-family replacement cleanup remains pending
owner review; this runner never deletes obsolete physical documents. A same-identity
single-part update completes after an owner-only `POST /api/admin/brain/drive-family`
readback proves the exact live base and absence of a part candidate. One snapshot
uses a base PK lookup and a part-range seek, each limited to one row; it never
expands a family. Old false family holds are retried in bounded rotating slices
on quiet runs, checked against their exact local accepted plan, and cleared only
with that proof. Missing readback, ambiguous parts or real obsolete parts keep
the hold visible. Pending
decisions keep coverage partial without holding the change-feed cursor or
stopping additions. Existing scanner migration proof is never replaced by a
claim that the incremental window rechecked the entire old corpus.

The default producer also reconciles unheld removal signals against the exact,
indexed source-family inventory. A missing local acceptance marker alone never
authorizes clearing a decision; restore obligations and pending family plans
retain it. Verified absence schedules a durable additions-only repair, with a
held-family inventory cursor and a separate rooted provider page/offset queue.
Folder decisions settle after the held-family audit, whose current metadata
checks preserve real descendant removal decisions. Repair pages share the
ordinary scope, owner-removal, scanner, retained-writer and exact part-proof
boundaries. They cannot call forget or replace the feed cursor. Each window
checks the saved change feed before additive history work; expired or malformed
pages remain safety stops. Newly observed unheld decisions are checked again in
the same window. A genuinely missing first token is seeded once, with automatic
daily continuation for these decisions. Each window reserves feed work;
one-file windows alternate repair and feed turns. Failed
repair offset saves restore the replay boundary. Unsupported formats, including
shortcuts, remain counted set-asides. Finishing the repair queues an answer
self-check; failed or budget-deferred checks stay queued for the next daily run.
This proves the repair's current approved-folder walk, not deleted provider
history or semantic-index readiness.

The managed Drive refresh also saves bounded folder reconciliation in the same
transaction as the pre-event feed position and its successor. The queue is
bound to the source, approved folder policy and Google grant. Listing a folder
or accepting a descendant requires current scope proof. The runner alternates
feed pages with reconciliation, including paged checks of retained families.
An unavailable or moved-out file keeps its saved text and an open review. The
source reports partial coverage until its outstanding work is settled. The
existing owner-approved removal path governs any deletion of saved copies.
Database recovery recreates the queue empty along with its live refresh source
state. Reconcile the feed and retained documents when re-enrolling the source.

The closed reason vocabulary shared by the Worker and CLI uses `.mjs`, so the
existing private-update recovery copier includes it in its static dependency
closure. Interrupted executable swaps retain a runnable recovery entry.

The admin answer self-check compares ten deterministic money queries with an
independent raw-record oracle and verifies a newest-document citation. It does
not call an answer model or read an older answer baseline. Owner update and
doctor use one question per request, pinning the first request's timestamp across
the check. Transaction checks pass their literal date window to the clean reader
and use its normal ten-second budget. The legacy batch response remains readable.
Closed incomplete-reason codes reach owner copy but never copy provider errors,
SQL, amounts or content into the existing five-field support-journal note.

Agreement alone does not pass an income answer (questions 1, 5, 8 and 9). Both
readings count a deposit until a transfer is proved, so each agreeing income
answer is read once more for deposits that may be the owner's own transfer: an
equal payment from another own account within three days, or transfer wording
with no outside party. Such an answer stays counted and is reported as
`own_transfer_unproved`, never as a pass. The help note carries that reason in
fixed words with question numbers only.

The incremental producer requires the authenticated schema-65 retained-revision
capability before its first receipt or document write. `retained-ingest.js`
checkpoints both representations, then activates one complete document in a
single transaction. Packed statements read at most 48 incoming chunks; a prior
snapshot and exact validation admit at most 512 chunks. A larger legacy document
is checkpointed as a skipped item for explicit recovery without changing its
accepted text or holding later feed changes. The closed admission code, safe
reason, retry class, source version and failed-part identities survive restart.
Known admission codes retain their matching retry flags. Mixed transient failures
and unknown per-part codes save a retryable gap while later feed entries advance;
unconfirmed batch transport or malformed receipts retain the page. Source status and receipts
stay incomplete until held skips are resolved, even on a later quiet check. No corpus
backfill runs in migration 0065. Superseded snapshots and abandoned stages stay
in the recovery export. Shortened physical tails stay in D1 but are excluded
by the active-range predicate in keyword, semantic hydration and document reads.
The active range is writer-owned, never accepted from producer metadata.
Source finalization uses candidate PK lookups for freshness only. Schema 65
maintains the existing physical corpus counters through transactional row
triggers; it preserves the prior schema-34/writer baseline without a new scan. Completion
receipts never recount documents or families: their totals are explicitly
unmeasured, and the prior registry count stays a non-authoritative cache.
Measured accepted-work, certified quiet checks and history completeness remain
separate evidence. Invalid existing checkpoints cannot silently seed a cursor.
Mutating `--full-walk-review` is rejected before credentials or database work.
Only its `--dry-run` provider preview remains available.
Exact identity-filtered source-family inventory requires its completed index;
it returns a visible 503 while backfill is unfinished instead of widening to a
corpus scan. Destructive rollback uses `operations/rollback-cutover.mjs` to
require two observed quiet writer readings before restoring D1. Unknown idle
retains the pause and starts no restore. The backup-first apply and recovery
procedure is [Drive incremental recovery](drive-incremental-recovery.md).

| Source | Current path |
|---|---|
| Local folders, including an Obsidian vault | Built through `--path`; Obsidian is file ingest, not a separate connector |
| Google Drive | Built, bounded incremental add/update-only, owner removal decisions, schedulable on macOS; new runner awaits field proof |
| Gmail | Built with cursor safety; full real-account production validation remains a field gate |
| Google Calendar | Built and wired through `brain ingest --from calendar`; row and receipt namespaces match; cancellations keep text and mark status without removal review, local delivery checkpoints reuse accepted revisions after exact D1 readback, and event failure, refusal, unordered revisions, or an unconfirmed marker withholds the affected Google sync token; real-account validation remains a field gate |
| Local watched folder | Built through the ordinary resumable folder ingest path and schedulable on macOS; multi-cycle field proof remains open |
| iMessage | Built for incremental local capture on macOS; real-user database and long-lived scheduler proof remain field gates |
| WhatsApp | Safe per-chat export ingest is built. Unofficial paired-device live capture is opt-in, violates WhatsApp's Terms of Service, and is not real-account proven. Meta's official WhatsApp Business Platform connector is not built. |
| SMS and Google Voice exports | Built as sessionized file imports; real export samples remain acceptance gates |
| iPhone backup | Built against a synthetic unencrypted backup; an Apple-written backup remains a field gate |
| Zoom | Built as a transcript webhook; a paid real-account meeting remains a field gate |
| Granola | Supervised meeting JSON export normalizer and internal batch importer with account-bound identity and typed metadata. Notes-only coverage is explicit and summary-only input refuses. No owner CLI, live acquisition, scheduler, or cross-provider dedupe; host and real-export gates remain open |
| Bank exports and hosted feed | Built into the shared financial ledger; real-statement and real-feed reconciliation remain field gates |
| OCR for scanned PDFs | Built, optional, and provenance-marked; aggregate local preflight is read-only and synthetic-tested, while private real scans remain a field gate |
| Slack and Notion | Built behind field gates with scripted provider-I/O proof; no real workspace has completed acceptance |
| Microsoft 365 and Dropbox | Built behind field gates. Microsoft covers mail, a rolling 30-day-past and 90-day-future Outlook calendar view, and files with independent cursor resume. Calendar state uses immutable event IDs and account-bound scope renewal. Provider removals and calendar aging retain history; exact owner-requested removal remains separate; Dropbox covers files. No real tenant or account has completed acceptance |
| QuickBooks Online and HubSpot CRM | Built behind field gates with owner connection, incremental read, retry, and disconnect paths; no provider sandbox or real account has completed acceptance |
| Plaid | Native owner connection, incremental read, signed webhook, scheduled reconciliation, retry, repair, and disconnect paths are built, but general bank invitations are held. For every enabled bank provider, setup, update, and deploy list Worker secret names before and after the upload, create the independent random wrapping key only when absent from both lists (never when it was listed before the upload, earlier in the run, or by an earlier run recorded on this computer, and never while the Brain's D1 holds a bank connection or Plaid Link receipt sealed with a version-2 key), and verify its name without printing, returning, deriving, or replacing its value. The owner enters Plaid application credentials only through `brain connect bank`, at a hidden prompt, when the Worker lacks them or with `--replace-keys` to correct them; the pair is checked with one harmless Plaid read in the manifest's environment before anything is written. Customer invitations wait for the full release-gate journey and a production pilot |
| SimpleFIN Bridge | A second bank-feed profile reuses encrypted `bank_feed_items` custody and the provider-neutral ledger. The owner submits the one-time Setup Token only to the owner-authenticated Worker page. A durable operation row prevents automatic re-claim after an ambiguous POST; the Access URL is immediately wrapped with `BANK_FEED_WRAPPING_KEY_V2`. Native requests use explicit Basic authorization with URL credentials removed, manual redirects and explicit redirect refusal. A run spends at most three requests per connection on history, one on today and, while a difference to the bank is open, one on late payments, under a durable ceiling of 24 requests a day. No request covers more than 45 days, because SimpleFIN says that a longer one may be capped and a capped answer looks complete. The first 90 days, and an older 90-day window that is still open, are asked in two parts and staged as one answer under the original window: a payment shown by both parts counts once, parts that contradict each other are refused, and an account missing in one part leaves the window incomplete. Each replacement response publishes a new revision only after all staging chunks are verified. A pending exact-interval account receipt precedes its staging row, including replacements of complete receipts, so interrupted publication cannot lose retry work when a later response omits the account. Ledger batches and promotion receipts are fenced to that revision; history advances only after verified promotion with no blocking provider errors, every account assigned and every account listing complete. The exact Bridge advisory about the recommended 45-day range stays visible as informational guidance in connection status and permits promotion. Incomplete listings preserve source rows and balances but remain staged for an exact-interval retry. An omitted account retains its incomplete exact-interval receipt across parent revisions until that account supplies a complete replacement. Owner disconnect stops pulls and retains unresolved history evidence. Retry selection, verified history and backfill completion also reject already-promoted incomplete account receipts, allowing automatic repair without cursor edits. An explicit empty transaction array permits progress; completeness approval still belongs to the owner. General bank invitations remain held pending live owner review. |
| Custom business API | A declarative `corpora.custom_api` manifest block becomes a plain Worker binding containing only endpoint rules and a bearer-token secret name matching `CUSTOM_API_TOKEN_[A-Z0-9_]{1,40}`. Runtime, deploy, and connect validation reject every other binding name before credential inventory or provider fetch. On Windows the owner uses the CLI's clipboard entry by default; masked Cloudflare dashboard entry is the explicit fallback. macOS keeps the hidden prompt. Clipboard mode is selected before secret inventory and clears once across inventory, existing-name, validation, write, and readback exits. Dashboard replacement requires an owner confirmation after the new value is pasted; an existing name is not replacement proof. Each pull fetches and validates the complete snapshot before staging a durable D1 job, then advances at most one compact row or document slice per Worker request under a 600-statement budget. Known identity fields are validated before they can authorize presence or absence: sales requires a trimmed store, a real `YYYY-MM-01` month, and a configured revenue stream; inventory and costs allow a null store but otherwise require a trimmed store and breed. Every fully stamped document passes the shared storage-envelope validator before a job exists. A later-invalid staged document fails that job and permits a fresh provider pull. Rows and searchable documents are job-versioned; readers resolve the per-source current-job pointer through that job's exact logical-document version map. The identical-response shortcut first proves every current row chunk and mapped live document. Staging carries an unchanged document version only after exact live-document readback and regenerates a missing one; terminal mismatch durably fails the active job. A refused known key carries its last verified row and last-seen time forward with explicit not-refreshed state and cannot authorize absence. A missing sales stream affects only prior labeled rows for that exact store-month; both sales layouts name the store and month instead of inventing zero. A malformed identity with no safe scope fails absence decisions closed by carrying unmatched prior keys. A partial refusal promotes usable changes but keeps the source in ready-with-warnings freshness with a durable refused count; every readable document containing a carried value begins with the fixed dated warning even when its template has no row table. An all-refused pull leaves the pointer unchanged and keeps its current refused count in the source receipt. Scheduled failures likewise retain a closed issue code and render reviewed owner guidance only at the reader boundary. The pointer flips atomically with the terminal fetch receipt after every staged row, promoted document, and carried-forward document version reads back exactly. Owner-facing counts apply that same current-map boundary and exclude staged or superseded physical versions. Obsolete physical document versions are then handed to the normal guarded delete path in job-tracked bounded slices, which queues vector deletes; the shared drain processes deletes before upserts. Prior row chunks are collected afterward in bounded slices. Only a terminally verified job can use the whole-body fast path or mark the saved snapshot ready. A durable active job supplies the custom source's indexing start receipt. Packed rows retain per-row hashes, presence, last-seen state, and any refused refresh marker. Inventory and cost rows close their active value interval when a key disappears and open a new interval when it returns, so structured history preserves absence gaps. Search contains only the current inventory and cost snapshot, one document per store; it does not create daily history documents. Sales prose remains one cross-store document per month and one history per store. Saved state and empty-outbox meaning readiness are separate receipts. No custom API row is wired into the financial ledger or map. |
| Box and Airtable | No native API connector. Box can use a reviewed export or locally synced watched folder. Airtable requires an approved export until a native connector is built. |

Microsoft add-only sync disables absence reconciliation even on a fresh
baseline. Sparse provider status has its own stable identity and references the
retained source; it cannot overwrite source text. Subject retrieval attaches
that exact status to the retained record and full-document reads preserve it.
An unavailable status read keeps the text answerable with an explicit unknown
status and confidence ceiling. Scoped reads disclose no ungranted sibling state. Authenticated family inventory
identifies existing status documents that a live update must supersede, even
after reset. Full cancelled events retain their content with an explicit
cancellation marker. Provider tombstones never establish confirmed deletion.
Blank-quality review and owner-requested removals keep their exact-plan guards.

Microsoft file skips carry closed aggregate reasons through the provider runner
and receipt parser. A completed walk can save its cursor with partial indexed
coverage. Optional OneDrive 404s preserve Outlook progress but withhold complete
provider-check proof. A scoped calendar check can keep a known pending event
queued despite that independent file gap.

Microsoft renewal keeps the durable pre-request fence. Verified pre-send DNS,
route or connect failures do not spend an attempt. A timeout permits one later
recovery tied to the exact refresh-token fingerprint under the same lease. Its
permission is consumed before sending. Lost bodies, failed replacement readback,
unknown legacy fences and mismatches cannot use that exception. Consumer tenant
claims can reject an account but never authorize replacing an identity.
A fresh authorization-code sign-in may replace an unbound legacy connection
whose continuity cannot be proved. It creates a new random binding namespace,
starts empty cursors, and marks the old binding replaced with a pointer to the
new one and its exact sync state retained. No old credentials are duplicated.
Same-account re-consent and refresh preserve the namespace and retained binding.
Mail, event, file, status, snapshot and review identities share that namespace;
raw provider IDs and delta URLs remain unchanged inside the cursor. Earlier
Brain documents cannot be overwritten by a coincident new-mailbox provider ID.
Timed calendar display prefers the configured mailbox zone in `client.timezone`
over the organizer's original event zone and names the zone. All-day recovery
still preserves its civil date. No mailbox-settings scope is requested.

An optional Microsoft `mail_start_at` manifest boundary supports verified
exported-digest handovers without changing stored history or citation keys.
It is the inclusive UTC start of unexported mail. Every delta page is walked;
the adapter filters received timestamps locally on first load, continuation,
and reset. Configured handovers retain mail tombstones and disable
absence-based snapshot removal, since a bounded mail inventory cannot prove
an older document was deleted. Calendar and drive exact tombstones keep their
existing independent behavior. There is no automatic legacy-collector freeze
or export-coverage inference. Unknown coverage must hold the first mail load.

The macOS Drive scheduler installs a per-user LaunchAgent. Its definition has no
credentials. It resolves the declared durable admin key at runtime, uses Google
OAuth from its chosen store, takes an owner-only lock, and rotates owner-only
logs after the lock-holding ingest exits. The iMessage capture lane and the
watched local folder lane are the same machinery with a different connector
spec, so all three share that hardening rather than each re-deriving it.
The manifest-wide daily scheduler is native on Windows and macOS. Its versioned
identity hashes the canonical Brain resource identity with the local user
principal, and its receipt binds manifest-path, manifest-content, source-plan,
native-definition, cadence, and last-verified-state hashes. It derives every
source from `planLoad`; older connector-specific LaunchAgents remain registered
higher-frequency owners rather than duplicate daily pulls. Linux still has no
native product scheduler.

On macOS and Windows the scheduled daily also keeps one small task for new Gmail in place
(`operations/mail-refresh.mjs`). It runs every half hour for at most five
minutes, reads only the newest-first mail pass and then older attachments, and
gives way to a daily, an update or any other run of that Brain. On Windows the extra task requires the windowless script host,
checks again after logon and resume, and never wakes the PC. On both platforms a scheduled daily that ends before its runner
budget gives the rest of it to older attachments, after its result is recorded
and its lease is released. When an owner has given the daily several hours, that
pass looks for new mail every half hour. Neither pass can fail or replace a
daily.

The opt-in macOS `chosen_folders` corpus binds each selected physical root and
all its ancestors by versioned path/dev/inode identity. It contributes one
ordinary upload leg per root to `planLoad` and the existing daily runner. Its
metadata-only preview counts eligible original files independently of envelope
splitting, skips cloud-only bytes without hydration, and explicitly reports a
lower bound on timeout. The approved first-run inventory is rechecked under the
source lease and before content reads; later daily runs freshly enumerate the
same bound physical roots. A failed root keeps prior content and records upload
error evidence while siblings continue. Complete-original acceptance requires
all family parts; a rejected chosen family cannot receive a ready receipt.
Selection changes use lifecycle/settings locks, the default off/edit/wait/on
transition, atomic backups and a local recovery journal. They add no Worker
schema or storage backend. Removing a selection stops that reader and retains
previously stored content. Physical File Provider and background permission
proofs remain separate field gates.

Windows daily contract version 5 includes an owner-SID sign-in trigger with a
one-minute delay. It shares the version-4 calendar-only task's native limit of
the runner budget plus 15 minutes, giving an in-flight source time to finish
and record its result. Under the lifecycle lease, the runner resolves the latest
daily wall-clock slot in the configured IANA time zone. It chooses the first
occurrence in a repeated hour and the first valid local instant after a gap.
An uncovered slot permits one bounded refresh for the backlog. Only durable
coverage for every approved leg can suppress it as checked. An incomplete or
interrupted attempt can defer a duplicate for 15 minutes from its start.

Updates, whole-manifest loads, direct source ingest, and scheduled daily runs
share an exclusive lifecycle lease keyed by canonical Brain resource identity
in a machine-shared lock root. Manifest aliases and operating-system users
therefore reach the same writer boundary when the shared root is usable. Windows
permission failures select the current-user ACL-protected LOCALAPPDATA lock root
and print and journal `BRAIN_LOCK_FOLDER_PER_USER`; another Windows account cannot
see that lock or fence. Use one Windows account for Brain commands. The shared
root wins whenever usable, an explicit root override wins over either default,
and an unsafe explicit selected root or account root still stops without fallback.
Every Windows acquisition first holds an additional private account-and-Brain
slot under `<Windows user profile>\AppData\Local\FinancialBrain\account-locks`.
The profile is the declared `home`, then HOME or USERPROFILE from the resolver's
environment, then the platform home. An isolated run never consults the OS
account record instead. LOCALAPPDATA and selected-root overrides cannot move
this slot within the same home. Shared and fallback leases, including explicit
root overrides, retain this slot for their full lifetime. A second writer from
the same account stops with one short sentence and the code `UPDATE_BRAIN_BUSY`.
After the account slot, acquisition retains the exact legacy ProgramData slot
(identity, basename, owner.json and schema 2) that released CLIs honor, then any
distinct selected root. An override cannot bypass this legacy boundary. Every
retained slot participates in ownership checks, release, stale-window recovery
and child handoff. The child parser accepts a bounded 8192-character envelope
for these coordinates, including long Windows profile paths.
If the legacy root or slot is permission-denied or unsafe, acquisition continues
with private leases and emits the existing `BRAIN_LOCK_FOLDER_PER_USER` code and
help link: do not run an older Brain tool at the same time. A valid occupied
legacy slot stays busy. Private-only acquisition cannot exclude an older CLI
that can still access ProgramData, even within the same account. No cross-version
exclusion is claimed in that case. Explicit selected roots and account roots
still fail closed when unsafe. Child handoff binds the original selected root;
older token-only parent delegations are verified and acquire the account slot
before transfer. Shared-root cross-account exclusion and the documented private
fallback cross-account limitation remain unchanged.
`BRAIN_LOCK_FOLDER_UNUSABLE` stops a command that cannot use its selected folder;
its message names placeholders rather than private paths. The common resolver
is `operations/brain-lock-root.mjs`; identity-derived file names are unchanged.
Recovery previews inspect both default Windows roots without writes, and a
repaired shared root cannot hide a retained per-user fence. Source-ingest and
OAuth recovery locks already use separate per-user roots and are unchanged.
Lock order is lifecycle lease first,
then the source lease, then any shared provider credential-record lease. A
curated sync follows that same order for every target and checks the recovery
fence before credential resolution. Update retains each curated ledger lease
through local acceptance or recovery handoff and checks native advisory locks
before permitting scheduler mutation. Scheduler rebind registration suppresses
load-time ingest while preserving calendar triggers and disabled intent.
Native enablement is verified separately from immutable Windows task contracts.
Partial pause recovery includes every attempted job, even after a lost native
acknowledgement, and keeps the recovery receipt if any restoration is unproved. A
scheduled collision records a deferred outcome; interactive mutations fail
closed. Update durably records the verified prior schedule before persistently
disabling it, and reconciles from the updated manifest only after version
agreement, active query-ready health, queue zero, and exact schedule readback.
The per-user transaction retains daily and legacy scheduler snapshots. A
content-free fence keyed by canonical Brain identity is stored beside the
selected lifecycle boundary, so every manifest alias fails closed while recovery
is unresolved. Cross-user visibility requires the shared root; the Windows
fallback warning explicitly names that limitation. Writers inspect that fence after taking
the lease. Dispatch tracking restores verified prior schedules after every proven
pre-mutation failure. Possible dispatch retains the fence across retries. A
failed daily restore or required acceptance check is an incomplete update and
cannot print ordinary completion or claim normal operation from the pause flag.
Native task timeout is an unknown outcome, never proof of absence. An interrupted update leaves the receipt, fence, and disabled state
in place; a retry uses the saved definition as its authorization even after a
manifest fingerprint change, and clears the fence only after current health
proof and exact reconciliation.

Windows bridge recovery additionally records remote mutation intent before the
paused Worker deployment begins, or before migration in the non-outbox path.
That durable marker never resets on retry. Only an explicit pre-dispatch receipt
permits restoring the old runner on failure; missing or ambiguous evidence keeps
it disabled. A completed update retires the recorded bridge only after the
permanent daily task passes exact readback.

## D1, FTS5, Vectorize, and the outbox

Gmail's bounded saved-mail proof holds per-family signatures locally and records
one proof witness per source in D1 with the exact part readback. New mail enters
the pending set regardless of its sort order. A later database generation can
carry the verified families forward only when the prior witness survived on the
same database instance. Restore rolls back the witness with the data, and changes
to accepted document or chunk evidence clear the affected source's witness.
Portable recovery recognizes the witness table and recreates it empty.

Financial contract v1 adds immutable observations, exact source bytes, findings
and run events in migration 0053, with a separate fenced current-snapshot head.
The shared pure modules live in `worker/src/lib/` so local connectors and the
Worker validate the same data. Each read must resolve current source grants,
custody and the owner-map revision through injected trusted adapters. See
[financial evidence contracts](./FINANCIAL-CONTRACTS.md) for the bounded storage,
recovery order and integration responsibilities; no new route is enabled.

D1 is authoritative for documents, chunks, source metadata, freshness,
migration state, and operations history. FTS5 is maintained from D1 chunk rows
and provides keyword candidates.

Vectorize is a derived index. There is no transaction spanning D1 and
Vectorize, so ingest does not claim semantic completion at the moment a chunk is
written. The same D1 transaction that stores chunk state queues a vector-outbox
operation. The Worker's cron, or `brain drain`, embeds queued text with the
declared Cloudflare Workers AI model and applies vector upserts or deletes.
Failed work remains queued.

Database rollback first deploys the upgrade pause plus a verified
`VECTOR_ROLLBACK_FENCE=1` binding. This additionally closes bootstrap, including
its paused-drain override. Two complete D1 observations must show a null lease,
an empty outbox, no ambiguous receipt failures or unconfirmed bootstrap batches,
and a verified projection. Each observation also checks the exact global
mutation against the provider's processed watermark. Unknown evidence leaves
the Worker paused with zero restores. Ordering probes durably invalidate a
verified projection before submission because they have no outbox row. Their
private unknown-submission marker persists before the provider call and is
replaced only by its exact accepted receipt. A later drain or timestamp cannot
recertify the prior watermark after receipt loss; supervised clean-index
recovery is required. The
post-restore clean-index rebuild and post-backup write accounting remain
separate owner-approved recovery steps.

`queued_at` measures backlog age and may legitimately repeat within one
millisecond. It is not a revision identity. D1 assigns every enqueue a strictly
increasing `generation` from the durable install-state clock. Drain cleanup and
failure bookkeeping compare that generation, operation, and vector identity,
so a drain holding an older snapshot cannot clear or mutate a newly requeued
row even when both rows share the same timestamp.

Vectorize itself has no conditional write, so generation-CAS alone cannot make
two simultaneous drains safe: an older invocation could land last after a newer
one. Every manual or scheduled drain therefore claims one opaque, expiring D1
lease for its complete bounded invocation. A second drain receives a busy
response without reading or exposing the owner token and performs no embedding,
Vectorize write, or outbox acknowledgement. Normal completion and exceptions
release only the matching owner; an abruptly terminated Worker recovers when
the bounded lease expires.

The source-forget path is enqueue-only: it deletes authoritative D1 content and
queues vector deletes, but never writes Vectorize directly. This makes the
leased drain the only Vectorize writer. Each drain also maintains a conservative
900-query internal budget, including lease operations, worst-case hashed-ID
remaps, cleanup, failure bookkeeping, and indexed existence checks. `maxBatches` is a latency
preference, not permission to cross that budget; a drain stops cleanly with
remaining work queued and always reserves its lease-release query. It never
counts the complete outbox before a loop or on a return path. Non-empty drain
receipts therefore carry a truthful lower bound rather than a fake exact depth.

Vectorize V2 accepts a mutation before that mutation is query-visible. A drain
therefore has two durable phases. First it records the provider mutation ID on
the exact outbox generation and on the singleton projection fence, leaving the
row queued. A later leased drain waits for the provider's processed watermark,
then uses `getByIds` to prove the exact generation for an upsert or exact absence
for a delete. Only that confirmation deletes the outbox row. A processed receipt
whose vector is missing or stale is requeued with an explicit failure instead
of being counted as embedded.

Readiness is similarly exact at the decision boundary: the maintained verified
projection-count receipt, indexed outbox emptiness, provider watermark, and
Vectorize count must all agree. The empty-queue fence advances that receipt
from the provider count only after exact row confirmation has preserved the
previous verified cut. Queue displays count at most 10,001 indexed
rows and render that cap as `10,000+`; they are not readiness evidence. The
documents inventory exposes the decision as `vector_readiness`; `brain health`, `brain test`, the
message-migration completion receipt, and every semantic answer fail or mark
degradation until it is true. This prevents a non-empty but partially updated
Vectorize result page from looking like complete semantic retrieval.

Answer availability makes one narrower distinction without weakening that
readiness contract. If keyword and vector queries both complete, the exact
pending count is under one percent of expected vectors and no more than 50,000,
the vector-count shortfall is under one percent, and the oldest queued row is
under 24 hours old, retrieval reports `projection-catching-up`. A categorical
refusal in that state becomes `coverage_incomplete`, never a corpus-absence
claim. An evidence-gated cited answer remains usable. A capped queue is counted
only to the smaller proportional proof limit; reaching the limit, a missing age,
an old queue, projection drift, bootstrap, or either modality failing stays
`search_unavailable`. Exact readiness still requires the empty-queue fence and
all parity checks above.

A smaller, measured catch-up slice may also set `query_ready` without setting
`ready`: pending work and the vector-count shortfall must each be no more than
500 and no more than 0.1% of expected vectors, with an exact queue count, a
nonempty index, a pending projection and a queue younger than 24 hours. Search
still reports partial coverage. Update acceptance may warn on that receipt;
standalone exact acceptance, health and promotion keep their exact-readiness
requirements. Query-path readiness has a two-second deadline and no retry. When
the word searches of the same question hold the one database lane longer, it
gets one second after them, because it waits behind them. A timeout retains
keyword evidence and explicitly incomplete search coverage.

Keyword input is tokenized before FTS, including punctuation and controls, then
uses the existing stopword removal, OR and BM25 ranking. At most 16 unique
content terms of at most 128 UTF-8 bytes each reach FTS. A bounded question
marks retrieval incomplete, so omitted terms cannot certify absence or complete
coverage. Oversized-metadata name hints keep GLOB patterns within 50 bytes and
use a conservative substring hint for longer names before guarded hydration.

Optional successor discovery examines at most 500 recently stored document
identities plus exact correction-ledger targets for at most 50 seeds. It bounds
the physical candidate page before JSON container comparisons and uses one extra
identity to detect truncation within a one-second request deadline. A truncated
or timed-out container check keeps screened evidence available with an explicit
newer-record caution and incomplete coverage. A complete page with no linked
neighbor preserves exact-record presentation. Stored-text admission and
sensitive-record screening still run before any excerpt is returned.

This creates a deliberate temporary state:

- keyword search can find a new chunk immediately;
- semantic search cannot find it until its outbox entry is visibility-confirmed;
- the public `/health` route remains a reach/version probe, not a corpus claim;
- `brain health`, `brain test`, message replay, retrieval responses, and backlog
  reporting require or disclose exact projection readiness.

`brain reindex` rebuilds missing/current Vectorize entries from D1 when metadata
indexes or drift make the derived index untrustworthy. It cannot remove unknown
provider-only ids, so rollback/excess recovery first requires a clean supervised
index replacement and rebind. Reindex does not need the original source files.
Ordinary whole-corpus reindex records one durable epoch and advances in
conservative 99-chunk pages while the Brain remains active. A lifecycle upgrade
has a stronger write barrier and a different scale profile: schema 13 tags
durable 1,000-row batches, permits only disjoint batches in its bounded
in-flight window, and confirms the exact generation of every vector before
advancing the verified receipt. Re-running either path resumes its D1 cursor
and provider receipts instead of resetting completed pages.

Content-date maintenance is an explicit admin-only, approved page operation.
Schema 0056 stores count-only apply receipts atomically with document dates,
chunk dates and vector outbox upserts. Read-only previews and in-transaction
writes check schema 0052's corpus generation and nonce. One blocked document or
queue-budget failure aborts the entire page. Exact receipt replay performs no
mutation and reports historical completion only. The recovery table inventory
includes these receipts, but exports omit them so a restored database cannot
reuse an old local approval.

### Indexed source-family inventory

Migration 0059 adds real family identity columns in `document_family_index`,
a derived table with live-family and declared-membership indexes. It creates
indexes on the empty projection, so schema application does not evaluate JSON
across the existing corpus. This path uses ordinary tables, indexes and
triggers already used by the D1 backend; it requires no generated-column support.

Triggers maintain membership on document insert, identity/metadata changes,
soft deletion, restoration and physical deletion, including older writers.
The active scheduled Worker advances at most 500 existing document identities
per transaction. Its primary-key cursor and completion receipt commit with the
projection writes. A failed batch advances nothing, overlapping workers cannot
move the cursor backward, and another scheduled pass resumes retained work.
Preparation never writes document/chunk rows or removal-approval generations.
It pauses with the whole scheduled cycle during an upgrade. Logs report only
processed counts, completion and fixed failure messages.

Until the completion receipt is present, inventory and declared-family lookup
retain their legacy queries. Afterwards inventory seeks the live-family index
from the source prefix and lexical cursor, grouping only subsequent members.
Labels still aggregate exact current document metadata for the selected page.
Declared forget candidates seek the declared-membership index; structural
candidates retain the document primary-key range and all provenance checks.
Work is proportional to page members, including label aggregation; a family
with many physical documents necessarily costs more than a one-row family.
Neither preparation nor the fast path changes the CLI's D1-only retry rule.

A new Brain has no completion receipt until its first scheduled pass, some time
after Setup. A bounded read with `require_index` answers HTTP 409
`family_index_not_ready` until then. The first Gmail and Drive load treats that
one answer as a wait: `sourceFamilyIndexWait` in
`operations/source-family-inventory-retry.mjs` asks again every ten seconds for
at most three minutes per import run. It ends sooner at the run's own deadline
or when the daily is waiting for its turn. A Drive window gets the waited time
back, never beyond the end of the run. Any other answer, an older Worker
included, keeps its earlier path. When the wait ends too early, the source keeps
its saved place, its receipt claims neither a failure nor a finished check, and
the daily reports `brain_getting_ready` and tries again at the next update.
Drive change pages do not need the projection and never wait for it.
Recovery inventories include both derived tables but omit them from exports;
target triggers and a fresh local walk rebuild them from restored documents.

## Retrieval and answer flow

The installer always binds the manifest's `retrieval.answer_model` as
`ANSWER_MODEL`. It binds optional `retrieval.gate_model` as `GATE_MODEL`; when
that value is absent, synthesis and evidence checks use `ANSWER_MODEL` exactly.
Provider custody is decided independently for each configured model. A missing
Anthropic key refuses configured Claude answer and check calls without a Workers AI fallback.
`/think` returns an `anthropic_key_missing` gap while search stays available;
the authenticated documents receipt reports `anthropic_key_missing: true` for
`brain health`.

The owner MCP money path reads `brain_money_guide` and then `brain_money_query`
instead of relaying the older question engine's figure. The request-local clean
SQL snapshot freezes the rows, classification evidence, account coverage and
pending amounts used for the result and its deterministic confidence rubric.
Coverage exposes its basis state so a proposed complete interval cannot look
confirmed. No schema or durable view is added. The guide preserves observed
figures during empty-data and large-history fallback paths and requires the
five ordered answer lines plus the tool-derived confidence line. The owner MCP answer contract
uses High at 90-100%, Medium at 70-89%, Low below 70%; the assistant may lower
the score and must name the reason and missing evidence below 100%.
The raw and metadata SQL paths explicitly score the absence of clean membership
and coverage evidence instead of promoting a successful SELECT to certainty.

Money questions reaching remote `ask` or local `brain_think` receive a short hand-off to `brain_money_overview`, then
`brain_money_guide` and `brain_money_query`. The shared `money-handoff.js` boundary runs before the
legacy question reader, model extraction, or account reads. Questions such as
"What is in each account?", ordinary movement wording such as "came in and
went out", and recorded tax spending, payments or refunds take this path.
Missing observations on another account do not prevent the assistant from
querying a known balance and disclosing the missing account separately.
Exact tax-return facts retain their entity, year and form
guards. Document requests, including ordinary request prefixes, policies,
definitions and nonfinancial time savings keep their retrieval path. Asking
for supporting receipts does not turn a spending calculation into a document
request. The requested object decides this distinction: "Show the loan
agreement with payment terms" still retrieves the agreement.
The shared answer instructions lead with amount and period, include account
last four digits and covered dates, explain missing or possibly double-counted
money with its dollar impact or unknown impact, label and explain estimates,
and give a concrete check step. The hand-off grants no additional access.
Local default and limited profiles receive an explicit transition to a separate
owner-approved `owner-assistant` registration, with available document evidence
in the meantime. Their hand-off and metadata do not direct calls to unlisted
money tools. Only the authorized owner profile receives immediate guide/query
instructions; tool-list filtering and direct-call authorization stay intact.

The retained legacy reader and its direct compatibility tests use
`ledger-question.js` for balances and posted activity and `ledger-answer.js`
for stored-amount formatting. Its behavior is described below.

The retained legacy compatibility reader supports owner money questions
through a read-only ledger path. `ledger-question.js` recognizes current balances, exact-cent deposits and
account inflow/outflow periods, largest expenses/deposits, merchant/category
totals, recent deposits, recurring charges and own-account transfers;
`ledger-answer.js` formats the stored amounts without an answer model.
Each composite operand uses the same ordinary-expense membership as its
single-period reader. A directed movement memo copied into payee, or a generic
card-payment channel label, cannot veto exact owned-account endpoint evidence.
Bare card or loan payment labels without a proved owned endpoint withhold each
broad component instead of certifying an exclusion. The clean SQL view keeps
unproved outgoing candidates in spending with explicit uncertainty columns.
Unresolved card-payment endpoints withhold certified spending and income and
are disclosed as possible own movements. Gross recorded credits retain their
separate raw-activity meaning; outside inflow subtracts proved reciprocal pairs.
Category figures require an exact confirmed category name. Unknown and near-form
selectors withhold the figure and offer the scoped exact names, without fuzzy
matching. Refund nomination and disclosure still run on refused components. Monthly
composition retains each specific refusal reason and the refund references
even when the component amount is unavailable.
Migration 0061 stores the signed provider position alongside each SimpleFIN
balance snapshot. The reader interprets that observation's evidence with the
effective reviewed role in its fenced account-and-balance snapshot. Depository
overdrafts keep their sign and debt positions become amounts owed. Legacy
SimpleFIN snapshots without that evidence require a fresh provider observation.
Release 0.4.27 stays at schema 0061. No current provider adapter supplies a
documented refund or reversal type, so no refund is subtracted and every requested
net after refunds is withheld. Text, payee, amount and timing can only nominate a
possible refund. Each candidate is listed once with its amount, date, masked
account, quoted bank text and citation, labelled "possible refund, not subtracted".
Gross spending keeps its exact period and integer cents. The bounded 90-day
lookback nominates candidates only; it never establishes refund authority.
Card and loan payments and proved or possible own-account movements remain under
their payment and transfer rules and are excluded from refund candidates.
An unrelated owned-account label alone cannot hide a merchant credit. A memo
naming the effective account where the credit posted is posting context; only
a different owned account can supply a movement counterparty mention.
One request-local answer-boundary post-condition checks every nominated candidate
after monthly, multi-operand and clarification composition. It checks distinct
identities, exact fields, period placement, quoted text and rebased citations.
Missing or duplicate disclosure produces an explicit "candidate disclosure
unavailable" limitation and withholds the net. Composition carries each period's
candidate metadata; losing it cannot silently certify an empty population.
For 0.4.28, evaluate a documented provider refund/reversal type before considering
any subtraction; matching and memo wording must never supply that authority.
`ledger-reader.js` groups manual/live twins only after an explicit owner-approved
link. Matching institution, entity, mask and account kind identify candidates,
not proof. For supported ledger questions, unlinked collisions whose selected
accounts and coverage overlap the requested window refuse with one bounded gap. The owner-facing
gap says that confirmation is missing and asks the installer to review the records; it exposes
neither internal account identifiers nor a shell command. Every unresolved pair is retained
for the window decision. Migration 0055 stores approval
history without triggers. The authenticated import admin route previews, hashes,
atomically guards and verifies link/unlink actions. Saved account identities
must still match at read time; changed identities require new review.
Linked manual transactions are excluded inside the complete live coverage
window, retaining the supplying account on every row. This
does not rewrite account coverage or stored transactions.
`feed-import-copies.js` settles the sure part before the owner answers the
overlap question. A manual row is left out when the bank link has its own posting
for it: same direction, currency and exact cents, one to one, at most three days
apart, or five for a lone pair. The dates must differ as they usually do between
the two lists; a lone pair may differ more only while both lists have other
payments around both days. The file must visibly repeat the link on the days both
cover: on two days, for two of every three file rows and for more than a third of
the bank postings. So it takes nothing from a file that only adds what the link
lacks. A single look-alike, an extra equal row and every payment only the file
has stay counted. Both money readers read the whole history of the pair, so the dates of a
question never change the choice. The answer states how many copies were left out
and what they add up to; the question stays open, and the owner's Yes keeps its
own rules. `ledger-analysis.js`
computes mutually unique transfer pairs using equal cents, opposite directions,
two owned accounts and a three-day date tolerance. One leg must name the other
owned account by its unique literal mask or stored label to label a pair as a
candidate. Conflicting account kinds or explicit outside payees on both legs
rule out the candidate. No provider transfer-link or owner-pair field currently
exists. Pairing never changes stored rows.
Loan-payment subjects have a separate honest boundary: ordinary expenses and an
unresolved loan selector cannot establish how much was repaid. Loan balances
and ordinary purchases in a loan-named account retain their existing readers.
The shared movement membership distinguishes proof from a possible unpaired
endpoint. Money out and net keep possible own movements and disclose them;
spending and income exclude and disclose them, or withhold. An equal connected
counterpart within three days prevents a money-out or net certification unless
reciprocal endpoint identity and mutual uniqueness prove the movement. Broader
asset-pair exclusions also require confirmed account kinds without a current
kind/role conflict. The fully consumed loan-payment, payment-from-account and transfer-to/from mask
forms share that pairing rule. Reciprocal payment postings are disclosed once
through the same three-day window. Pending reads suppress a hold only when a
live posted row links its provider identity in the same account and tenant;
amount/date similarity without linkage never suppresses it.

`brain_money_overview` shares the money tools' authorization and clean-view
reader. It returns account coverage, each account's latest saved balance, twelve
monthly currency-separated totals, the owner's local calendar date and plain
coverage text before a money answer. A chat may name the days instead, under
either pair of names the money query takes. A limited connection's allowance
counts such a reading, since one day can show a single posting. The reply
always fits the chat: detail is given up in a fixed order and `not_shown`
names every cut.
A fixed private-state projection returns only a per-account connection boolean;
it does not widen the public SQL table allowlist. Connection status is not sync
freshness. Coverage gaps require confirmed coverage evidence, and row dates
remain observations. Unknown time zones use an explicit UTC fallback. Scan or
output limits and read failures produce an explicitly partial overview, retaining
the calendar and each independent read that completed. Unread totals and account
fields are unknown, never zero or certified coverage. A fixed private projection
applies the existing account-kind review helper and exposes only the effective
kind, provider kind, role, review state and conflict flag; private review records
remain outside caller SQL. Both MCP surfaces use a fixed body-free fallback when
the overview transport fails: do not repeat the empty request, read the guide,
continue with permitted evidence and keep bounded raw investigations scoped.
Unavailable calendar evidence is disclosed rather than inferred.

Money-query balance SQL freezes observations, effective owner-reviewed account kinds, statements
and their posted rows and coverage in one bounded read before computing file-only corrections.
An independently recorded opening balance must prove the complete closing identity
or the unique earliest-row running-balance defect. A parsed row count proves only
membership, never full-period activity. Replacing a legacy closing or interpreting
its liability sign additionally requires independently owner-confirmed complete
coverage for that account, source document and entire statement period, without
borrowed-account coverage or an import-generated completeness claim. An exact
latest closing source cell is retained when arithmetic conflicts, below High with
the missing activity proof named. Liability signs additionally
need signed charge/payment evidence and an unambiguous balance identity. Corrections
change only request-local projections and are disclosed in balance confidence;
feeds and stored records are unchanged. The historical file writer discarded opening
balances even when the source supplied them. Those imports retain their recorded
figures below High, naming the missing opening or sign evidence. Arithmetic failures
and bounds also retain readable figures below High. Historical observations cannot
borrow a later feed's confidence or suppress a correction disclosure, including
after a confirmed zero on a closed account. Imported history with an unresolved gap
or a read-time correction caps balance confidence at 80%, even for an exact-date
selection. Same-date observations and timestamp ties never clear the gap. A
read-time correction also stays below High when it is the latest observation,
with the independent closing-statement check still needed. Reconciled unchanged
imports and provider-only controls retain their existing confidence.
The coarse import ceiling runs before closed-account exclusion and examines
counted and excluded accounts alike, regardless of account declarations or
observation timestamp ties. Any imported observation without a stored opening
balance also stays at 80% or lower, including exact source cells and signed
positions. Each affected account names its reason and missing statement evidence;
returned figures and correction arithmetic do not change.
Signed imported positions also require agreement with the stored current field
and exact statement closing in the account's sign convention. A retained opening
does not clear disagreement. Current and historical conflicts cap confidence at
80% before lifecycle exclusions, with each conflicting figure disclosed.

Money queries read row, account, account-review, approved-link and pair evidence
in one bounded SQLite snapshot. The pure membership classifier in
`ledger-analysis.js` serves both product analysis and the clean `txn` view.
The final read-only SQL runs over request-local JSON CTEs frozen from that
snapshot, so concurrent sync cannot combine fresh amounts with old decisions.
Each frozen JSON array is at most 900,000 UTF-8 bytes and holds whole records;
UNION ALL reads them without rebuilding an oversized SQLite value. Snapshot
objects use at most 30 function arguments. Transfer ambiguity flags are grouped
once by endpoint before joining transactions, preserving ambiguous rows without
repeated scans of every candidate pair.
Unknown classifications retain the existing counting defaults with an explicit
estimate flag; the guide requires disclosure, never a refusal or hidden row.
Money SQL supports indexed calendar windows with a six-day pairing margin,
while whole-history feed edges preserve precedence. Caller plans and trusted
pairing have fan-out guards; timeout starts a 40-second cool-down because D1
statements cannot be cancelled here. Frozen classification decisions are bound
beside their own rows, avoiding a quadratic JSON-backed membership join.
Document SQL metadata follows the same live/custom-API visibility policy as
fetch and exposes only safe source status columns. Remote connector consent
discloses read-only bank/card access; the direct SQL route remains owner-only.
Local and remote MCP retain the same bounded reviewed money repair messages.
Returned rows also have a 1,000,000-character output budget with an explicit
truncation reason; D1 builds results before this Worker output check.

Money answers leave qualifying own
moves out of the lead figures when both accounts are connected checking,
savings or card accounts in scope and reciprocal directed references resolve
uniquely to the owned counterparties. Customer, refund, income or outside-payee
conflicts on either leg keep the pair counted. A connected card payment supports
an exact directed outgoing reference plus an unconflicted "PAYMENT THANK YOU"
acknowledgement. Each leg affects only its own period. The
note offers "including transfers". A counterpart outside the question stays
counted unless "excluding transfers" is requested. Loan and card payments use
the shared `loanCardPaymentKind` rule: outgoing exclusions require an exactly
identified owned liability or a proved pair. A bank payment category alone
nominates uncertainty, never proof of an owned destination. An exact owned
endpoint does not require a reciprocal posting. Receiving liability
legs are not income. Answers disclose the payments separately; transfer flags
do not restore them. An explicit net request including transfers may additionally
show cited gross posted activity, labeled as neither spending nor income, while
keeping the ordinary net separate. The closed business/personal-role dispatcher retains its
account admission and unknown-membership disclosures, then injects this same
monetary reader for the admitted accounts. It cannot use the older role-local
reader to count a repayment as scoped income. Every excluding surface, including expense summaries,
outgoing rankings and monthly composition, itemizes the five largest excluded
postings with dates, account endings and citations. Additional postings have a
cited count and remainder amount. Only an exact owned endpoint supports the
label "payment to your own loan" and its destination ending. Every ranking list and conditional account total
also excludes these payments. A matching institution label alone cannot prove
repayment: destination identity requires a unique mask
or an exact stored label on an owner-reviewed liability, including linked account
members. Explicit bank expense categories, including fees, purchases and services,
veto identity-based exclusions. Monthly composition carries
each month's excluded cents, counts, kinds and remapped posting citations;
named vendor answers disclose both exact and accepted family payments.
Refund-description operands apply the payment predicate before keyword
selection. Named merchant, payee, recurring and vendor-family identities resolve
against the complete authorized scoped window before direction or payment
partitioning. Refund-only merchants retain their identity, zero spending and
cited receipts instead of falling back to a category. Conjunction ambiguity is
decided on that same identity snapshot and requires differing literal spellings.
A mixed description-only purchase/payment selection shows a cited ordinary
description subtotal and excluded payments, with payee attribution unconfirmed
and the named merchant total withheld. Payment-only selections retain their identity, figure and posting dates.
Unresolved named recurring selectors return no named or monthly amount and
request a precise payee; they never return another payee series. Monthly
composition keeps possible attribution beside each excluded amount. Description selectors use the same whole-word membership for figures
and exclusions; possible vendor matches keep their attribution qualification.
A final named-figure post-condition checks cited transaction identities after
reader composition and again after answer additions. Routing hints cannot erase
the original named selector. A foreign posting discards all figures and citations
from that reading, names the requested dates and covered accounts, and includes
known outside-window posting dates. If possible attributions exist, the refusal
keeps the uncertainty explicit instead of claiming there were no charges. That optional history lookup
uses only authorized, covered accounts and the bounded effective-transaction
reader; a failed lookup is disclosed without restoring a figure. Explicit
category-topic questions retain their category path when no named payee exists.
Qualified possible matches and explicitly unattributed deposit-review context
cannot establish a named total. Named ranking payment summaries and conditional
account figures use the selected identity rather than the whole account pool.
Immediately before serialization, the named-answer boundary derives the boolean
`attribution_incomplete` for each period and each month from the original
identity snapshot and retained references, including partitioned payments,
refunds and unlisted ranking candidates. Any possible attribution in that scope
sets the flag, even when the answer has a nonzero exact subtotal or omits the
possible row from its citations. One final scope renderer uses that flag to
withhold aggregate zero and absence clauses across named spending, merchant,
monthly, ranking, recurring, named expense/category, payer and vendor-family
readings. Independently composed per-account rankings use the same boundary
before their structured results are embedded. Empty rankings become unknown
rather than `found: false`. The affected
scope is incomplete and zero aggregate aliases are withheld. For a withheld
claim, the renderer adds one sentence saying the store's own total is not
confirmed. Payment postings and proven refund
receipts keep their amounts and citations, including zero-valued postings.
Named exact-amount payment misses re-read the authorized window without the
amount filter and revalidate the account mappings before reporting a bounded
absence or possible match. A failed re-read cannot establish absence. Monthly
payer views retain a proven attributed receipt subtotal and its rebased citations,
while leaving the full payer income and month completeness unconfirmed.
Exact-only zeros and empty covered months retain their behavior. Other amounts
keep their arithmetic, and payments never become spending.
Monthly composition retains separate received-money and refund cents plus
rebased receipt/refund posting rows. Each month labels refunds and other credits
separately from payments and ordinary spending.
Disclosure includes every excluded posting, including independent receiving
liability legs. Structured rows retain the payment kind, posting account and
optional proved own-loan destination ending. Truncated merchant and category
lists carry remainder amounts so each partition sums to the spending headline.
Every displayed summary group and remainder cites all its supporting postings;
merchant and category partitions share the same complete posting references.
Monthly possible-attribution receipts carry each child's match basis, qualified
posting membership and separately excluded payment rows with rebased citations.
Ordinary named amounts remain withheld when attribution is uncertain, while
independently admissible payments retain their dates, accounts and qualifiers.
Possible payment-only selections retain uncertain attribution after partitioning.
A covered month can become an empty store zero only without any possible
candidate, including excluded payments. The month retains one reference pool,
with separate rebased posting lists for its ordinary amount, payments, refunds,
other receipts and directional money-in/out measures. Each displayed figure
uses only its own members. Mixed confirmed/possible store subtotals cite each
set separately; possible rows never enter the confirmed store amount.
Expense summaries name covered accounts and separately read pending activity
within the same covered window; pending citations never contribute to spending.
Aggregate monetary readers retain their existing payment partition and category
selection rules. Transfer competition still uses the complete
padded snapshot before payment endpoints are removed from eligible pairs.
Contributions to investment or retirement accounts and other account kinds
stay with an explicit reason. Withdrawal inflows into move-kind
accounts are excluded only by the exact case-insensitive category
`TRANSFER_IN_INVESTMENT_AND_RETIREMENT_FUNDS` (proposed or confirmed) or a pair
from an investment or retirement account that passes those same directed
counterparty and conflict checks. A paired outgoing leg also leaves
the lead when in scope. Description words never authorize withdrawal exclusion;
"including withdrawals" restores it. A qualifying loan or line-of-credit advance
into a selected checking, savings or card account also leaves both in-scope
legs out of the lead. This requires reciprocal directed references to the owned
accounts, equal amounts and no customer, refund, income or external-payee
conflict on either leg. The immediate directed locator must resolve exactly to
one owned account. Ordinary ONLINE, AUTOMATIC, MOBILE and INTERNET transfer
channels and unprefixed TRANSFER keep that same exact-counterparty requirement.
Unconnected repayment nomination is separate from confirmed payment membership.
`possibleUnconnectedPayment` recognizes closed card-payment and loan-repayment
bank-text openers. An unrelated connected liability cannot prove a destination;
an exact known endpoint retains the existing ownership and expense-category
rules. A structured merchant identity vetoes card nomination, while explicit
loan-repayment words still nominate the lender row. These outflows leave all
spending, ranking and recurring pools and retain one quoted, dated, cited line
per posting in `possible_payments`. Loan text naming fee, interest, principal,
capital or charge components, or more than one amount, withholds that scope as
`loan_payment_mixed_components`; no amount splitting is attempted. A possible payment that conflicts with a confirmed category withholds the
spending figure instead of silently turning a reviewed expense into zero.
Existing ownership refusals retain their original reasons. Monthly
composition keeps these candidates and rebases their references independently
of amount operands. Accepted conservative withholding for confirmed expense
categories on owned card-payment channels remains unchanged.

The recognized-payee and unresolved-component readers share `isOwnedMovementChannel`
in `ledger-analysis.js`. It accepts only payment, card payment, credit card
payment, loan payment or transfer, with at most one of those channel prefixes
after normal text normalization. Unconfirmed ownership withholds the component
and discloses a possible own movement. Bare typed liability channels without an
exact owned endpoint also withhold; a prefix cannot change either decision.
Unqualified payment and transfer channels keep the advisory policy unless an
exact endpoint matches the disclosure-only unresolved-ownership inventory.
That inventory never authorizes exclusions or contributions to a total.
Reciprocal bare masks are supported; an outside sender with
a later account mention, multiple candidates, or unparsed trailing memo text
does not establish an advance. Advisory or ambiguous loan pairs stay counted;
"including loan proceeds" restores proven advances. The unchanged gross sentences always
remain visible. Lead lines use "money in"/"money out" so clients parsing gross
"credits"/"debits" cannot subtract twice. Existing JSON keys remain gross or,
for `if_own_transfers`, conditional; additive lead and exclusion fields explain
the presentation. Lists filter the lead before applying their limit and keep
the original gross rows separately. Exclusion notes only describe rows feeding
the requested figure, including a displayed Unsorted total. For limited lists,
removal amounts and flips describe only exclusions affecting displayed rows;
below-cutoff exclusions are labelled as belonging to the wider candidate pool.
An unavailable document search retains authorized ledger coverage gaps and a
completed-month next step, while withholding candidate records and citations.
The transfers view
keeps its outgoing-date semantics. Unmatched hints remain visible; a category-
backed withdrawal explicitly says it was left out of the lead and kept in gross.
Bounded profit and net income forms route to `kind: totals`, with
`measure`, `net_minor` and the label "money in minus money out, not accounting
profit or cash flow". Cash-flow requests return `cash_flow_unsupported` with no
figure or model fallback: unpaid card charges do not measure cash movements. The net sums only in-scope checking, savings and card lead figures;
other account kinds are listed with a reason and no eligible account means
`unsupported_question`. One supported period and fully consumed grammar are
required. The three flip clause families are bounded and reject duplicates,
contradictions and other qualifiers. They apply to totals, largest, deposits,
merchant, category and recurring, never balances, payments or the transfers
view. Positively recognized money intent outside the deterministic grammar
preserves the document response and adds one leading
`ledger_wording_unsupported` gap. A money word inside a policy or document
question is not enough; those questions preserve the ordinary document response
byte for byte.
Recurrence uses at least three charges, bounded weekly/monthly intervals and
integer amount tolerance; results are explicitly detected rather than confirmed. Category proposals and Unsorted remain visible. Ambiguous groups,
incomplete coverage and unreadable rows cannot establish a total or absence.
Period totals, single-charge rankings, recurring evidence and calendar-month
composition share the certified account subset policy in `ledger-period-scope.js`.
An answer using 33 of 41 requested accounts retains that original denominator,
identifies the eight omitted accounts and explains their missing period coverage.
The subset cannot establish a whole-ledger total, ranking, subscription census
or period difference. Unknown coverage starts are never inferred from a sync
timestamp. With no covered accounts, period readers refuse; monthly composition
retains unavailable months with coverage, match or read reasons and no figure.
Zero or an empty ranking is supported when at least one account covers every
requested date, always labeled partial if any in-scope account lacks coverage.
This includes requested dates within a partial calendar month. Each comparison
operand keeps its own covered-subset result or coverage refusal.
For monthly merchant zeros,
a literal merchant also needs an exact match in another month and no possible
matches or excluded own movements in the empty month. Partial monthly figures
use `subtotal_minor` or the explicitly named inflow/outflow subtotal fields.
Partial combined inflow, net and recurring estimates use covered-scope fields
while whole-selection aggregate fields remain null. Transfer uniqueness still
examines the full authorized inventory and padded row pool before either endpoint
can support an exclusion. Missing dates cannot remove a competing transfer leg.
Every broad, named and per-account view uses that same competition pool;
coverage and endpoint eligibility apply only after mutual uniqueness. If a
candidate pair has an ineligible endpoint, its readable selected leg remains
visible as an unproved transfer instead of losing its uncertainty label. Net
measures recheck checking/savings/card eligibility after period selection. An
empty contributing subset is unavailable with no numeric net subtotal, retaining
the original denominator and both coverage and account-kind exclusion reasons.
For a money-in-only question, recorded inflow is the gross sum of posted,
non-removed credits on the covered accounts. Outside inflow subtracts only
structurally matched own transfers, with both legs cited. An unpaired
transfer-looking credit remains in both figures and appears once as a possible
own transfer with its bank description quoted and cited. This does not establish
income. Mixed in/out totals and net figures exclude proved movements and retain
unpaired candidates with a disclosure. Spending and income exclude possible
own movements and disclose them, or withhold.

The individual-charge ranking reader requires a locally proved transaction unit.
Its closed normalized operation grammar requires a transaction as the ranked
subject, with amount as the metric. Grounded literal selectors and per-account
transaction lists occupy distinct suffix roles; ranking accounts by their
aggregate charges cannot enter that reader. Unknown operations refuse before
transaction reads. The deterministic parser carries its fully validated ranking
core separately from consumed transfer, withdrawal and loan-proceeds modifiers,
while preserving their flags and duplicate/conflicting-modifier refusals. The
compiler carries the admitted operation separately from answer details, while
full-clause scope and calendar guards remain in force. Locally validated day and range literals
travel with the compiled ranking as calendar roles; operation admission consumes
those roles without maintaining another date grammar. Invalid and future dates
never acquire that authority. This does not implement vendor-total or account-total
ranking. Early-month expense composition retains both the current
covered amount and the previous complete-month amount with their dated scope.
Named payment arrivals match whole counterparty words. An explicit payee
supplies sender evidence; otherwise a directional sender or opening sender
phrase is required. An amount narrows that same attribution rule and cannot
promote an invoice subject to payer. Merchant income uses the same sender
extraction; unresolved attribution remains unknown. Generic-only sender clauses cannot identify
an amountless payment, in named, `from` or `via` forms. Exact-amount questions
retain their exact-cent constraint on the attributed sender. If no sender match
exists, exact-cent posted inflows in the requested account window are shown only
as possible matches, with their bank text and an explicit attribution assumption.
They have no payer total and never confirm receipt from that payer. When there is
no exact-cent row, the answer states only that no deposit of that amount exists
on the named accounts within the displayed dates, leaving payer identity unknown. Budget, approval and planning qualifiers
stay with documents instead of becoming merchant filters. Only posted inflows
match. Without a
supplied period, a named payment without an amount searches 60 days; exact
amounts retain the 30-day default. Recent deposits use 14 days, and largest
expenses without a count list ten. A bare reference to the current named month
ends on the owner's today. An explicit `in <Month YYYY>` requests that
complete calendar month. A future start refuses with no figure before ledger
SQL. A window extending into the future is read only through the owner's today,
with a partial label, `requested_to`, and incomplete ledger and coverage flags.
Coverage supplied for future dates cannot establish future activity. A valid
owner zone is required whenever an explicit window might reach the future;
wholly past explicit windows retain their fixed bounds. After literal selectors
are removed, every unconsumed complement around calendar operands must use
admitted financial wording. Unknown prefix, bridge and suffix restrictions
refuse before facts; an incomplete evidence gate cannot retract a displayed
wrong amount.
Relative period responses retain their actual owner-time-zone window.
Unrecognized bank names, entities and unsupported analysis still use documents
rather than widening account scope.

Merchant selectors preserve literal `and` and `&` as different labels. Redacted,
shortened or unknown labels refuse; an unmatched conjunction substitution
returns `merchant_selector_ambiguous`. Quote the original list line instead of
guessing hidden text or reporting zero.

Named vendor spend certifies only exact structured payee identity after NFKC,
case and punctuation normalization and explicit processor/store decoration
cleanup. Only a terminal store number is removed; words after a number remain
identity because no structured location field proves they are decoration.
Requested selectors are never shortened. Whole-word prefixes, including short
brands, are name matches only. Abbreviations require owner-reviewed identity
evidence; shared code contains no business-specific alias list.
Name matches show each stored payee, integer-cent amount, count and citations,
plus a combined name-match subtotal separate from the exact-payee subtotal.
The answer labels them "matched by name, not confirmed" and asks whether they
are the same company, including when no exact payee exists. Any included name
match makes the answer incomplete, with no complete total or receipt. Conditional
transfer figures obey the same separation. Description-only outflows remain
possible evidence. Refund inflows and proved own-account movements retain the
existing spend exclusions. Exact-only answers retain their citation limit.

When no exact, name-match, or description-only evidence remains, the answer is
"No charges found for <payee> from <start> to <end> on <covered accounts>".
It carries no amount or follow-up padding. Optional "Possible matches:" labels
require normalized edit distance at most two and never contribute amounts or
citations. Missing-history accounts remain excluded from this bounded claim.
Unbounded "did I ever pay" and "what do I pay each month" wording still refuses
honestly; no history horizon or recurring monthly measure is inferred.

Partial imports cannot enlarge a certified complete interval. They retain all
transactions but downgrade an expanded window to partial. Legacy complete rows
with the old partial-export basis note return `coverage_review_required` until
independent review re-establishes coverage. Cross-format imports refuse
overlapping provider-ID and ID-less windows before writing, and SQL guards
repeat the decision inside transaction writes. Existing mixed-identity same-day
amount/direction candidates return `bank_export_overlap_review_required`; no
automatic merge, deletion or recertification occurs.

Plaid duplicate review distinguishes a removed Item from a still-connected
one. A removed Item at the same institution can be ignored only after proving
there are no retained ledger accounts (including superseded rows), transactions
(including tombstones), balances, coverage, obligations, or prior promotion
progress. Its abandoned staging is cleared in one guarded D1 batch before the
new exchange. Disconnect also clears staging atomically with its revocation
request, and confirmed revocation repeats the cleanup for older pending rows.
The sync lease fence prevents late staging or promotion after disconnect.
Ledger history, owner assignments, and revocation receipts are retained.
Same-institution removed history refuses before exchange with
`plaid_reconnect_support_required`, including legacy history without an account
identity locator. Automatic history reattachment is not implemented here.
Active duplicate checks continue to refuse matching or ambiguous accounts.

Plaid historical promotion derives an empty window's start from its saved
requested days and queue date, never from absent transactions. A legacy
complete feed with no start may use that same completed provider receipt only
when it has no active stored transactions at all, at least one confirmed zero
balance, no nonzero or unknown balance observations, and no staged refresh.
The coverage source, provider history completion, finished date and last sync
must agree. This conservative read-only exception cannot suppress a twin or
extend a request beyond the proven provider interval. Transaction snapshots
recheck that evidence beside the rows, so a concurrent change refuses.
Ledger citations expose masked accounts, amounts, dates and feed sync time.
The boundary follows the financial-map owner guard: exact-document access,
non-owner principals, narrowed grants and request filters fall back without a
ledger read. Remote MCP Ask currently enters with unrestricted owner scope.
Unsupported positively recognized money intent bypasses ledger reads, preserves
the document response, and adds one leading `ledger_wording_unsupported` gap.
Policy and document questions that merely contain a money word preserve the
ordinary document response unchanged. Supported ledger questions outside known
collision coverage can fall back with ordinary coverage guidance. Document-age
gaps explicitly describe retrieved documents rather than the bank feed.

Explicit `Last updated`, `Updated`, and `As of` ISO-date lines, plus title
`(started YYYY-MM-DD)` and `(updated YYYY-MM-DD)` annotations, establish content
freshness for file records. The newer explicit content or filename date wins;
provider event clocks are preserved. `refreshContentDates` in
`worker/src/lib/content-freshness-maintenance.js` is an internal, injected-D1
maintenance function for existing records. It previews by default, pages at
most ten documents, refuses partial reads over 500 chunks, checks the observed
revision in one atomic batch, and verifies document/chunk dates plus outbox
entries before advancing its cursor. It deletes no records and performs no
provider calls. A caller resumes with the returned cursor; a blocked receipt
requires review. This is not an automatic migration or a new CLI command.

File-title families are formed before the result limit within source, entity,
client and folder boundaries. Only `.md` notes collapse to the newest canonical
file. Dated business files (`Invoice 2026-11-01.pdf`), numbered downloads
(`invoice (1).pdf`) and equal names stay separate records, because each can be
another bill: the month named in the question leads its series, otherwise the
newest does, and after four files a series alternates with other records. An
untouched copy and a labelled backup give way to the original; backup-only
families move below canonical results. A question that names a month or a day
also retains the older notes, and explicit history queries retain versions.
Domain synonyms add a separate keyword lane alongside the unchanged original
query. Capitalized name misses can try a unique edit-distance-one spelling from
a bounded page of 500 authorized metadata records plus retrieval candidates.
Title, client, sender and attendee fields provide candidates. Exact token search
runs first where the original keyword pool was nonempty. Ambiguous variants
are not selected. This is a bounded rescue, not a complete identity directory;
older metadata outside the page may be missed. Matched spellings travel only in
private results/citations and the answer, never service logs.

Ordinary current-state claims from reliably read primary or owner-confirmed
records may be qualified with their exact observation date and age. The verifier
receives the retrieved context for a separate newer-conflict check. Relationship,
financial and operative-value gates remain in force. Synthesis verifies each
item using its own citations and exact supporting spans, drops unsupported
items, and preserves missing-coverage disclosures. Financial vetoes still run
on the returned answer.

After final prose rendering, `temporal-guard.js` can veto an approved
non-money answer but cannot approve one or substitute a fact. Future-event
dates are checked against today's day in `BRAIN_TIMEZONE`, passed from the
manifest's `client.timezone`. Missing or invalid zones produce an explicit gap.
Authorized retrieved candidates, including uncited ones, can disqualify a
later event for the same named subject. Calendar start instants retain their
offsets for same-day ordering; mail sent dates never stand in for appointment
dates. Yearless dates require a unique cited occurrence, and recurrence wording
alone does not establish one. A newer reliable record about the same status
item can disqualify older support even when the model reports no conflict.
Refusals retain retrieval gaps and candidates but clear approved citations.
This is bounded evidence checking, not a calendar expansion or complete corpus
search. The existing evidence and dated-status gates still run first.

Questions about the owner's own calendar (a day or a week, the next or last
event, a free time) do not go through retrieval. `calendar-question.js` takes a
question only when every word belongs to such a question; any other keeps its
ordinary reading. `calendar-days.js` reads the saved events between two local
days from D1: single events by date, repeating events from their saved rule
(`calendar-repeat.js`), single dates that were moved or called off, and
Outlook's current status. `calendar-answer.js` and `calendar-words.js` turn them
into the answer in the owner's zone, with the current time, the time of the last
load and everything that can be missing. No provider and no model is called. A
rule that cannot be worked out is named, never guessed. `/api/rag/think` (so also
remote `ask` and `brain ask`) and the desktop tool `brain_calendar` share this
one reading. Limited connections, grants, zones and other filters do not get it.
A next or last question that no saved event can answer stays with retrieval,
because a saved call or message can know more. So does a loose one ("what is
happening with my loan this week") when the calendar holds no such event.

The rule is worked out when reading, not by loading a second Google window with
`singleEvents` on: every Brain already holds rule, start, end and zone, so a
calendar that an older version loaded answers at once, for any date, without a
second cursor. A single date that Google called off has no record of its own.
The load keeps it on the series as `cancelled_dates` (`calendar-single-dates.js`),
and the first laptop load of this version reads the older ones once, ids only. A
date with its own record always decides for itself. Until that load has run, and
for a calendar that only the cloud loads, the answer says that such a date can
still be listed. The laptop's Outlook load looks up each event that left its
30-day-past and 90-day-future window by id before it marks it as gone.

For a query, the Worker builds two independent candidate sets: semantic matches
from Vectorize and keyword matches from D1 FTS5. Metadata filters are applied as
early as the backend supports. Reciprocal rank fusion combines the rankings.
Optional reranking may reorder a bounded candidate set when explicitly enabled.
Scaffolding files are demoted rather than silently removed.

D1 runs one statement at a time, so one slow search holds up everybody. A
keyword filter therefore never joins `chunks` while FTS5 ranks. Each rule is a
set of chunk ids read from its column's own index (from `documents` for an entity
or a zone, from the grant's list for a grant) and compared with the FTS rowid.
The statement itself leaves out a set too large to be worth building, and the
ranked page repeats every rule. A new filter column needs an index and a place in
`KEYWORD_SET_COLUMNS`. A statement that already names its records takes the
filter's index out of the plan (`named`), because D1 keeps no row counts here and
would otherwise walk a whole source. `search-filter-sets-1224.test.mjs` compares
the rows with the full query and counts the rows opened.

Explicit calendar, meeting or Zoom, and iMessage or text-message wording adds
supplemental candidate lanes using the durable `category` or `platform`
metadata. Each lane is prefiltered before Vectorize top-K and the FTS limit,
then fused with the ordinary whole-corpus lanes. It is not a hard source filter:
cross-source evidence remains eligible, and a document already present in an
ordinary lane receives no duplicate hint vote. Generic decision questions get
no guessed source. Relative date phrases are not converted into hidden date
filters. The owner's timezone is used only by the final temporal veto, not to
narrow the evidence available to retrieval.

Retrieval first collapses multiple chunks from one document. It also collapses
same-source, same-date documents with the same canonical content hash before the
public result limit, so copied files cannot occupy several evidence slots. The
source and date remain part of the key because identical text can be a valid
record at a different time or in a different connector. The internal content
hash is removed from the response. This is retrieval protection, not physical
deduplication: source lifecycle rows remain intact until an alias-aware storage
plan can preserve update and deletion semantics.

Evidence independence uses a separate metadata contract. A producer that knows
the origin of a document may set `metadata.evidence_lineage` to version 1 with
kind `source_record`, `derived_record`, or `agent_derived`. A derived record must
name every durable source-family id in `root_ids`. A source record may omit
`root_ids`, in which case its own fully qualified document uid is the root.
Malformed contracts are rejected on new ingest. `family_of` still describes a
physical split or import family, but does not by itself prove that the content is
primary evidence.

Retrieval keeps unknown-lineage documents and allows them to support what they
directly say. Their filename cannot promote them to primary or derived authority,
and they earn no independent-corroboration credit. Documents with overlapping
roots form one corroboration group even when one is a generated report and the
other is its ledger. Public results expose only opaque family tokens and a
plain-language lineage status, never the underlying root ids. Agent memory writes
are always stamped `agent_derived` in both metadata and native text so export and
reingest cannot turn an agent's restatement into a new primary source.

Money answers add a deterministic veto after ordinary verification and partial
rendering. It can remove approval but never grant it. Money claims require
reliable citation dates, eligible non-agent support and matching figures,
months and account identifiers in the exact cited excerpt. Agent instruction
files and explicit AI authorship of any artifact are one-way demotions
to agent-derived T4, even if another metadata field claims primary provenance.
Generic agent or assistant roles require an AI qualifier, such as AI assistant,
AI agent, virtual assistant or chatbot. Named AI products remain authorship
terms. Payment actions described as "made by" do not establish authorship.
Unknown lineage alone does not disqualify a dated primary record from supporting
its own cited span; it still earns no independent-corroboration credit.
Agent-derived or T4 material cannot be the sole support for money. Document
excerpts never establish whole-window absence or statement completeness; that requires a
separate deterministic ledger contract. Explicitly unconfirmed money answers
remain partial, and all computed retrieval gaps survive a veto.

Verification recognizes last/past N days, weeks or months, next N days,
year-to-date, so-far month/year, this quarter and numbered calendar quarters.
These are UTC calendar-day bounds, including the rolling boundary days with an
exclusive upper bound. Month shifts clamp at month-end. They constrain the
money verifier, not retrieval filters or the existing present-status ranking.

Administrative query timing adds optional `stages.<stage>.error_kinds` to
failed spans. Each list is deduplicated, ordered by a fixed nine-kind vocabulary,
and contains at most nine entries: `d1_overloaded`, `d1_timeout`, `d1_sql_error`,
`d1_bind_limit`, `vectorize_error`, `aborted`, `deadline`, `network`, `unknown`.
The existing bounded search-failure classifier supplies the D1/provider kinds;
abort and deadline signatures are diagnostic only. Raw exceptions, SQL, binding
values, questions and source text never enter timing. A manually closed failed
span without an exception uses `unknown`. Successful spans omit the list, and
version-1 receipts without it remain valid. The MCP/probe projector rebuilds
lists from this vocabulary and rejects oversized lists. Existing administrative
visibility and model-content boundaries still apply. Timing does not change
search settlement, retries, readiness, evidence admission or confidence.

One question has one clock: `worker/src/lib/answer-budget.js` holds every limit
with its field evidence. D1 questions and plain searches carry it. The
newest-mail comparison keeps its own clock; the monthly report and the
installer's proof question have none and run as before. The clock only ends
waiting and approves nothing. A step that ran out of time is a failed step with
the gap, notice and lower confidence of a provider failure, an unfinished check
is never a passed check, and a stored page that was not read is never shown.
Search goes on with one finished half once it has records. Stored pages are read
in rank order, two at a time, and late ones are set aside; after a late search
the best twelve are enough, so that an answer can still be written. A plain
search reads its pages ahead of source coverage. A draft or check starts only
while it can probably finish. A draft that needs a second one
gets it only while that one and its check fit too; otherwise the first goes
through the same check. A last line that only repeats a gap the writer was told
of is taken out instead of being written again, because that gap is shown with
every answer.
When writing or checking ran out of time, `RECORDS_IN_TIME_LINE` leads the quoted
records beside an `answer_time_limit` gap. When nothing could be read,
`BUSY_BRAIN_LINE` leads the reading and no absence is claimed. When a part of the
search failed and the rest found records, `PARTIAL_SEARCH_LINE` leads them.
Acceptance admits exactly these three lines. D1 does not cancel a running
statement, so a read that was left is never repeated beside itself. A read that
D1 refused (7429) did not run: the first keyword read goes on with its smaller
plan, and all other reads of a stage share one repeat after a short pause, inside
the same clock. The owner's corrections are read while
a document answer is written; when they could not be read, the answer says so and
acceptance asks again. AI cost rows and answer-service checks are written through
`ctx.waitUntil`. The spending cap still charges the running Worker first, counts
an abandoned call at its highest price, and falls back to the reduced allowance
when today's total cannot be read in time. The local connection gives these two
routes 80 seconds, repeats a failed search only after a quick failure, and names
a day it had no time to look up separately.

`/api/rag/unified` returns ranked evidence. It has no universal relevance floor,
so a result list by itself is not proof that the corpus answers the question.
`/api/rag/think` is the owner-facing answer path: it generates an answer from
retrieved evidence, requires citation discipline for claims, and reports gaps
such as thin coverage, staleness, undated sources, or a single-corpus result.
Every result and citation carries its source identity plus date and extraction
provenance. The owner app, CLI, remote MCP tools, and verification report keep
uncertain dates and OCR warnings beside the citation so stored trust metadata
cannot disappear at the final reading surface.
An OCR read counts as reliable evidence at query time only when both hold: the
OCR receipt ingest stored in the document's `metadata.ocr` shows a complete
read with zero unreadable pages, and the retrieved chunk carries no
`[[UNREADABLE]]` mark (a bounded excerpt is judged by the whole chunk it was
cut from). Page coverage alone is not enough, because a page stays "read"
with marked illegible regions inside it. D1 retrieval judges the receipt while
the metadata is on the row and returns its verdict as `scanned: true`; every
later reader honours that flag and re-checks the passage. Every other OCR
read, including `ocr_partial` and a scan with no receipt, stays citable but is
never proof. An answer resting on a counted scan carries a `scanned_evidence`
gap whose fixed sentence every one of those surfaces shows. A requested tax
filing held only as a scan that ends in no answer keeps the
`tax_evidence_unreadable` gap and notice.

Query-time provenance recovery is deliberately narrower than receipt
validation. An older Gmail, Drive, upload, or curated-sync row may expose
`text_basis: "legacy_native"` only when its producer and native extractor are
recognizable and it carries no OCR, migration, incomplete-extraction, banner,
or unreadable marker. It remains `provenance_assessed: false` and is never
written back. Drive and upload artifacts may receive the one source-record
lineage the same producer would stamp today, but Gmail and Markdown or text
notes never do. Authority recognizes executed court-order phrases as primary
artifacts while draft, unsigned, proposed, redline, template, and review copies
remain T3 below the executed or filed version.
Ingest accepts `occurred_at` only as `YYYY-MM-DD` or an RFC 3339 instant and
rejects ambiguous or impossible dates before any write. Calendar citations keep
the event's local day, while a persisted RFC 3339 start with an explicit offset
orders events within that day for current or latest questions.
The optional read-only proxy key is accepted only on retrieval routes. The full
admin key protects ingest and operator administration. The app uses passkey
sessions plus the companion app header, and D1 applies exact owned-entity or
exact-document scope before returning evidence.

Coarse capability grants use the registered source's `sources.zone` value as
their authorization authority. The source predicate is part of the D1 query
that reads chunk text, and scoped writes must also name a source inside the
grant's allowed zones. `documents.zone` and `chunks.zone` are derived
projections. Migration 0033 keeps new rows aligned at insert time, while
`brain diagnose` reports legacy projection drift and partial source assignment.
Every `brain zone` assignment repairs up to 1,000 live documents and 1,000
chunks in the same transaction as the source registry update, reports what
remains, and can be repeated until the legacy projections converge. No retrieval
path may trust those projections before that bounded repair completes.
The CLI retries only two HTTP 500 answers for an exact source-to-zone POST: the
field-observed HTML/proxy page, and a JSON answer in which the Brain names a D1
fault that clears by itself. It repeats the same idempotent assignment at most
three times with 1, 2, and 4 second delays, announces that the prior pass may
already be committed, and preserves the last confirmed checkpoint on
exhaustion. It does not replay other JSON 500 responses, other statuses,
transport failures, list requests, or partial assignments.
The exact access-zone readiness audit compares every live document and chunk
with the source registry, so its cost grows with the corpus. It runs only from
the explicit zones and `brain check` path, not from polled health or owner
status. A future routine status surface must use transactionally maintained
aggregate counters rather than moving this scan into its request path.

### Last call, file ownership and record outlines (next-update candidate)

`person-call-request.js` recognizes a question about the last call, meeting or
texts with somebody. `person-calls.js` then compares saved start times beside
the ranked search and looks for the person in the title, guests, speaker labels
and host. One statement examines the 400 newest calls plus up to 40 whose title
has the name. It applies the zone, grant, filter, deletion and visibility rules
of a ranked row and has an eight-second limit. It only adds: after a failure the
ranked results stay and the answer says that a newer call may exist. Copies of
one call from different apps count once, and the fullest copy is read. A topic
behind the person ("with Casey about the roof") picks the newest of these calls
that says the word, and a newer one that does not is named too. The named
calls come first in the results and in the prompt. The Worker writes the first
paragraph from the saved times (`saved_call_note`, `saved_calls`). It carries no
citation and changes no confidence. Acceptance checks its shape, then holds the
reading below it to the usual closed grammar. D1 allows five terms in one
compound SELECT, so the name words are rows of one `json_each` list.

Both Drive readers ask Google for `ownedByMe`, `owners`, `sharingUser` and
`driveId` and save `metadata.file_owner`. Metadata is merged, so all of its keys
are always written. Each Drive result tells the owner in `whose_file` whose file
it is and which folder it is in. A reader with a grant or a zone limit does not
get that field. When the answer to a question about "my" things rests on
somebody else's file, the Worker puts one checked line before the reading
(`file_owner_note`). A file saved by an earlier version says that its owner was
not saved until the file is read again.

When a file leaves Drive and the owner keeps the saved copy, `whose_file` ends
with "saved copy from December 3, 2025, no longer in your Drive", and the same
checked line opens an answer that rests on it. Only the computer that reads Drive
knows these files. Its receipt carries `kept_copies`: file ids without names, on
64 pages, only the pages whose mark differs from the one in the opening reply,
and at most 10,000 ids at a time (`kept-copies.js`). The pages stand in
`source_events` under `@kept:<source>` and leave with the source. The date is the
day the copy was saved. A copy saved after the list came from a file that is there
again, and a Drive that the cloud reads has no such list; neither gets the words.
A search and a fetch ask for it inside the read for open Google content, so the
answer waits for no further statement. No migration is needed.

The first page of a record above 12,000 characters has an `outline`: the offset
where each sheet tab, slide, PDF page, attachment, earlier message and heading
starts, in the same joined text the pages are cut from. It holds at most 40
entries, or every sheet tab and attachment when there are more of those, within
2,500 bytes; `outline_more` counts the rest. A mail also lists its saved
attachment records with their IDs. Titles, names and headings are source data.
`record-tool-rules.js` tells an assistant on both connections about these three
things, behind the first sentence of each read tool's description.

## Local state and privacy boundaries

Durable secrets never belong in the manifest or MCP registration. The manifest
contains only a non-secret locator when Keychain is used. Standard durable
stores are macOS login Keychain, Windows DPAPI CurrentUser-protected files, and
owner-only Linux files. AI-tool registrations carry the manifest locator plus
the nonsecret local profile and resolve the current key when the MCP process
starts, so rotation does not leave stale copied credentials. The local
`owner-assistant` profile may read, write contract-checked records to the
registered `owner-notes` source, and run diagnostics. That source is
non-refreshable, carries customer-visible MCP provenance, remains unzoned and
excluded from named grants until assigned, and is classified as recollection
rather than authoritative evidence. The owner and an explicitly approved Brain
connector can still use it. A successful response requires exact D1 row and
source readback. A direct write proves that record, not complete conversation history.
It has no delete or access-control tool. Remote OAuth profiles are
a separate list and can never request `owner-assistant`.

The local MCP registration is user-wide, so repository instructions are not an
authorization boundary. `brain_remember` is marked as data-changing and
non-destructive, and the AI client's per-call approval must remain
enabled. The model's tool instructions require a direct current-user request,
but those instructions are defense in depth rather than proof of user presence.

Every shipped client request carrying `X-Admin-Key` requires HTTPS, except for
an explicit loopback test URL, and refuses redirects before sending the header.
The client also rejects a response whose final origin differs from the reviewed
request origin. This is a shared transport invariant because Node preserves
custom headers across a cross-origin redirect even though it strips the standard
`Authorization` header.

The owner-only source inventory is a narrow data-plane exception to the general
admin route gate. `POST /api/admin/brain/sources` accepts the full admin key or
an unscoped owner passkey session, rejects scoped grants, and reads D1 directly.
It never asks for Cloudflare account authority. Default mode returns a complete
or explicitly paged source receipt with masked configuration, physical/logical
storage, readability, freshness, extraction, and lineage evidence. Recovery
mode returns bounded opaque record identities and exact provenance/OCR reason
codes for planning only. Both modes are private, stable-snapshot contracts and
fail on observed corpus drift. Neither inventory mode can write, OCR, reingest,
infer an entity or period, expose a raw locator, or alter the existing MCP tool
set. A source row's `last_failure` is either `null` or the latest Gmail error's
revalidated closed receipt: fixed operation class, HTTP status, canonical
provider reason, aggregate checkpoint counts/readback state, and
cursor-preservation category. Raw provider messages, IDs, paths, cursor values,
content, and secrets never cross this boundary. `/zones` keeps its existing
aggregate semantics and authorization boundary.

Modern inventory reads use rowid work pages capped at 5,000 documents and
50,000 chunks. An 8 MiB metadata byte probe narrows wide pages before JSON
parsing, with the same mutation fence retained during narrowing. The client
keeps that narrowed limit on continuations. Transient read failures retry only
the failed cursor, within the existing whole-command request and time budgets.
Daily freshness reads visit no document rows and retry temporary receipt-read
failures. Exhausted reads remain unknown, with a stable code and installed
runbook link; they cannot certify freshness or approve a removal.

The required row key makes this source-inventory contract v3, including both
inventory and recovery cursors. Version mismatch is a refusal, not a partial
parse. A schema-39 database receives one narrowly matched compatibility query
that substitutes `NULL` for the not-yet-created `failure_evidence` column;
other D1 errors cannot enter that fallback.

The legacy CLI `provenance-repair` schema 1 contract is inventory-only. Its
preview still binds one exact source, manifest and source configuration,
semantic inventory and recovery generations, opaque candidate set, machine
readiness, proposed reset/no-limit rewalk mode, and OCR policy. It always
reports `can_apply: false`, because candidate disappearance cannot distinguish
repair from deletion, replacement, refusal, or skip. `--apply` stops before
manifest, credential, network, or source access. Schema-1 readback preserves
every prior candidate as unresolved even when a later inventory no longer
contains it.

Migration 0042 introduces a separate bounded observation ledger for one to ten
explicit local-upload originals. The private admin route accepts raw canonical
source-relative locators only in a JSON request, derives stable HMAC identities
from an independent recoverable D1 key, and never stores or returns those
locators. Seal, inventory, and verify are read-only. Record is append-only,
transactional, bound to one source snapshot and exact target set, and blocked
during an upgrade write pause. Schema 42 records and verifies only gaps,
failures, and adjudicated exclusions.

Migration 0043 adds a revision-scoped raw-original result-binding ledger. The
full-admin-authorized local ingest path hashes the exact bytes used by a
one-record extraction. The Worker derives the schema-42 HMAC identity from the
existing envelope locator and does not copy that locator into the immutable
binding receipt or ledger. Existing document identity fields still retain the
source-relative locator for retrieval and source lifecycle. A changed document
receives a new revision ID. Its final semantic content hash, provenance digest, original hash
and byte count, and deterministic binding hash commit atomically in D1. Full
receipt readback, not pointer presence, is the verification boundary. Exact
replay preserves the revision, while changed raw bytes create a new revision
even when extracted text is identical. Structural parts can share one opaque
original identity; `family_of` exports and legacy content remain unbound. This
provides provenance protection for a full-admin-authorized local ingest
assertion, not server-side raw-byte recomputation, and it does not establish the
identity of the producer binary.
Accepted outcomes remain blocked in both the Worker and the
schema-43 D1 trigger until a separate reviewed change authorizes their use.
Deletion, absence, replacement bytes, an unreadable original, or a changed or
incomplete result family therefore remains unresolved. Every observation
receipt says `whole_source_complete: false`; this contract neither enumerates
a source nor authorizes OCR or ingest.

Migration 0044 adds a two-phase, non-authorizing proof. Each raw-bound chunk
stores a Worker-computed digest over its exact revision ID, chunk index, title,
and stored text after title prefixing. A portable seal then binds the
all-and-only current logical family, with structural parts required to be a
complete contiguous set. The portable tables contain only opaque revision IDs
and hashes, not locators, document IDs, titles, text, queries, or citations.

A second deployment-local seal reads Vectorize before D1, binds the exact
outbox generation and mutation fence, requires target and global outbox zero
and corpus-wide vector-count parity, and runs the production owner retrieval
path twice without reranking. Both ranked results and citations must be
identical, and the top result and citation must resolve to the sealed family.
The final D1 insert rechecks the family and readiness state so a concurrent
corpus mutation fails closed.

Recovery restores portable members before their family header, but excludes
the deployment-local verification because recovery rebuilds Vectorize. A new
verification is required against the recovered projection. Historical headers
use a narrow import marker that can open only before any recovery data exists.
The artifact closes and checks that marker after import, while immutable
schema-43 binding validation remains active throughout. Schema 44 itself
remains non-authorizing. Ordinary observation recording and `result_family`
cannot create an accepted observation; the schema supplies evidence, not
repair authority or whole-source completeness.

Migration 0045 adds a separate accepted-resolution admission protocol on the
full-admin-only `POST /api/admin/brain/source-original-observations` endpoint.
The Worker accepts
`mode: "accepted_resolution"` for exactly one sealed target, with explicit
`record` and read-only `verify` operations. Each operation rebuilds the exact
schema-44 family proof and reruns the deployment-local Vectorize and production
owner retrieval checks. The gate never treats a historical family header or
verification row as proof that the present corpus is unchanged.

Initial admission requires the exact portable family header and members to
have already been written by ordinary `result_family` `record`. That prior
receipt is still non-authorizing; accepted-resolution consumes it but cannot
create it implicitly.

For `record`, the Worker submits the prior unresolved observation, exact raw
hash and byte count, family receipt, fresh verification receipt, and proposed
accepted observation in one D1 batch. An ephemeral admission table and its
triggers recheck the install-state generation and mutation fence, current
bindings, current family and chunk digests, global and target outbox emptiness,
and exact verification hash inside the write transaction. The trigger then
appends the portable resolution, deployment-local activation, and accepted
observation as one atomic admission. Stale proof, concurrent writes, conflicting
replay, or direct accepted-observation insertion fails closed.

The portable resolution records historical acceptance lineage. Currentness is
a separate deployment-local property that requires a matching activation and
verification plus the same live family, queue, generation, mutation, and
projection checks. Recovery exports the portable resolution but excludes
admissions, activations, and result-family verifications. Its import marker
closes only after proving an exact accepted-observation-to-resolution bijection
and empty local acceptance state. The recovered deployment must rerun the
one-target proof and append a fresh local activation before the resolution is
current there.

Migration 0046 closes the remaining cross-machine history race without a
mutable head row. `source_original_observations` adds an immutable chain
version and prior-observation hash. Each normal insert must name the latest
same-original row observed by its reviewed plan, while the first row names
empty history. D1 checks that predecessor inside the insert transaction and a
partial unique index prevents two schema-46 successors from sharing it.
Schema-42 through schema-45 rows remain a version-zero prefix for upgrade and
recovery compatibility. A schema-45 accepted row may resolve an earlier
non-immediate gap because that was legal when it was recorded. Recovery retains
such a row as historical evidence, but it is not current under schema 46 and
cannot be reactivated while its accepted observation fails the current-head and
immediate-predecessor checks.

Accepted admission treats the resolved gap as its predecessor. Exact replay or
recovery reactivation instead requires the accepted observation itself to
remain the current head. The current-acceptance view also requires the accepted
row to be the latest same-original sequence, so a later gap, failure, or
adjudicated exclusion demotes it without deleting evidence. Recovery validates
the immediate-predecessor chain before closing its import marker. Sequence,
not `recorded_at`, is authoritative because different computers do not share a
clock.

The stable `observation_hash` remains an event-receipt digest over the original
schema-42 canonical fields. It is not a self-authenticating chain digest and it
does not cover `predecessor_observation_hash`. Schema 46 binds the chain through
append-only D1 rows, transactional predecessor checks, and recovery-close
validation; the encrypted provenance artifact authenticates the exported row
bytes as a whole and protects them while stored or transferred in artifact form.
A future receipt-contract version may include the edge in its digest without
changing the meaning of existing receipts.

This dynamic SQL currentness is scoped to a fixed retrieval contract and
supported Worker, D1, and outbox-mediated mutations. Direct FTS maintenance,
out-of-band Vectorize writes, or a retrieval-code deployment can change ranked
results outside the D1 generation counter. Crossing one of those boundaries
requires rerunning the full accepted-resolution proof before the result is
relied on.

Every accepted-resolution receipt remains
`whole_source_complete: false`. Schema 45 does not wire the legacy
no-target `provenance-repair --apply` command, which remains disabled, and does
not grant authority for OCR, source-wide reingest, source-wide deletion,
deployment, or customer execution.

The held candidate adds a separate exact-target orchestrator for
`provenance-repair --target`. It accepts one owner-supplied source-relative
locator only for the manifest's enabled `corpora.local_folder` and a registered
upload source. It refuses target inference, multiple extraction records,
unreliable or incomplete text, and every OCR path. The orchestrator derives its
private retrieval query from the prepared native text and never sends that
query, the locator, the local root, original hashes, document identities, or
sealed internal receipts to public output.

Both preview and apply obtain the existing source-ingest lease before any
private manifest-content, source-file, credential, network, or Brain-state
access. Under the lease they recompute the canonical manifest and source
configuration, root identity, original bytes, local extraction, package runtime
fingerprint, active product and schema 46 or newer, vector readiness, complete authenticated
source inventory, and complete authenticated observation history. The history
walk uses one stable snapshot and is bracketed by a fresh inventory read so a
previous accepted resolution or a concurrent new gap cannot be hidden by a
partial page. Every mutation and retry asserts that the same lease is still
owned. The lease is held through final verification and released on every exit.

A pure sealed target plan is design evidence only. It cannot advertise apply
authority. Only the packaged orchestrator can attach current executor proof
after all of the leased checks pass and produce a public state-bound approval
hash. Apply reacquires the lease and rebuilds that proof before comparing the
hash. It sends one prepared single-record ingest envelope, reconciles stale
members only within that original's exact structural family, and never updates
a source receipt, source cursor, or source-wide removal plan.

The mutation sequence is fixed: exact-target ingest, exact-family reconcile,
shared vector drain, schema-44 `result_family` record, schema-44
`result_family` verify, schema-45 `accepted_resolution` record, then schema-45
`accepted_resolution` verify. Every response is validated as a closed receipt
before the next step. The accepted record is impossible before the portable
family has both been stored and freshly verified. Replay is idempotent only for
the exact same state; stale or mismatched receipts, recovery without local
activation, lease loss, response drift, or a changed family fail closed and
require a new preview. After recovery, portable history remains but the old
approval and local activation do not. A new leased run must establish fresh
deployment-local proof before reactivation.

This lane has deliberately visible side effects. Exact-family reconciliation
can remove stale siblings only from the selected family. The global drain can
process unrelated work already present in the shared outbox. Reingest and drain
can create embeddings. The result-family record and verify plus
accepted-resolution record and verify each perform two private production
retrieval calls, for eight probes total, and may create ordinary aggregate
usage records. None of those effects widens the receipt beyond one original or
establishes whole-source completeness.

The new-computer continuity report composes that same authenticated source
inventory with local-only observations. It reads the exact manifest, durable
owner credential, connector stores, declared local roots, LaunchAgent status,
resume state, current package entrypoint, technician skill, and Claude Code/Codex MCP
registrations. It never accepts an ambient admin key or credential-store mode,
enters a Wrangler session, opens a browser, refreshes a source, or writes. Its
JSON projects every observation onto four states: `ready`, `missing`,
`unproven`, or `inapplicable`. Raw paths, source and provider identities,
Cloudflare resource IDs, credential values, and cursor values remain inside the
inspection boundary. Since the source inventory masks cursors and does not echo
the manifest's Cloudflare resource bindings, legacy checkpoint continuity and
the exact deployed-resource match stay `unproven` until a future keyed receipt
can prove them. The current package's existence and self-declared version are
local facts only. Public release integrity and currency require an independently
resolved release target and artifact receipt, so the report also keeps that
claim `unproven`.

The Owner Financial Map has a narrow technician read/preview contract under
`/api/admin/brain/financial-map/` and a separate private review/confirmation
contract under `/api/owner/financial-map/`. Migration 0041 adds no inferred
history or backfill. Read and preview accept the durable admin credential or
the exact owner session. The complete private review, passkey options, and
activation require the exact unscoped owner app session with no admin-key,
CLI, or MCP fallback. The old admin passkey and activation routes return 410.
Every preview is a full closed snapshot of
the current entity and account inventory, any owner-declared expected rows that
are not in the ledger, and a finite entity-year horizon. Each entity-year names
its filing-unit, return, form, K-1, books, payroll, and expected-source
obligations. Opaque local map IDs keep that declared denominator separate from
nullable ledger evidence. Rows and current values are represented by
database-salt HMAC-bound references and hashes.
The immutable activation chain binds the map hash, denominator hash, inventory
generation, and one prior head. Local MCP can read and create an expiring
non-authoritative preview only. It has no activation operation. No map route
rewrites the ledger, sources, tax records, books, payroll, or accounts.

Google OAuth uses Keychain by default on macOS and a protected file under
`~/.brain/` on other supported paths. Scheduler logs and locks also live under
the private per-user `.brain` directory. These files are runtime evidence, not
repository fixtures.

The private Google install kit delivers the Desktop client download beside the
manifest. The manifest records the app choice. A company grant is saved
through Keychain or Windows DPAPI. The same credential record retains known
company client IDs across app switches so a withdrawn ID retains its origin.

Local provider renewal is serialized by the provider credential lock and rereads
custody after acquiring that lock. A data HTTP 401 forces renewal even before
access-token expiry, then permits exactly one replay. A second 401 fences that
record for reconnect; it cannot become a generic HTTP transport retry. Concurrent
401 responses share a replacement when their rejected access token is no longer
current. Only bearer-authenticated connector requests use this path; the token
endpoint and unauthenticated downloads do not.

Before a refresh request, a durable outcome-unknown fence prevents replay if the
process exits before its response is durable. A returned token is atomically
saved with a verification-required fence before the fence is cleared in a second
verified transaction. The first replacement cannot roll back to the consumed
refresh token. The second transaction can roll back only to the already saved
newest fenced record. File storage and Keychain generation switches obey the
same rule. Native crash and power-loss behavior still needs host evidence; a
provider response lost before local persistence requires reconnect.

Source content travels from the owner's source through their machine to their
Worker and storage in their Cloudflare account. The installer operator does not
receive a central corpus copy. Cloudflare Workers AI handles standard embedding
and answer generation inside that account. An external answer or rerank provider
is used only when the manifest explicitly selects it and its Worker secret is
allowed.

`retrieval.answer_model` selects answer generation. The optional
`retrieval.gate_model` selects both synthesis and evidence checks and defaults
to the answer model when omitted. Each call independently follows its configured
model, so a mixed Cloudflare/Anthropic configuration is allowed only through the
same binding and secret custody checks. If an Anthropic model is configured but
its Worker secret is absent, the answer and evidence-check labels refuse without
calling Workers AI. The think response carries the `anthropic_key_missing` gap,
and search remains available. Reranking and OCR keep their existing routing:
`rag-rerank` may use its historical fallback, while OCR stays confined to the
configured Workers AI binding.

One install has one operator boundary and multiple app principals. Anyone
holding the install's admin key has whole-install authority. Owner passkeys can
reach the owned workspace. Scoped sessions can reach only exact documents named
by active grants, and new documents are owner-only until granted. Folder names,
source names, categories, and ordinary metadata can narrow retrieval but never
create permission. If D1 grant or entity authority is unavailable, retrieval
fails closed rather than reporting an empty corpus.

### Fixed answers for failed checks

A failed encryption, signing or passkey step never shows its own text. Every
refused passkey check gives the same 403 answer, `Passkey verification failed.`
A failed step in bank, inventory or search work is saved as a fixed sentence.
Any other unexpected request failure answers `Internal request failure`. The
Worker log keeps only the event `crypto_boundary_failure` with a fixed boundary
and reason.

Authenticated administrator routes have one exception. When D1 stops for a short time, they
answer one of the four fixed D1 sentences in `worker/src/lib/d1-busy.js`.
Installed command line tools decide from those words whether they may repeat a
request, so the words must stay as they are. Only the zone assignment POST
returns the fixed database sentence inside an inert HTML 500 document. Older
installed clients resume that checkpoint only after an HTML response.

The connector consent page allows only its own script and styles, through a new
random value on every page. Every Worker answer carries
`X-Content-Type-Options: nosniff`. Owner uploads and the cloud Drive reader
refuse a PDF that needs a password or whose lock cannot be checked. A PDF that
opens without a password stays readable, also when it is locked against changes.

## Support journal

Recognized CLI failures attempt to write one immutable event under
`~/.brain/support/events/`. An event contains only product version, platform,
architecture, Node major, command, connector class, typed error code, timestamp,
random event ID, and an optional hash derived from validated product source
location.

The journal module has no network path and does not accept raw diagnostic text.
Preview and export use the same bounded canonical bytes. Retention is best
effort and cannot replace the original command result. `support-recovery.mjs`
maps every stable code to a human title, protection statement, retry state, next
steps, and technician boundary. `brain support --explain` renders it without
reading the journal; its JSON form lets a local assistant follow the same
reviewed contract. The opt-in help send path projects validated metadata to
fixed phrases in a separate reviewed payload. The public write-only intake is
the commissioned credential exception and receives no owner credential or
journal export. A ten-minute snapshot binds the assistant's consent to the
exact serialized payload. A private exclusive marker reserves the sole POST
before transport.

When adding a failure mode, update the classifier, allowed journal schema,
recovery catalog, privacy and CLI tests, hiccup rehearsal when applicable, and
troubleshooting runbook together. Prefer a stable, typed issue identity over
matching mutable human wording.

## Verification layers

| Layer | Question answered |
|---|---|
| `brain doctor` | Can this machine run the installer and its required tools? |
| `brain verify` | Can this scoped credential reach the exact intended account and services? |
| `brain health` | Is the expected Worker version live, authenticated, and operational, including vector backlog? |
| `brain test` | Do reachability, data, retrieval, safety, and operations pass in dependency order? |
| `brain diagnose` | Is the corpus missing text, duplicated, orphaned, truncated, skewed, or out of sync with Vectorize? |
| `brain eval` | Does this install retrieve the required documents, refuse unsupported questions honestly, and avoid regression? |
| `npm test` and CI | Does shared product behavior pass offline on supported operating systems and Node versions? |
| Live field gates | Does the real connector, scale, scheduler, or account lifecycle work outside mocks? |

The authenticated documents surface has separate informational and exact
lanes. The hot GET reads only source-sized receipt and inventory tables and
returns exact presence plus freshness. Corpus-sized totals are explicitly
unknown there, never zero and never a stale cache value. Monthly reporting uses
the owner-admin POST report lane. That lane keyset-pages document metadata and
chunk rows independently, applies a fixed chunk-row budget to every statement,
and publishes exact totals only when its opening and closing mutation markers
match. This removes corpus-sized metadata and chunk joins from the document
inventory used by health, status, MCP health, meaning answers, and update
readiness while retaining an on-demand exact count.
Pending-vector counts are labeled approximate whenever the outbox is non-empty
at either report fence, because confirmation deletes do not advance the enqueue
generation. Destructive source removal binds confirmation to the dry-run count,
source document-row high-water mark, and durable corpus mutation generation.
The same generation fences target enumeration, so a same-row reingest
invalidates the preview before deletion. It deletes only that previewed prefix,
refuses a changed preview, and reports the actual D1 delete receipts when an
overlapping operation removed some enumerated rows first.

The D1 diagnostic's chunk-integrity lane is a bounded snapshot, not a collection
of independent whole-table aggregates. It fixes one integer chunk-id high-water
mark, visits that range once with keyset pages, and fuses the exact total, blank,
oversized, orphan, document-source mismatch, and zone-projection counts in each
page. Opening and closing schema, outbox-generation, corpus-stat, source-event,
source-count, and vector-projection markers cheaply detect supported concurrent
corpus changes. The bounded zone command records its source-authoritative
assignment and projection-repair page in the same transaction, so a same-zone
repair cannot evade the marker. Any changed marker, failed page, coverage gap,
or exhausted statement/page budget makes the additive report `complete: false`,
removes page-derived counts, and names the skipped checks. Store parity runs
only at a verified empty-queue cut, because provider acceptance can become
visible asynchronously, and then requires exact count equality with no
percentage tolerance. The renderer cannot issue a clean verdict from partial
evidence. Expensive duplicate-text and per-document outlier groupings are
explicitly unobservable at large scale until maintained hashes or aggregates
make them indexable.

The eval golden set is per install. It should include answerable single-document
questions, multi-document questions, hard paraphrases, near-miss entities, and
questions the corpus genuinely cannot answer. Retrieval is scored with recall at
fixed depth and MRR, raw and deduplicated by document. Repeated runs measure
variance before a small score change is treated as real.

An optional private corpus contract supplies the independent expected-source
boundary that search cannot infer from itself. Before credential use, the
evaluator validates a stable owner-only file, its complete connector snapshots,
and its binding to the manifest client slug. During the normal read-only corpus
bracket it compares each expected logical family with the authenticated D1
family inventory. The evaluator sends cursors only in JSON POST bodies, refuses
redirected responses, and derives the source set from live documents instead of
denormalized statistics.
Results retain only aggregate counts, declared slice labels,
hashes, and typed stage codes. Private paths, source identities, document names,
versions, and content never enter shareable artifacts. This proves logical
presence and expected policy absence. Content-version and extraction equality
remain not observable until a richer read-only snapshot exists.

## Where to make common changes

| Change | Update together |
|---|---|
| Add or change a CLI command | Command implementation and help, argument tests, exit behavior, support command catalog, README and changelog |
| Add a Worker route | `worker/src/index.js`, auth boundary, route tests, client wrapper if applicable, operational docs |
| Change retrieval or ranking | Worker retrieval/store code, deterministic unit tests, install-specific eval comparison, scale evidence |
| Change D1 data | New numbered migration, store code, SQLite migration tests, rollback and reindex consequences |
| Add a format | `ingest/extract.mjs` or `formats.mjs`, quality behavior, fixture tests, supported-format docs |
| Add a connector | Connector module, OAuth scopes and storage, cursor and deletion rules, ingest dispatcher, source receipts, manifest and source matrix |
| Change manifest fields | Schema, template, setup defaults, every reader, examples, package and contract tests |
| Change credentials | Persistence modules, minimal child environments, rotation/readback tests, handoff and failure runbooks |
| Change scheduling | `operations/drive-scheduler.mjs` and its connector specs (`imessage-scheduler.mjs`, `folder-scheduler.mjs`), launchd tests, freshness expectations, private log and lock behavior |
| Add an issue category | Support schema, typed classification, privacy tests, error-path test, troubleshooting remedy |
| Cut a release | Package and lock versions, template version, current-version test, changelog, pack inspection, six CI jobs, release tag |

## Clean money quality

`money-platform.js` owns normalized platform identity and the clean platform
transaction grammar. SQL consumes that identity from frozen membership rather
than maintaining a second public attribution rule. Provider detailed categories
take precedence over primary categories when available; adapters persist that
choice in the ledger category. Inferred returns and reserves remain estimated.
Reserve releases consume only earlier excluded same-entity, currency and
platform holds; unmatched bank releases stay counted and flagged.

`clean-money-transfers.js` refines clean snapshot pairs before membership and
freezing. It preserves independent outside-party and expense vetoes, recognizes
reciprocal account locators, and separates proved merchant sweeps from likely
sales-covered payouts. An unmatched endpoint cannot certify an own transfer.
Partial reads cannot acquire new pair proof. Every likely exclusion keeps its
directional dollars and missing counterpart evidence in the confidence result.

Request-local duplicate decisions preserve source provenance. Same-mask records
within three days and distinct-source imports in one account are review signals;
only dense mirrors with unique daily postings may exclude likely copies. Owner
links retain exact identity authority. Suspected history holes and undelivered
Plaid history lower confidence without inventing missing transactions. One shared
pending projection supplies period margins, settled-twin exclusions and separate
stale holds; a provider that does not collect pending cannot prove zero pending.
Signed income and per-side bank cash flow consume explicit contribution columns,
including reversal payer attribution and proved cross-side transfers.

`find-payment.js` answers "did this bill get paid" over the frozen rows and
decisions the tax list also uses; `find-payment-name.js` compares names. It adds
no table, SQL surface or tool to approve: `find_payment` is a preset of
`brain_money_query`. It reads one bounded window around the bill, retries a
shorter one when the book is too big and says so. Proved own transfers and
returned payments never count, a likeness never certifies a payee, and a failed
read returns `rows: null` with "I could not read your bank rows just now".

`money-query-median.js` converts scalar money-column medians to ranked-window SQL
before validation, independent of SQLite's optional percentile extension. The
rewritten statement goes through the existing read-target and work/input guards;
unsupported median shapes retain a partial response with a stated calculation
limit and Low (0%) confidence. NULL populations do not become zero amounts.
Selection quality shares `moneyAccountStart` with the main confidence rubric.
Only a private account-history/sync projection whose financial snapshot matches
the amount snapshot may narrow the expected lifetime or establish sync freshness.

Clean readings additionally distinguish coded loan proceeds, liability rewards,
processor sweeps, purchase returns and customer-refund principal. Separate
payment fees stay expenses. Every liability credit stays out of income even
when its memo says bonus, interest or cashback. Unproved merchant-payment or
loan-proceeds wording stays counted with an `estimate_reason`.
The query response computes deterministic confidence from that same frozen
membership and coverage evidence, including excluded pending amounts. The
score describes the whole available snapshot and carries explicit reasons and
missing evidence whenever it is below 100%; it is not a completeness claim for
an arbitrary SQL selection or unrecorded accounts.

The guide's Profit recipe composes signed net income and net spending:
sales adjustments reduce or restore sales, spending refunds and their reversals
use their posting dates, and `interest_expense_minor` is the additive interest
contribution. `interest_stated_minor` retains the source amount for inspection;
it must not be summed as another expense. `clean-interest.js` reconciles one
unique bank payment with an exact same-currency lender principal/interest group
on one receipt date within three days. Recorded lender identity nominates the
group; it does not prove repayment. A counted bank debit stays in full as
provisional spending, with the possible overlapping interest dollars named and
a lender-statement gap below High. A separate interest payment remains counted.
Competing bank payments never consume a lender group twice and keep their
figures with a quantified overlap warning pending reconciliation.

Recognition of a return is not proof that its economic components were undone.
After all contribution reconciliation, every matched original/return pair is
checked across signed contribution fields. An unnegated component retains the
figure at a maximum 89% confidence, naming the exact disputed dollars and the
missing statement reconciliation. The consumed original remains private scoring
evidence; it is not a public SQL column. Cross-period selection cannot bypass
this check, and a fully negated repayment retains its existing confidence.

Signed estimated contributions stay in the likely columns. Refundable deposit
memo/category evidence nominates principal, never proves an operating expense
or merchant refund. The available cash figure remains, below High, with exact
disputed dollars and missing deposit terms, ledger and original posting. A net
cash total that includes a deposit recovery remains distinct from operating
profit. Third-party funds or payable signals retain the cash debit as an
estimated expense until the beneficiary ledger reconciles it; a payee name alone
supplies no transaction-type evidence. No deposit exclusion or statement split
is invented from wording.

Beneficiary proceeds in memo/category evidence receive the same unresolved
expense treatment as entrusted funds. An invoice subject containing return
words, or a memo negating a refund, retains its provisional figure below High
with exact affected dollars and the missing invoice/payment or issuer credit
records. Wording alone does not prove a replacement transaction type.
`clean-money-evidence.js` applies the type-evidence requirement after all signed
contribution reconciliation. A sale, refund, recovery or reversal supported only
by description wording keeps its figure with estimated membership. Compatible
confirmed transaction categories, a uniquely matched original, or a proved
processor/account role supply independent evidence; a checking account alone
does not prove seller-side recovery. The private wording-evidence flag requires
a below-High ceiling and exact affected dollars plus missing source records in
query confidence, even when an older estimate reason already exists. This also
lowers older memo-only refund controls that previously assumed certainty.
Buyer dispute recoveries on liability accounts offset spending rather than
sales. Separate lender interest receipts contribute to paid and credited totals;
the existing lender-group reconciliation removes their paid contribution when
a recorded bank payment already supplies the total. Interest expense remains a
separate, reconciled contribution.

Closed, confirmed, uncategorized card cash-advance postings represent borrowed
principal rather than purchase spending. This rule requires the complete
transaction type and no independent outside payee; bank debits, open merchant
descriptors and categorized or unconfirmed rows retain their earlier treatment.
The principal stays visible with estimated membership, its exact dollars and
the missing cash ledger/receipts. Separately posted fees remain spending.
Combined transfer/payment fees retain their provisional figure at at most 65%
until the confirmation and both statements reconcile the principal/fee split.

Offset-bearing SQL and recoverable window bounds are converted into posting
days in the request's validated owner time zone before repair. Equivalent UTC
and owner-offset month endpoints therefore share the same selected days,
including positive offsets and daylight-saving transitions. A timestamp repair
still carries an adjustment caveat and cannot earn High from the repair alone.

## Bank operational freshness (schema 63, offline candidate)

`bank_feed_health` holds credential-free connection health beside the provider
state. The Plaid success receipt commits inside the existing sync lease and
promotion transaction. SimpleFIN success requires the exact current published
revision, complete account listings and active custody at the health write.
Provider attempts and sanitized error meanings are recorded independently of
transaction counts. A zero-transaction complete window is a successful check;
a partial response or an old staged snapshot is not. Legacy SimpleFIN pull
timestamps do not seed successful current health because they also advanced
on partial reads. Legacy Plaid health is seeded only from settled complete
history receipts. Recovery exports and restores the table with the ledger it
describes. `sources` restores before `bank_feed_items`, so the bank_activity
freshness triggers do not fire during a restore; schema-62 and older recovery
inventories are unchanged.

Schema 63 makes unobserved SimpleFIN connections due immediately instead of
waiting for their legacy next-pull time. Without a health row, owner status says
it is waiting for the first complete sync, regardless of the connection's age.
Daily selection also admits a missing attempt timestamp, while recorded errors
retain their retry timing. Migration replay preserves timing once health has
been observed. Money confidence still names missing current-sync evidence until
a complete provider pull proves it; waiting status does not certify freshness.

SimpleFIN daily and timer wakes reserve at most one additional current request
before a slice that owes history. It does not consume the three historical
request slots, and all requests share the durable 24-request daily ceiling.
Ordinary recovery slices preserve historical interval selection and their
injected request bound. With no history debt, a current read needs no extra slot.
The daily timer safety net bypasses a future due time only when no successful
check exists or the last success is at least 24 hours old. Its existing
15-minute attempt cooldown still applies to missing-success retries. Healthy
minute-by-minute timer wakes therefore cannot spend the daily request allowance.
A recorded error waits for its own retry time. When SimpleFIN refused the read
(any answer but 401, 402, 403 and 429), was down or could not be reached, that
is 1, 3 and 6 hours after the first failure, then the next day at the usual
hour. Every other error waits for the next day. When retrying a failed
connection, current activity, history and the optional gap check share three
requests. The next run resumes any history that did not fit.
An explicit laptop daily wake keeps the existing 15-minute attempt cooldown,
so it can prove its local daily slot even after a recent healthy timer pull.
Only the shared timer sets the additional scheduled-cadence restriction.

Shipped successful Plaid syncs already rebook pending reconciliation at the
configured interval, even without another webhook. The 24-hour selector fallback
is defence in depth for an anomalous settled receipt, not an incident diagnosis.
It does not bypass leases, revocation, pauses or retry due times. Daily refresh
uses the same provider path and drains bounded slices, continuing other
connections when one fails. A partial drain remains visible in the daily
receipt. Login states stop automatic provider retries until owner recovery.

Maintenance reconciles overdue, provider-error, partial-read and login exceptions
even when no provider work is due. Success older than 48 hours, or pending work
more than 12 hours past its due time, is overdue. The laptop daily refresh reads
connection receipts and `/health` with its own clock before waking the bounded
sync route. It detects a stall without any cron invocation and retains that
warning if the wake fails. Upgrade pauses remain authoritative and are reported
without a write. A final status read is required to claim daily success.
Missing provider settings preserve the read-only inventory. An authenticated
daily wake reconciles operational exceptions before provider configuration can
reject the sync, without choosing a provider from stored names or identifiers.
Active connections govern the bank source's daily expectation and
oldest successful sync. Database triggers prevent derived bank document writes
from advancing that clock. Source inventory exposes that measured bank sync as
its successful-run receipt; daily rendering maps the corpus key to the actual
source. Owner status exposes a safe health object and a plain connection line.
Money SQL receives a read-only freshness projection from trusted code, without
adding private connection tables to its SQL allowlist. Its computed confidence
ceiling cannot suppress an available figure, including when the health read
fails. Coverage of saved ledger accounts retains disconnected connections' sync
receipts without restarting their feeds. The successful observation instant is
converted to the owner's calendar; provider window dates do not prove the
unobserved remainder of a day. Login classification is shared by health and
provider retry selection. Provider cooldowns survive deadline wrapping and set
a durable retry floor, with increasing backoff for repeated throttles. Schema
64 stores that floor in `plaid_reconciliation.provider_retry_not_before`, apart
from notification due time. The maintenance selector and the final sync boundary
under the Item lease both enforce it. Webhook and owner-choice debt remains
pending; status and health expose the later of due time and the provider floor.

SimpleFIN Repair revalidates the existing encrypted Access URL through an
owner-session-only route after the owner corrects sign-in in SimpleFIN Bridge.
One bounded, budgeted accounts read must contain every saved account identity
and no provider warnings. It neither claims another item nor replaces account
assignments, history or cursors. A reservation fence prevents a later read or
disconnect from being undone. Exact readback proves reactivation. The connection
is then due for bounded catch-up; access verification cannot advance the saved
successful-sync boundary or resolve the operational exception.

`brain bank status <manifest> [--json]` reads only the saved HTTPS Brain address,
durable manifest credential, `/health` and the existing bank status route. The
output is an explicit projection of bank labels, status, successful sync, due
time, overdue and sign-in flags, and owner-choice counts. It excludes connection
identifiers, raw provider errors and credentials. It never opens a control-plane
session. Access > Banks renders the same plain health line and sign-in guidance.

The integrated clean SQL path uses `moneyMovementReading(..., {clean:true})`, retaining the ordinary reader's contract for existing callers. Posted rows outside lifecycle or declared coverage dates remain counted and flagged through `rows_outside_account_dates`. Unproved repayment wording and lender names do not establish an owned destination; these debits remain spending with typed uncertainty. Credits on cards, loans and lines of credit never enter income.

Clean reads support `from`/`to` as well as `from`/`through`, preserve plausible posting-date SQL literals while ignoring lifecycle sentinels, and pair with a six-day margin while retaining full-history feed precedence. The initial scan budget can expand to a bounded complete snapshot; exhausted row or bind budgets return a frozen partial figure with exact omitted directional amounts, counts and dates at 0% confidence. The SQL plan guard, pairing work cap, native value limits and read guards remain in force. Snapshot transport uses independent UTF-8 JSON arrays of at most 900,000 bytes and at most 90 binds by default (95 only through the injected compatibility budget).

`clean-money-contributions.js` exposes signed payment, refund, sales and stated-interest contributions without changing stored rows. A proved payment pair counts its paying leg once, and a reversal matches at most one original. Memo splits must reconcile exactly and remain estimated pending a lender statement. `confidence.selection_score` grades literal account/date coverage; the final evidence `percent` and its score/display aliases also require connections, sync evidence and the founder's uncertainty limits. Selection coverage alone never overrides the final confidence ceiling.

The clean classifier keeps ordinary deposits counted under the contrary-evidence
income policy. Borrowing, owner money, processor advances, rewards redemption
and credits from vendors with payment evidence lower confidence with their exact dollars. Vendor
flows stay tenant- and currency-specific. Bank-feed category evidence uses its
existing detailed/primary projection; memo grammar only supplies fallback
estimates. Broader debt wording nominates likely payments without excluding
spending. Return grammar respects direction and posting-account kind, leaves
fees alone, and requires a prior equal deposit for ambiguous returned items.
Matching uses the same six-day margin as the frozen read, consumes each original
once and never lowers income for a matched own transfer. Newly inferred return
readings remain estimated. Signed income totals retain deposit reversals, and
expanded memo splits still require two labeled parts to reconcile exactly.

`clean-repayments.js` derives one repayment event from frozen membership and
owned endpoints. Paying rows carry destination slug/last four, credit rows
carry a separate `credited_minor`, and liability funding is `debt_moved_minor`
with zero repayment. Same-destination equal payments reconcile once in posting
order, separately by tenant and currency; amount/date-only matches carry a
`likely_` basis and quantified uncertainty below High. This does not establish
transfer proof or exclude an ordinary expense. A card-only `paid_minor` read
that leaves its paying account outside scope retains its numeric result and
names the omitted credit dollars, both accounts and the correct credit measure.
A generic bank payment debit outside the three-day pair window whose equal
card or loan credit posts within ten days stays counted and is flagged
`possible_card_payment_lagged_credit_counted` (or the loan form) with its exact
dollars; it never lowers spending.

Named-repayment recipes filter the destination while preserving paying rows;
an all-card sum retains its all-card meaning. Liability-only recipes sum credits
on their credit dates. The selection-quality ceiling checks the frozen account
review state before accepting an opening date from the private projection, so
a proposed opening cannot hide missing account-days.

Money query results now carry `evidence.as_of`, the declared period and exact account evidence. `period_from`/`period_to` and `account_slugs` filter public `txn` and `coverage` only after all-history classification and pairing. The fresh result clock overrides an earlier guide read. Coverage verification rejects export-note observations and invalid calendar bounds. Per-account evidence reports observed/stated dates, unverified intervals, pending and unreadable amounts, actual exclusions, and counted lifecycle conflicts separately; a counted conflict is never described as an exclusion.

The guide's account-period rubric is exposed as `confidence.evidence_percent`; `selection_score` grades clean selection coverage. The final owner-facing percent, word, score and display are the minimum of required evidence and retain the candidate's connection, sync, uncertainty, truncation and failure ceilings. Neither component score can raise the final percent. Optional raw-ledger and balance evidence runs after the amount read; unavailable assessment retains that figure at lowered confidence. Non-answer document results use an answer-confidence ceiling of 30, never confidence in a refusal. Technician and break-glass profiles cannot execute money tools; available document evidence still carries confidence and a path to the owner-approved money connection.

The fixed overview retains its original 10,000-row summary budget; an incomplete clean read leaves calendar and independent inventory available while marking monthly totals unknown. Raw references, including mixed raw/clean SQL, count dead history in their input budget and repeat the measured bound inside execution. The guide-specific evidence ceiling does not replace the overview's trusted connection/coverage assessment.

A memo-only principal/interest split never changes an ordinary debit into an excluded repayment. Its full expense remains counted and flagged. Memo-stated interest is a likely component already inside that amount; reconciliation queries do not add it again. A proved repayment may contribute stated interest separately because its full debit is already excluded from spending.


Explicit request windows expand to retain plausible posting-date SQL literals
(1900 through 2999), excluding lifecycle sentinels. JavaScript computes clamped
calendar margins so SQLite date overflow cannot empty a valid read. Confidence
uses the closed SQL period or the expanded window for opaque queries and keeps
the combined connection, sync and uncertainty ceilings.

The frozen `clean-money-period.js` projection supplies selected coverage counts,
unreadable/unconfirmed evidence and pending margins to both SQL and confidence.
Exact provider links resolve settled holds across the input boundary; unproved
cross-provider matches remain pending and disclosed. Fee wording inside a
payment/transfer never turns the whole movement into certain spending. Closed
standalone fee types do. Processor identity is frozen from the shared movement
reader rather than reinterpreted by a second SQL grammar. Gross-sales and reserve
questions explicitly request the corresponding evidence assessment; a bank
receipt alone cannot prove either figure. Every result includes a local calendar
context with its IANA zone or identified UTC fallback.

## Document answer boundary (offline candidate)

`finalizeDocumentAnswer` in `worker/src/lib/document-answer.js` is the final
owner document answer boundary. Draft facts require positive binding to readable
source clauses; a substring inside a negated, rejected or conditional statement
does not establish its positive claim. Unresolved context stays in an attributed
quote below High confidence. Non-numerical prose may also bind each checked
sentence and citation to a complete exact source sentence in a whole native
reading, reusing the synthesis verifier's span contract. Unrecognized titles,
qualified or disputed evidence and every failed answer/evidence check retain source
extracts. This presentation path keeps the previous reading's internal ceiling;
it cannot certify figures or replace their exact-clause and provenance checks.
Unbound paraphrases become attributed source extracts. Authorization and credential screening happen
before it. An approved draft survives; a doubted draft becomes dated,
attributed source statements; a missing or failed draft becomes quoted record
text. Only a completed search returning zero records can use the bounded
not-found wording. Failed checks remain visible and lower confidence instead
of deleting the underlying evidence. The MCP answer routes return checked prose
with its citations and carry evidence limits separately. When the finalizer
can offer only a source reading, MCP sets `answer` to `null` and provides
bounded excerpts for the assistant to use within the existing evidence limits.
These fallbacks carry a closed `answer_fallback_reason` on both MCP routes.
Installed guidance continues with returned evidence or search when the model
step is unavailable, preserving citations, missing evidence and all five parts.
Ranked MCP search returns snippets after the bounded stored record check, even
when a hit comes from the middle of a record. The `documents_set_aside` count records
candidate exclusions and known incomplete candidate reads. Owner-facing
coverage wording uses one short sentence when the limit affects the answer.
A document statement never establishes a bank payment
or the owner's identity. Actual paid, spent and owed calculations retain the
money-tool route for assistant callers. Human callers of the Worker think
route retain the shipped ledger reader; they receive figures instead of
assistant instructions. QuickBooks questions retain their books reader.
The human reader uses the shipped `ledger-analysis.js` counting rules. Money
tools and bank activity documents use the separate `money-analysis.js` rules,
so changes to the clean SQL classification cannot change human spending totals.
Known partial balance observations remain readable when another account has
no observation. Whole shorthand requests for rent, payroll by quarter, a
company payee this year, card debt and this week's deposits reuse the existing
exact selectors and calendar guards; spending and balance assumptions are
disclosed. Document tasks containing the same nouns retain document retrieval.
Company shorthand consumes only an entire recorded payee label, optionally
followed by this year, this month or last month. Its allowlist comes from readable
outflows through the bounded authorized snapshot reader. If the requested period
does not identify the exact payee, nomination consults up to 3,660 days through
the owner day, retaining the same 5,000-row and atomic account-mapping guards.
Only identity comes from that history; the ordinary requested-period reader
determines activity and coverage. A known payee with no matching activity keeps
the scoped no-charges observation, not a numeric zero. An in-period match avoids
the historical lookup, so dense older activity cannot consume its read budget.
A suffix or substring alone never admits a request. Failed lookups retain
document retrieval with a visible read gap. Named-category spending and the
bounded `What did I spend at <payee> <period>?` frame with incomplete
date coverage retain their authorized observed subtotal as a lower bound, with
the complete total unset, account-specific missing dates and required statements.
The owner confidence explanation carries those same gaps below High.
Remote profiles without `money:read` use documents and name an owner-approved
librarian or structured-contributor connection for bank rows.

Inferred time phrases label records instead of filtering them out. Explicit
caller filters and access scopes retain their authority. The answer route reads
whole authorized chunks, rechecking exact document access, source zones and
custom API current pointers. A bounded or failed remainder read is explicitly
partial and retains matching chunks already found by retrieval. Authenticated
think failures use the same finalizer with an incomplete-search score, retaining
only evidence that already passed access and sensitive-record checks. A failed
correction-store read never retries around that authority. Neither storage composition nor the model prompt cuts figures at a
400- or 900-character boundary. Local `brain_fetch` uses the owner-key-only
private document-read route and the paged document reader; credential-bearing
legacy text remains screened.

High-figure grounding is closed-world full consumption, not a list of
retraction words. A drafted figure is stated as-is (High is possible) only
when every cited record is consumed by the draft: each of its lines and
sentences is an exact, case-sensitive draft clause (250 mW is not 250 MW, mL
is not ML) or a heading made of the record's own title words, the title's own
words are figures, claim words, question subjects corroborated by record-body
words, or neutral record-kind words (so "WITHDRAWN", "Superseded" or "Draft" in a title is
unchecked), and citations sit only at sentence ends. Any other sentence, in
any language and in any position, including a scale header such as "values in
thousands", is unchecked context: the answer becomes what the record says,
with records of up to 1,200 characters quoted whole (a leading OCR transport
warning dropped) and longer records quoted by selection and named as partly
quoted. Each unchecked sentence or title is named in the reasons and the score
stays at 89 or below. An uncited readable record is shown beside the answer
and caps it unless it is provably older than every cited record (unknown or
unreliable dates are not) and names neither the claim's field (at least two
of its field words, or its one field word, and at least half of them, lightly
stemmed so pumps, pump's and per-pump all name "pump") nor a cited record's
title. A title qualification repeated only in the question is still unchecked;
the answer attributes the figure to that titled record below High and names
the missing applicable terms and authority. Non-neutral body headings omitted
from an admitted draft also cap it at 89.

Every `/api/rag/think` response for a question leaves through one post-
condition in `handleThink`. A response that already carries a non-empty answer,
a confidence object and the answer contract passes unchanged. Any other
response, including returned scope-read failures, scope and parameter
validation refusals and thrown exceptions, is finalized with no document text.
Validation refusals keep their HTTP status and code; operational failures are
an incomplete reading capped at 10. The search is never widened to work around
a failed scope or access check. Workflow actions and bodies without a question
keep their own route contract.

The sensitive-record screen reads every line and sentence of a record with one
heading grammar. A form identifier (any numbered form, W-2, K-1) is a heading
when only form preamble (agency names, OMB numbers, copy labels, years, box and
page marks: a closed list) precedes it in its line or sentence and lowercase
prose does not follow it, so dashes, OMB lines and printed layouts cannot hide
a filing. A sensitive record type (passport, credit report, tax return,
licence, identity card) is a heading only when it ends its line or sentence
with no prose before it. Titles and other labels that name a sensitive kind,
and identity numbers anywhere, remain screened. A form or record type named
inside prose ("bring your passport", "the advisor may request Form 1040",
"Re: Form 1099-NEC Request") remains readable, and explicitly requested forms,
including suffixed and other numbered forms, remain readable. Assistant callers
asking about payment state (whether money was paid, settled, cleared, went
through or is still owed or outstanding, by the owner or another payer) take
the bank-tool handoff whatever record noun they use; only a question whose main
clause asks what a record states, terms in a conditional clause, and plans or
obligations ("do I need to pay") stay with documents. Every scalar question the
route accepts as `q`, including a boolean, reaches the response post-condition.

Numerical document answers also pass `document-answer-provenance.js` at the
final answer boundary. High requires affirmative source proof of the governing
current document and amendment check, the exact subject and measure, the rate
basis, the scale and currency, and coverage of the whole requested period.
Title words, copy dates, agreeing records and model approval fill none of these
checks. Full titles and storage labels reach this boundary. Unknown checks
retain the exact source figure as a quote at 89 or below and name the missing
proof in the owner answer and confidence explanation.

Labelled-field and relative-date provenance checks separate stored title
wrappers and bracketed, colon or Markdown prefixes before splitting source
clauses. Unknown heading text remains unchecked context; brackets and colons
inside fact values retain their meaning.

Exclusive-fact consistency has a separate closed-world projection. `sole`,
`single` and `exclusive` are adjectives: whenever an explicit `is`/`are` and a
nonempty value follow, the assertion binds the following subject to that value,
whatever text precedes the word (a determiner, a possessive such as `The
Company's sole member`, an adjective such as `designated sole custodian`, a
title wrapper or a Markdown marker). `only` is ambiguous (`The deposit's only
custodian is A` versus `Only A is the custodian`), so both readings are
recorded, subject-to-value and value-to-subject, and a conflict in either
lowers certainty. `Only A may hold the deposit`, `is solely/exclusively A` and
`is held solely/exclusively by A` have separate productions. Comparison keys
ignore party-name case and singular/plural subjects; numeric values retain
unit case and numeric brackets. Text before the operator never changes the
subject, including an unknown heading flattened into the sentence. Title
words and prose outside these fact productions are not applicable to this
check. They retain the existing grounding and context checks. This projection
removes no context from labelled-field proof or source quotations.

The check compares all authorized retrieved records, including uncited older
records, for exclusive subjects present in the cited reading. Conflicting
values retain the source statements as attributed quotations below High, with
the missing operative reconciliation named. Only records participating in
those conflicts become additional consistency evidence; unrelated uncited
records and structured provider entities retain their existing selection
rules. Adding contrary records cannot raise the original reading's computed
score. A failed exclusive check retains all five numeric provenance checks
when applicable. Verify the exact-heading A/A High control, A/B counterexample,
prefix variants and complete Worker/MCP parity in
`worker/test/doc-high-provenance-1114.test.mjs`, the R3 review examples in
`worker/test/document-exclusive-consistency-1115-r3.test.mjs`, and the account
label control in `worker/test/quickbooks-answers.test.mjs`.

The initial positive proof grammar is deliberately narrow: complete source
sentences labelled `Status`, `Amendments checked through`, `Subject`, `Measure`,
`Rate basis`, `Scale`, `Currency` and `Covered dates`, plus one matching monetary
clause. Every source fact must be quoted in the draft, the subject and measure
must equal the independently parsed request scope with the same subject and
unit letter case, and the amendment check must cover the answer date. Request
grammar ignores capitalization of interrogatives and connecting words and
composes leading and trailing subject/date clauses through the same parser.
Grammatical determiners (`the`, `a`, or none) are separate from the exact
subject identifier. Subject, requested period and rate basis must be explicit;
the answer date cannot fill an omitted period. Duplicate scope clauses remain
unresolved. Request wording never supplies source truth.

`document-answer-context.js` checks title and storage context separately. A
title must be consumed by the existing neutral primary-record-kind grammar,
optionally with a source-matched signed/executed/final prefix or an exact SI
unit symbol, and bind to the source subject. Repeating an arbitrary title in
the subject or question does not resolve status. Unconsumed modifiers or
versions remain unproved even beside a signed/current label.

Neutral record/document containers and HTTPS locator paths keep their separate
checked-context receipt. Known opaque file/document-editor locator shapes
carry record IDs, not status evidence. A URI or folder alone never proves or
disproves governing status. Unknown labels, extra URI context and conflicting
folders remain unresolved; all other five source checks still apply.
Unrecognized source clauses, storage context, request grammar or percentage
denominators remain unproved. These are internal proof rules, not
instructions for an owner to rewrite records. Normal prose still answers with
its actual figure and a named evidence gap. The regression suite is
`worker/test/doc-high-provenance-1114.test.mjs`.

The Worker computes one deterministic document confidence object. Failed
checks, source coverage gaps, partial readings and newer uncited records each
carry a reason and missing evidence. Failed checks and partial readings cap at
89, source extracts at 69, empty completed searches at 30, and incomplete
searches at 10. Agreement requires the cited records to support the same claim.
Standalone model confidence labels are removed and may only lower the score.
The CLI, app and MCP answer renderers keep that score internal and hide
confidence labels and percentages from owners. Thin or missing evidence gets
one plain sentence without a number or scale word; strong evidence gets no
extra line. Scoring fields, reasons and missing evidence remain in JSON. Every finalized answer retains coverage, missing or possibly duplicate
amounts, estimate qualifications and a check step. These offline checks are
not release or live-account evidence.

Calendar dates have two roles. The scheduled local day and exact event start
remain occurrence facts and date-filter inputs. The canonical provider
modification timestamp travels as `record_observation` through retrieval,
candidates, citations and MCP search. Attribution, record-age gaps and revision
ordering use that observation, never the scheduled day. Missing modification
evidence stays undated; retrieval time does not invent a revision timestamp.
An explicit latest-scheduled-event request retains occurrence ordering; that
ordering never supplies its record attribution or freshness date.

An owner note has no date of its own unless its words give one. The owner's
calendar day on which it was saved travels in the same field, with
`date_source: owner_note:saved`, so that a reader can tell two live notes about
one fact apart. It never becomes the document date, and it changes no ranking,
filter or freshness rule.

Search presentation and source text also remain separate. Composed retrieval
keeps pure `source_excerpts` beside its labelled snippet. A complete authorized
read replaces the snippet with source chunks alone. An incomplete read retains
out-of-page source spans in `retrieval_excerpts`; answer and model rendering
label each additional excerpt outside its source quotation. The reading remains
partial and keeps the existing confidence caps. Source-authored text that
resembles a presentation heading is preserved.

Human compatibility ledger replies retain their arithmetic and receive the
five-part contract. The compatibility reader does not return the money tools'
connection, freshness and ambiguity assessment. That absence computes Low
(0%), with the missing assessment named, rather than implying that a successful
read establishes confidence. Acceptance continues to another saved document
probe after a ledger reading, or records an explicit document/model warning
when every saved probe is a ledger question.
If one selected account has no balance snapshot, the reader keeps the other
accounts' dated observations and labels the result partial. Its missing account
is listed with an unknown amount; a cash subtotal includes only observed
depository balances and never treats the missing observation as zero.

### Saved mail in the order it came in (next-update candidate)

`mail-question.js` recognizes a question that the arrival times of saved mail
answer: the newest mail, the mail of a day or another period, how many came in,
mail from one person, whether that person wrote back, and what such a mail says.
It is a closed word list with the usual typing slips, never a model. One other
word, such as a topic, leaves the question with ordinary search.

`mail-listing.js` answers it with one statement, because D1 runs one statement
at a time and a second look would wait for the first. It reads Gmail, IMAP and
Outlook rows by the mailbox's own time. Sent mail, drafts, Trash, spam and mail
that is gone from the mailbox stay out, and the zone, grant, filter, deletion
and visibility rules of a ranked row apply. It counts all mail of the period, up
to 50,000 and then "at least", and returns the twelve newest that can be read.
The source coverage check starts only after those have been read again and
screened. On a large Brain it runs on after its time limit, and every read behind
it would time out.

Mail that is saved but cannot be read and checked yet is never skipped, and an
older one never takes its place without saying so. `mail-answer.js` names it by
the time it came in and by nothing else: sender and subject stay out until the
sensitive-record check has finished, also in a question about one person. Mail
that the finished check keeps private is counted without a time. Every time is on
the owner's clock, and the answer says when each mailbox was last loaded. Its
contract carries `saved_mail`. Acceptance treats such a list like a ledger
reading: it proves nothing about document synthesis or the answer model.

## Closed money-kind certificates and bound interest

Money membership and contribution amounts are computed before type assessment.
Ordinary customer receipts, merchant purchases and separate bank fees count at
face value. High means a careful bookkeeper with the same records would use the
same number. The `face_value` receipt is a counting assumption, not a new source
fact. Unknown rail-only postings and unreviewed account kinds still need review.

`clean-money-risk.js` nominates the short risky list: own-account moves, borrowed
principal, refunds and returns, deposits/bonds and funds held for others, owner
money, collected tax and possible duplicate imports. Wording can flag risk but
cannot establish its safety. A processor role cannot certify a capital advance
or reversed payout. Independent categories, matched originals and uniquely
reconciled endpoints retain their existing proof paths. Earlier risky estimates
and every economic contribution stay intact. Ordinary payout descriptors no
longer require a separate type certificate; gross sales and withheld fees,
returns, taxes, reserves and processor financing require their own records.

`money-query-risk.js` checks returned measures, payer/group identity, cash-account
boundaries, recorded reconciliation conflicts, processor financing and fiscal
periods. The private snapshot retains provider/source identity for duplicate
risk; it adds no public transaction columns. Same-account imports shifted up to
three days and repeated provider identities remain counted, with duplicate
uncertainty. Source identifiers or matching amounts nominate copies, not removal.

For a closed single-currency monetary SUM, the materiality assessment still
discloses quantified risky dollars below both 2% of every returned amount and
$100 in USD. It cannot supply a missing party type certificate or raise the
final answer to High. Counts, scaling, averages, unknown amounts, non-USD or
mixed currencies and zero denominators cannot grant a materiality exception.
Coverage, freshness, unreadable records and unknown withheld components retain
independent ceilings. Confidence evidence uses the selected
accounts and requested period after all-history pairing. The latest declared,
SQL or read-window end governs bank freshness; a legacy `period_end` hint
cannot hide a stopped feed or extend the asked period. It is a fallback only
when no actual requested/SQL window end is available. Opening-deposit wording cannot establish an account
lifetime or erase required history. Only an independently recorded opening date
clips that requirement. Figures survive every confidence qualification.

The optional `net_receipts` measure means posted cash received, with payouts at
net bank settlement and before purchase refunds. `posted_spending` means separately
posted expenses before refunds, excluding repayments and unrecorded withholding.
The tool guide requires a scoped database aggregate for the headline. Its score
belongs to that measure and its required accounts/dates; an unrelated raw
lifecycle diagnostic does not replace it. Relevant diagnostic findings must be
reconciled into the aggregate evidence before High is used. After diagnostic
queries, the guide requires a final scoped headline aggregate and its confidence;
raw lifecycle diagnostics retain their own conservative score.
These explicit question measures scope evidence after classification, retain
uncertain excluded rows, and disclose pending holds without treating them as
received or spent cash. They cannot certify gross sales, total processor fees or
full operating profit. A simple positive income or expense SUM can declare its
posted measure without a special tool argument, including supporting row counts,
posting dates and row IDs. Counts describe contributing bank rows, never sales
inside a settlement. Scaled or mixed expressions and gross-sales, fee, profit or
reserve labels cannot use that inference. Explicit measure context takes priority.
Unspecified settlement measures outside this closed shape retain their ambiguity
ceiling. Inclusive paired literal date comparisons prove the same interval as
BETWEEN; repeated, exclusive or incomplete comparisons do not.
Literal null-safe category filters and complete fixed-month recurrence
predicates can prove their scope; unsupported predicates remain below High.
Category spelling variants remain possible omissions, and raw vendor spelling
variants cannot certify a party ranking. A fixed-month recurrence requires one
charge per party/currency/month; a per-charge minimum is not a monthly total.
Pending rows in the wider matching margin do not lower an answer about a later
posting period. Inside-period pending uncertainty remains qualified.
A top-N spending result requires the SQL LIMIT and descending grouped expense
SUM to agree with `rank_limit` when supplied. The SQL can declare its own N;
neither path certifies a full total.

`money-type-certificate.js` enforces one final boundary for income and expense
types, after contributions are frozen. High requires every contributing party
to resolve to one group, have its full relevant recorded history in the read,
and have no contrary or unproved type evidence. Missing proof defaults below
High, with each affected party's dollars and the missing evidence named. This
also applies to the internal monthly overview. A category, processor role,
explicit measure, rank context, 90-day margin or small dollar share supplies
none of the missing history or identity proof. The supplier-history classifier
has no purchase-age cutoff. Ordinary all-history receipts and purchases with
resolved parties retain High controls. Closed bank fee/earnings forms identify
the recorded account rather than inventing an outside party.

An owner-confirmed category must map to a recognised operating category at this
final boundary, independently of earlier proof and ordinary purchase, service
or payment wording. `money-operating-categories.js` shares the existing ordinary
code-proof lists and enumerates accepted personal-finance categories; an unknown
suffix is not accepted because its primary category is familiar. Whole-label
matching handles camel case, joined names and singular/plural forms. Unknown or
non-operating categories keep the provisional figure below High, naming the
category, affected dollars and missing ownership/principal or asset/expense
allocation. Existing risk caps remain. Rows with no category keep their prior
path. This additional check does not mark rows estimated account-wide: gross
cash and unrelated category or income selections retain their base confidence.
Separately typed `loan_interest` contributions to `interest_expense_minor` skip
this category check; their principal exclusion and other evidence checks remain.

A certified aggregate returns a private replay reference in `certificate`: the
exact allowlisted query arguments, an ID and separate figure, source-population
and confidence-evidence digests. It holds no credential or caller-assigned score.
A direct `txn` row query may pass that object unchanged as `supports`. Both MCP
surfaces forward it. `money-headline-support.js` replays the aggregate through
`queryMoney`, checks the reference and compares unique row identities and every
displayed value with the frozen headline `txn` population. It checks declared
dates, account scope, explicit measures and returned groups, including top-N.
The supporting WHERE must match the certified population predicate exactly.
SQL identifier case/quoting and source qualifiers are equivalent; string literal
case is preserved. The only added predicates allowed are equalities on certified
group keys selecting a group actually returned by the headline. ORDER BY and
LIMIT may select illustrative rows. Empty results and other narrower or broader
selections return `support_selection_uncertified`, with answer confidence no
higher than the minimum of the headline and support's own score.

This is membership-only proof, explicitly labeled
`support.proof_basis=population_membership_only` and `support.matched_rows`.
It does not compare supporting row sums/counts with the aggregate or certify
subtotals derived from examples. The replay verifies the original aggregate and
its source-population/evidence digests. Digests use bounded chunks rather than
another whole-book object and UTF-8 copy. No persistent cache, new table, signing
credential or cross-request mutable state is involved.

The completed amount read ends its deadline before optional support proof.
Replay and subsequent membership reads share their own budget of at most two
seconds and the replay's bounded row/work guards. They cannot write the normal
query cooldown. A proof timeout aborts further proof reads, returns the readable
support rows with `support_replay_timeout`, Low confidence and exact reasons
and missing evidence, and leaves the next normal query available.

The row query retains its own `confidence`. Its separate `answer_confidence`
keeps the headline score only when `support.consistent_with_certificate` is true;
otherwise named inconsistencies lower it. Nonzero or zero outside-scope rows,
changed totals or source populations, unverifiable projections and raw pending,
removed or superseded rows cannot borrow a posted certificate. Malformed, nested
or failed support references retain readable detail rows with a lowered answer
score. Supporting rows do not acquire their own aggregate certificate. Unchecked
supporting rows or totals used in an answer, including when `supports` is omitted,
cap the answer at their own score. The guide preserves only-lower scoring and all
five answer parts, and requires exact reasons and missing evidence below 100%.

`money-query-certificate.js` makes High a closed-world decision, independently
of type inference, explicit measure arguments, source coverage or an internal
scope override. The default is uncertified. The whole token stream must match
one of these productions, and all existing data ceilings still apply:

- A literal-date, AND-only `txn` selection with a one-column minor-unit SUM,
  optionally wrapped in `COALESCE(...,0)`, or a bank-row COUNT. Distinct counts
  admit only payee, payer group, transaction ID or account slug. Every relevant
  party needs resolved identity, fully read history and consistent type evidence.
- The same aggregates grouped by direct party, category, account, entity, side,
  tenant or currency keys, optionally the literal `substr(posted_on,1,7)` month.
  Every displayed dimension must match a grouping key and every key must be
  displayed. GROUP BY follows SQLite source-column precedence; ORDER BY follows
  output-alias precedence. Duplicate output names and false identity aliases
  cannot inherit a certificate. Named contribution aliases must match the source
  measure; the cash-paid form admits gross amounts over literal outflows. Party
  proof uses parsed source fields, so output aliases cannot skip history checks.
  Currency and category populations need proof.
- Top-N spending groups with the same expense SUM as the first descending order
  key, a positive bounded literal LIMIT, and agreement with the existing posted
  measure and requested-rank checks. This certifies the requested top groups.
- Supporting row counts, `SUM(estimated)`, genuine one-argument
  `MIN/MAX(posted_on)`, and `GROUP_CONCAT([DISTINCT] txn_uid/account_slug)` over
  that same population. Dates and IDs cannot become vendor/payer identities.
- The existing fixed monthly-charge query: one-argument `MIN/MAX(amount_minor)`,
  resolved payee/currency groups, the closed full-month HAVING predicate and the
  independent snapshot check for exactly one charge per party/month.
- Exactly `SUM(income_minor)-SUM(expense_minor)` for an operating subtotal, with
  both sums' party, period, currency and cash-boundary evidence.

Scalar MIN/MAX, AVG, arbitrary arithmetic, CASE, windows, joins, subqueries,
unions, unlisted functions, free scalar projections and unconsumed/unparsable
tokens cannot earn High. This includes the internal overview's compound JSON
query and an internal scope without literal SQL dates. Successful results are
retained at most 89%, with the reason `query shape not certified`, the unproved
arithmetic/attribution impact and the missing proof named. A constant vendor
label cannot establish identity. The old generic aggregate-depth recognizer is
removed; no function name can hide its scalar arguments from this boundary.
The party boundary still checks the overview's income/expense contributions.
Failed certificate assessment keeps the successful figure below High, never
erases it. Supported ordinary grouped/monthly totals retain High controls.
The final type boundary also requires an ordinary operating purpose when the
only earlier proof was a party name or face-value assumption. Unknown posting
purposes remain provisional. Categories and small amounts cannot resolve
contrary principal, agency, lease-period or return evidence, including a deposit
promoted to a customer refund. Debt-account accruals need bound cash settlement.
Duplicate matching uses the full read history before applying the answer's
period, account, direction or category selection. Same-party equal postings
within 31 elapsed days remain candidates across account records, month ends,
year ends and leap days; same-mask short drift and same-day coincidences retain
their existing checks. Two entries of one list, the same bank link or the same
imported file, are two payments and never candidates for each other. The same
line twice on one day is the exception: a link can list a payment again under a
second number. A repeated provider posting identity remains a candidate
even outside that elapsed-day margin. Connected candidate groups price possible
extra copies once, bounded to the dollars selected for the answer. A partner
outside the requested period or account still caps the contributing dollars
below High, independently of materiality, and names the possible repeated amount.
Unrelated groups wholly outside the answer scope do not lower its confidence.
A month label alone does not establish independent cash movements. Three or more
consecutive single-charge months on the same recorded account, with identical
party, amount and confirmed category, consistent recorded purpose when present,
and calendar cadence, support ordinary
monthly recurrence, including a calendar day clipped to month end. This evidence
cannot exempt same-day copies, mirrored account records or reused provider IDs.
Closed reversal grammar also checks the full read history within the existing
six-day matching margin. An original and possible reversal straddling the asked
period retain the figure at their actual posting dates, stay below High, and
name the dollars, both dates and missing statement/return proof. All contributions
and readable figures survive these checks. Ordinary supported receipts, purchases
and bank fees retain their existing practical proof paths.
The ordinary-purpose check admits a known processor's closed payout/settlement
descriptor with optional posting identifiers, while unknown added purpose words
remain unresolved. It does not certify gross sales, capital advances or reserves.
Incoming rent still needs beneficial-ownership and earned-period evidence;
ordinary outgoing rent is not presumed entrusted principal. A closed posted
spending selection may retain its tax-type-only exception at the final boundary:
it certifies cash spending, not a government-tax population, and cannot erase
another source risk, missing history or duplicate uncertainty.
Explicit work-payment and own-office-rent purposes retain their ordinary paths.
Closed lender-side payment acknowledgements establish received cash without
inventing a paying debit; debt charges and capitalized interest still require
bound settlement evidence.
Confirmed complete manual statements cover quiet days without a live connection.
Unique reciprocal owned-account locators can independently prove a transfer even
when the selected pair label is bank category; category-only matches stay uncertain.

Refund originals must be counted and certified, with excluded or estimated
same-party/equal originals vetoing certification. The same-account exact-amount
window is 60 days; the same normalized merchant window is 180 days. A consumption
budget prevents one original proving more refunded dollars than it contains.
An owner-confirmed refund code can supply type evidence when no contradictory
original is present; an original outside available history is not silently
invented. Customer-return wording, provisional credits, buyer re-debits and
processor hold releases retain their current figures with type uncertainty.

The bounded snapshot includes current entity names, and the second read compares
them along with transaction/account evidence. These names remain private scoring
inputs and are not added to the public transaction projection. Optional missing
`entities` arrays in hand-built snapshots remain compatible. No schema migration
is required.

A lender interest row is bound only to one exact dated principal-plus-interest
receipt group and one uniquely reconciled debit. The private binding retains the
payment ID/date on each interest row. An unrelated interest word cannot suppress
the unsplit-payment gap. Memo splits remain estimated. Period boundaries name
interest dollars and both posting dates, and possible duplicate interest charges
and receipts remain disclosed. Query, overview, HTTP and MCP confidence outputs
name affected dollars, the missing record and a plain "Confirm these rows" line.

The default example retains its earlier economic row membership. A new kind-only
estimate does not add an excluded payment or transfer to that example merely
because estimated becomes 1. Earlier estimates retain the previous behavior;
all flagged rows remain in txn and account/date confidence still names their
dollars, including excluded rows. The predicate uses the frozen doubt list so
there is no second independent list of money-type reasons.

### Replacement lineage for unreadable bank access (offline schema-66 candidate)

A bank replacement preserves the logical account and its historical facts while
changing the provider binding. Diagnosis is read-only and distinct from repair.
The owner approves the exact unreadable custody snapshot; current deployment,
wrapping-key fingerprint, account ownership and row evidence are rechecked before
claim and publication. Link remains connect mode. Provider-returned institution
and account inventory establish candidate identity after exchange.

The candidate is quarantined. Its own cursor advances only with durable page
evidence, while the visible ledger cursor changes at reviewed activation. Every
incoming occurrence is admitted, aliased to one proved canonical row, corrected
with retained original evidence, or kept for review. Equal date/amount/text alone
never proves duplication. Complete coverage is a union of independently proved
intervals, preserving holes. A pending replacement that could affect the asked
period caps computed money confidence at 69 without withholding the saved figure.

The publication boundary is one D1 transaction across rows, account bindings,
current approvals, balance observations, the successor cursor, retirement and
an append-only audit event. Database triggers also fence already-running older
writers. Old ciphertext, cursor, staging and historical rows remain saved.
Local retirement never claims provider revocation. Previewed rollback changes
the connection pointer while preserving proved financial facts and audit.
Recovery exports include all schema-66 authority and evidence after the ledger;
older schema inventories are unchanged. These are candidate semantics, not
release or live-account evidence.

Unresolved replacement evidence follows canonical aliases and retained provider
identity across account and posting-date corrections, including ID-only withdrawals.
Both saved and incoming dates, currencies, directions and dollars reach confidence;
possible changed-ID overlaps also retain their saved candidates. Unknown lineage
stays conservative. Affected periods and replacement coverage holes cap the score
at 69 while the saved figure remains available. Unrelated proved periods retain
their existing score. Tombstones and pending aliases block automatic new-money
admission even after the coverage cutoff.

Rollback retains this review debt in answers and in the owner page. The owner can
review it, preview and confirm resuming quarantine, then separately confirm a new
handover. Resuming alone changes neither the account pointer nor financial facts.

Schema 67 makes the retained provider events and owner decisions an append-only
occurrence journal. Five derived views expose connection ancestry, correction
edges, transitive current heads, provider identities and typed occurrence events.
Identity is the provider connection plus transaction ID; confirmed duplicate and
correction decisions bridge identities across connections and pending IDs. Account
and posting date are observations, not identity keys. Every old identity follows
the correction edges to its current head, including tombstones. Mutable aliases
remain compatibility projections and cannot hide that head. Existing schema-66
publication history reconstructs through the same views without rewriting rows.

A confirmed redelivery that remains withdrawn appends a `remove` decision, exposed
as a withdrawal event. Its exact head and owner statement evidence are required;
the existing tombstone is unchanged. A newer modified provider record can reinstate
it only through an explicit correction. Unrelated equal-money rows cannot override
known identity. The confidence snapshot includes every saved lineage observation
and incoming effect, keeping all affected account periods at 69 or below until
reconciliation. Supported figures remain available throughout.

Later replacements inherit the proved connection family, including published
facts kept by rolled-back branches. Their atomic batch opens and restores that
family's existing writer fences; an older
operation cannot stage, activate, resume or roll back after a successor claims the
connection. Recovery continues to export the underlying durable journal tables
in ledger-first order. The new views reconstruct after restore, so schema-66 table
inventories and frozen earlier recovery inventories do not change.

Schema 68 separates sync completion from occurrence reconciliation. A retained
provider event without a final immutable decision is an open review item, even
after its sync revision completes. Status and the owner page expose its known
dollars. Confidence reads unresolved events across completed revisions, retaining
the 69 cap and exact missing reconciliation for every affected account-period.
Later distinct activity can publish under retained account authority; an uncertain
occurrence cannot prevent the next provider fetch. Initial account handover still
requires explicit owner mapping approval.

Choices identify both the source revision and event index. A later statement
review appends final decisions for those original events without replaying later
money, balance observations or successful-sync times. The existing exclusive
head-consumption index remains intact. The nullable pending-observation pointer
records a no-money `pending_retired` disposition separately from economic head
consumption. A paired or delayed pending removal preserves its posted successor;
both observations and their evidence remain append-only. An identity also observed
as posted remains an economic identity, so its later removal withdraws money.
Current and pending
identity heads are resolved before account filtering, so a posting can select its
proved pending predecessor across mapped accounts. Unrelated corrections still
cannot consume one saved head together.

Replacement poll completion uses one explicit state machine: `unpolled`,
`polling`, `awaiting_accounts`, `ready`, `complete`, or `paused`. Each validated
provider page appends a versioned receipt in the existing immutable audit table,
atomically with its events, inventory and staged cursor. The receipt dates the
observation and records the account inventory and cursor digests. Every expected
account needs a terminal window observation and approved mapping. Its state is
then `polled` or `open_item`; occurrence review never vetoes completion. Partial
pages leave every account `unpolled`. Initial mapping approval remains required.

A terminal cursor may equal the request cursor, including an empty event window.
Continuing without cursor progress and cycles to a different earlier cursor are
rejected. Completion and cursor advancement are reported separately. A retained
terminal page resumes publication without fetching again, and replaying its
approval changes nothing. Successful poll times come from the retained provider
observation, including in connection health; settling older review items cannot
refresh them. Quiet polls never invent transactions or additional covered dates.
Older in-flight windows retain every event and restart from the successor's
published cursor to establish fresh receipts. Their retained prefix is never
silently certified, discarded or reused as proof of a terminal poll.

### Staged bounded refresh ownership (schema 85, default off)

`worker/src/lib/refresh-runner.js` is called by the existing scheduled handler only
under the existing explicit cloud switch. Its production registry includes the
bounded Gmail native-text adapter and the scoped Drive factory, which dispatches the
existing scoped reader for explicitly enrolled sources. Gmail enrollment is
explicit and requires a reviewed mailbox/history checkpoint. The owner-session
Google enrollment route consumes an installer-reviewed Worker plan, binds it to
the successful consent and installation, and admits both sources in one guarded
transaction. It cannot accept browser-supplied scopes, cursors or SQL. Replays
preserve advanced progress; ordinary manifests remain off. See
[Cloud Google connection](google-cloud-connect.md). `refresh-store.js` uses the existing global
commit boundary for control and item batches. A source-generation guard, temporary
commit capability, actual prepared-payload replay digest, record writes, index debt,
completion marker and covered typed cursor share one transaction. Source leases use
D1 time and expire after 150 seconds; a replacement acquisition always increments
the generation. Old and unfenced document/chunk/source-receipt writers fail database
triggers after enrollment, including while a return is in progress.

The existing daily entry consults private deployed ownership only for explicitly
cloud-enabled Google sources. It visibly defers cloud-owned sources and requires a
matching fenced bridge for managed laptop sources. Unenrolled sources keep their
old loader. `operations/refresh-ownership.mjs` implements the single return command
and its independent deployed read-back. The command preserves source state and
invalidates in-flight cloud writes; native scheduler and real provider refresh proof
remain acceptance obligations. See the staged connection section of the developer
README for the exact ceilings and the adapter/bridge admission requirements.

`refresh-laptop.js` exposes only owner-key-authenticated claim/unit/finish actions.
The laptop bridge sends bounded JSON proposals, not SQL, to a registered pure Worker
builder. Every accepted unit uses the same source-generation fence and canonical
prepared-payload replay identity. Its private lease capability stays in memory and
is never returned by ordinary ownership status or printed by the CLI. Claim denial
prevents local provider work; response loss and late submissions preserve durable
progress. Gmail's registered pure builder uses the canonical D1 envelope,
provenance, chunk, vector-outbox and finalization statements, prepared without
writing. Its final readback guard, current installation/source/consent/scope and
owner-removal predicates, run counters and history checkpoint commit atomically.
Each provider token lookup also carries the source-bound consent generation, so
a reconnect cannot switch a pending source read to another cached grant.
`gmail-refresh-protocol.js` keeps a history ID separate from a pending page's
remaining message IDs and page token; no message text is stored in the cursor.
The normal default-off storage path is unchanged.

The default daily entry supplies `operations/gmail-refresh-bridge.mjs` for returned
Gmail sources. It acquires the private Worker laptop lease before loading the local
Google connection, verifies the same mailbox, reads locally through the same bounded
reader and sends JSON proposals to the Worker. It never receives a D1 binding.
Returned laptop commits use the existing full owner key and local mailbox grant;
they retain installation/source/lease/removal fences but do not depend on a live
cloud Google grant or retained cloud OAuth settings.
Keep the manifest's cloud ownership integration enabled after return; the deployed
Worker switch may be off. Switching the manifest off alone does not transfer source
ownership or make an unfenced legacy writer safe.

This is a staged incremental native-text path. Missing/expired history needs a
reviewed baseline reconciliation. Attachments, unreadable bodies and provider removals are accounted for per
message in the existing history item ledger, atomically with the covered cursor.
Healthy later messages continue. Supported bodies remain useful, while attachment
text, oversized readings and current-state uncertainty stay explicit obligations.
Partial reads preserve richer retained revisions. Scheduled and returned
readers share the bounded MIME cursor. An accounted file gap is recorded in
the unread-input summary without treating the message as a failed sync.
Provider removals still require review. Search, answer reading and fetch label affected
retained evidence, and the data-derived assessment stays below High.
It does not certify a full mailbox sweep or clear earlier coverage omissions.
Native task, provider-account, joined answer and release gates remain required.

Drive supplies the production builder/reader and laptop bridge; activation remains
an explicit field gate. Its one-entry baseline pages, selected-root proofs,
excluded ancestry, canonical ingest preparation, durable receipt window and
source cursor share the same fenced commit. Token renewal uses bounded transport
after lease acquisition. Per-file extraction, permission and removal gaps are
recorded atomically in the existing history item ledger while later healthy files
continue. Unsupported scope policy still holds admission. Folder changes rewalk
the reviewed roots and retain unseen descendants as reconciliation obligations;
no removal is applied. The normal inventory route keeps the pending-item count
and separates a terminal provider check from complete content coverage. Retained
evidence carries its current-state or extraction notice through reading. The default-off scheduled path is unchanged.

### Source progress receipts (schema 91, integration candidate)

The shared `operations/source-progress-policy.mjs` contract is implemented in the
Worker tree and consumed by both existing runners. An unfinished source with no
committed checkpoint change on three attempts waits six hours before another
attempt. The checkpoint and stored records are retained. A completed empty
provider check is current; advancing a page or accepted part counts as progress
without requiring a new document. Run IDs, lease generations and attempt dates
are excluded from checkpoint fingerprints. Missing checkpoint evidence stays
explicit and cannot certify freshness. Known unreadable-record, deletion-review,
authorization and provider-cooldown holds keep separate closed reasons. A provider
retry time can extend the recovery window.

The daily task saves only digests, counts, phase and times in its private atomic
`progress.json` state beside its existing observations. Managed laptop bridges
measure only covered Worker cursors. Cloud finalization saves `refresh_progress`
under the existing generation/lease fence, using D1 time. Its stall reason uses the
existing source error presentation and points to one installer checkpoint check.
Private ownership readback includes the validated receipt. Recovery reconstructs
this live metadata empty rather than restoring old refresh authority. No source
record, cursor or useful saved text is deleted, and no support message is sent.

Migration 0091 appends source progress after the Wednesday migrations.
Field readiness still requires two scheduled source observations.

## Daily bank balance comparison (schema 93, offline candidate)

`bank-balance-tie-out.js` keeps a credential-free diagnostic separate from the
ledger. Migration 0093 adds the independent bank balance checks.
A terminal current SimpleFIN pull reuses its signed balance and balance timestamp;
it makes no additional request. After terminal Plaid sync, maintenance reserves
one routine `/accounts/balance/get` read per Item per UTC day. An unresolved
gap can bring the scheduled transaction sync forward by setting its due time
to five minutes after the comparison, then fifteen minutes after the first
recheck. Only a complete sync permits another comparison. The owner page can
wake that same Item under its sync lease without changing its refresh owner.
The day reservation can append two pipe-separated UTC retry timestamps.
Older Workers still see the day as spent. Available balances never replace
current balances. Provider failures remain missing proof.

A SimpleFIN account that began the day with an unresolved gap, and still has it
after a complete daily read, gets one look at the older days: one more request
per connection and day under the same reservation, for at most 45 days and at
most 20 seconds, after the usual read has done its work. A payment that the bank
listed late is added only when the saved postings reproduce the gap, the reply
shows the compared balance, and the new payments together, or exactly one
combination of them, close it. Days before the opening and days that the owner
compared with the bank stay as they are. The only saved row that this step may
change is one that it added itself: it takes it back when the bank's newer
complete list no longer has it and the gap is exactly that payment. One batch
behind the unchanged ledger inventory and comparison writes everything. A
payment that stays missing for longer than 45 days remains an unresolved gap.

The first usable observation freezes an opening bank position and the signed
posted ledger total at that cut. Later checks compare that fixed opening plus
posted changes with the independent current balance. A same-day balance used by
the money tool must agree too: stale cached observations cannot certify a wrong
balance headline. A gap never rebases the opening. History before its date is already contained in
the opening position; later backfill there cannot move the computed balance.
Removed, modified or late rows on/after the opening date can create a conservative
gap needing comparison with the bank.
Net agreement does not prove gross history or detect offsetting missing postings.
Pending holds stay separate; an equal net hold only suggests an explanation.
SimpleFIN pending is explicitly unknown. A stale intraday timestamp with date-only
postings, unavailable balance, missing account, ambiguous identity, changed ledger,
or oversized account history cannot claim a match. Stored matches expire daily.
Later bank checks on the same day stamp the same balance and rows again. The
saved comparison therefore holds no times: only the rows, the amounts, whether
the balance is of the compared day, and the newest balance. A new time alone
keeps it. Another amount, currency or row ends it, also when only a balance of a
later day moved.
A Plaid posting dated the opening day can be listed after the opening balance
that already held it. A missing entry of the same size, or a double, leaves the
same saved data, so the difference stays open until the bank's balance agrees.
The check only names the likely reason. It names nothing when a row known at the
opening changed or went away, when a later balance of the opening day moved, when
pending holds equal the difference, or when that day had not begun on the owner's
clock. The opening review (`bank_opening`) is for SimpleFIN alone. No row and no
total changes.
A loan that never had a posting has nothing to compare. Its opening then follows
the balance, and each earlier level stays a possible opening until the first match.
The other linked accounts are called fine only when every connected bank was read and
each of them has a finished check. An account without rows was not checked.

Owner pages show catch-up progress for a healthy link. Money coverage retains
dated matches, dollar gaps and missing proof. Internal scores can only fall.
The check never refuses a readable answer,
rewrites the ledger, or creates an update admission gate. Public health and the
private help note carry only `tie_out_gap` for an unresolved gap, including during
a later provider outage. Recovery retains the opening checkpoint with the ledger.


### Drive account ownership (schema 94)

`drive_source_accounts` retains a source's immutable Drive user permission ID and
accepted grant generation independently of the sealed Google connection. Google
consent verifies `about.user.permissionId` using the existing Drive read-only
scope before publishing a grant. Same-user replacement advances managed bindings
in the publication batch. Every unmanaged Drive keeps its laptop generation,
including named sources and bindings created before the first source receipt.
An initial enrollment or history admission accepts a prior binding only in the
ownership transaction. For a retained NULL scope, the original policy proof
must match that account generation. Admission checks the unchanged source,
account and cloud grant together and advances the account generation with the
history job. Source checkpoints and folder selections stay intact. A failed batch retains the earlier grant and generation together.
Legacy bindings upgrade only from the verified original grant, with exact scope
and checkpoint guards. A different user or unverified original identity leaves
that Drive unattached and produces a plain owner message.

Cloud Drive bindings include the stable user; provider acquisition and record
commits also check the accepted generation. The laptop bridge verifies its own
grant's actual Drive user before file reads. Ordinary local loaders bind each
named source through the owner-only `/api/admin/brain/drive-account` route before
saving local identity or reading content. Local checkpoints retain identity even
through reset. Recovery exports source ownership but never the live Google grant;
recovery of the frozen schema-48 campaign remains unchanged.

## Microsoft cloud Outlook (offline candidate)

`brain connect microsoft --cloud <manifest> --dry-run` plans an owner-owned
single-tenant Entra app without credentials or network. Omit `--dry-run` for owner
browser sign-in on the same computer, Worker secret custody and the admin-consent link. Access >
Microsoft then uses the owner's passkey session and PKCE to connect and enroll
sources `outlook` and `outlook-calendar` (kind `microsoft`). Mail and calendar have
independent bounded daily delta cursors and canonical D1/outbox commits. Calendar
uses delegated Calendars.Read for the default calendar, 30 days back and 90 days
ahead. Cancellations retain prior text with explicit provider status. Older mail-only
grants show a plain calendar reconnect line; mail remains available. Attachments
are metadata only. Connected does not certify complete mailbox or calendar history;
OneDrive, SharePoint, shared calendars and older-source reconciliation remain outside
this slice. Revocation and
claims challenges require Reconnect Microsoft. See [Microsoft cloud connection](microsoft-cloud-connect.md). Defaults remain off; live acceptance is pending.

### Monthly store questions
An unfiltered owner question can read the verified custom sales snapshot.
The reader checks the job and its stored documents before adding integer cents
and checks the job pointer again after reading. A removed row never counts.
Missing streams and invalid amounts leave a gap. No daily sales, closing dates
or labor costs can be inferred from a monthly sales report.
