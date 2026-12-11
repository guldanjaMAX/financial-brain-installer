# Shared Brain maintainer guide

This is the operating guide for engineers who maintain the shared installer.
It describes the current 0.4.x product line, how to change and release it safely, and
how to update an owner's existing Brain. It is not an instance handoff. Never
put an owner's manifest, resource identifiers, source details, private golden
set, support export, or credentials in this repository.

Repository access and Brain access are intentionally separate. A maintainer can
review, test, and release the installer without access to any owner's
Cloudflare account or corpus.

## Establish current truth first

Do not treat a branch name, local package version, or successful deploy command
as proof that a release is public or an install is current. Start every work
session with read-only checks:

```bash
git remote -v
git status --short --branch
git log --oneline --decorate -12
git fetch --prune
gh release list --limit 10
gh run list --limit 20
```

Then read these files before changing their area:

- `AGENTS.md` for repository rules and the release checklist.
- `CHANGELOG.md` for the owner-visible behavior of the current version.
- `docs/ARCHITECTURE.md` for ownership, storage, ingest, retrieval, and trust
  boundaries.
- `docs/ENGINEERING-STANDARDS.md` for comments, tests, decisions, and the
  definition of done.
- `docs/EVALUATION.md` for retrieval and answer-quality gates.
- `docs/RECOVERY.md` for disaster-recovery boundaries and field drills.
- `onboarding/06-runbook-top-ten-failures.md` for operator remedies.

Preserve a dirty working tree. Identify who owns each existing change before
editing the same file, and never discard unrelated work to make a test pass.

## The current architecture

There is one product and many isolated installs:

```text
owner's sources
      |
      | local extraction, quality checks, and resumable state
      v
shared Brain CLI
      |
      | authenticated HTTPS
      v
owner's Cloudflare Worker
      |                         |
      | durable authority       | derived semantic index
      v                         v
     D1 + FTS5  ---- outbox --> Vectorize
```

- D1 is the durable authority for documents, chunks, source lifecycle,
  migrations, keyword search, and the vector outbox.
- Vectorize is a rebuildable semantic projection. A green Worker is not proof
  that semantic search is complete, and an empty queue alone is not proof that
  an accepted asynchronous mutation is query-visible. Health and release checks
  require exact `vector_readiness`: zero pending/submitted work, a processed
  provider fence, and equal D1/Vectorize counts.
- The Worker fuses Vectorize and D1 FTS candidates and produces cited answers.
- The manifest is the only intended per-install product configuration. Source
  selections, credentials, resume state, private evaluations, and Cloudflare
  resources remain outside the shared product.
- The scoped Cloudflare token is used only for control-plane work. Routine
  retrieval, ingest, health, evaluation, drain, and reindex use the deployed
  Brain and its separately stored admin key.

The current candidate adds immutable raw-original binding for eligible
single-record local file ingests, a one-original accepted-resolution evidence
gate, read-only source and financial-picture inventories, explicit
owner-profile AI write access, machine-continuity checks, and a separately
previewed repair for missing technician skill or MCP wiring. Other ingest
producers remain unbound, the legacy whole-source provenance repair remains
read-only, and ordinary bank credential setup remains held. The earlier
current-status, replay, projection, recovery, and release-safety guarantees stay
in force. `CHANGELOG.md` is the authoritative owner-facing list.

Four append-only migrations make the D1-to-Vectorize protocol durable:

- `0010` replaces millisecond timestamps as revision identity with a monotonic
  install-state generation. Every cleanup and failure update uses generation,
  operation, and vector identity as its compare-and-swap token.
- `0011` adds the opaque, expiring exclusive drain lease. Cron and manual drain
  cannot overlap, forget is enqueue-only, and only the matching owner can
  release a lease.
- `0012` stores asynchronous Vectorize mutation receipts on both the outbox row
  and a global projection fence. A provider watermark plus exact-generation
  `getByIds` readback must confirm the change before the row leaves the queue.
  Existing corpora start `bootstrap_required`; a durable high-water and 99-row
  cursor rebuild the projection without materializing a corpus-sized queue.
- `0013` adds durable accelerated-bootstrap batch receipts. While the verified
  write barrier is active, disjoint 1,000-row batches may be submitted through
  a bounded in-flight window. Exact-generation `getByIds` readback must confirm
  every row before its batch and outbox receipts can be cleared.

Later append-only migrations extend the product without replacing those
storage rules. `0021` adds authoritative document entity scope plus owner
uploads, approvals, period close, append-only activity, targets, preferences,
and durable request replay. `0022` adds exact-document grants, scoped sessions,
and aggregate passkey timing. Install order is fixed: 0021 must complete before
0022. The restart-safe migration adapter is the acceptance path for interrupted
column additions; raw statement replay is not a substitute.

`brain update` deploys a paused compatibility Worker and verifies its exact
version/writer mode, waits one complete supported lease window, runs these
migrations, and keeps the barrier active while any schema-13 legacy bootstrap
finishes. It then deploys active mode and verifies that mode again. This closes
the rolling interval in which an older Worker could write without the lease.
The migration runner is restart-safe after every independently committed
statement. Paused mode is a complete corpus-write barrier: ingest, batch
ingest, source receipts/expectations, forget, reindex, manual drain, and cron
drain all stop before D1 or provider access. The accelerated batch loop is also
crash-resumable. Active mode is deployed only after the full projection receipt
is verified; health and acceptance still run afterward.

A setup interrupted after D1 commits an early migration statement can leave an
`install_state` table without its singleton or migration receipt. A rerun with
no exact manifest Worker must not infer quiescence, because a renamed Worker can
still share the D1 binding. Setup makes zero further D1 mutations and directs
the owner through `brain update <manifest>` for the verified paused-writer
cutover, followed by `brain setup <manifest>`. The migration runner resumes the
committed prefix; setup then persists the admin key and completes convergence.

For a manifest with a declared `keychain://` admin-key locator, setup and update
create the immutable execution copy in a fresh owner-only directory under the
OS temporary root. This avoids Apple File Provider changing ctime/mtime on a
new adjacent copy inside a synced manifest folder. The original manifest keeps
the same strict fingerprint, inode, ctime, and mtime revalidation. The copy
contains only manifest bytes and the non-secret Keychain locator, never the
Keychain value, and cleanup removes only the exact inode and empty directory it
created. Legacy adjacent-file credentials retain an adjacent execution copy so
their path-relative key lookup remains correct.

The normal maximum 50-document, one-chunk batch uses 53 D1 binding round trips,
but Cloudflare bills/counts its 352 SQL statements. The Worker reserves a
conservative worst-case statement cost before any write and refuses requests
above its internal 900-query budget, leaving headroom below Cloudflare's
documented 1,000-query invocation limit. The separate 100-statement value in
the store is only our internal transaction slice, not a Cloudflare platform
ceiling.

All-history Supabase message replay is source/operator migration tooling, not an
installed owner command. The `migration/` directory is intentionally absent
from the package allowlist. An authorized operator runs it from a reviewed
source checkout against a protected checkpoint. Its final readback requires
exact D1 document/family counts and `vector_readiness` before it records a
completion receipt.

Do not describe the current candidate as live or recovery-verified merely because these files
or deterministic tests exist. The exact candidate still requires its disposable
provider field gate, recovery drill evidence, six-job CI matrix, immutable
release artifact verification, and each install's private release evaluation.

The code line is not a release merely because `package.json` names a version. A
release exists only when its exact reviewed commit is tagged, all six CI jobs
pass, required live field gates have evidence, GitHub publishes one immutable
asset with the verified digest, and the public install and update pages point
to that exact asset.

## Make a product change safely

1. Write the intended behavior and explicit non-goals.
2. Locate the smallest owning module. Keep new command logic outside
   `brain.mjs` when a focused module is practical.
3. Add the narrow deterministic test first. Include failure, retry, privacy,
   and persistent-state lifecycle cases when they apply.
4. Update every surface in the contract. The table in
   `docs/ARCHITECTURE.md` lists the files that move together for common
   changes.
5. Record a material architecture decision in a new append-only ADR under
   `docs/decisions/`. Do not rewrite old rationale.
6. Run the focused tests, then the full offline suite and package checks.
7. Use synthetic fixtures. A shared test must never read an installed Brain,
   private golden set, support export, or owner manifest.
8. Run a real field gate only when mocks cannot prove the boundary and the
   account owner has approved that exact live action.

Comments should explain a security invariant, retry rule, concurrency rule,
data-loss boundary, or compatibility constraint. Do not narrate obvious code,
and do not use comments as an issue tracker.

## Verification ladder

Use the smallest relevant check while developing, but do not substitute it for
the full release gate.

| Change area | Focused checks |
|---|---|
| CLI failure and issue notes | `node test/errors.test.mjs` and `node test/support-journal.test.mjs` |
| Provisioning and update | `node test/provision-guards.test.mjs` and `node test/upgrade-verify.test.mjs` |
| Credentials | `node test/admin-key-rotation.test.mjs`, `node test/google-auth-storage.test.mjs`, and `node test/mcp-rotation.test.mjs` |
| Ingest and extraction | `node test/ingest-run.test.mjs` and `node test/quality.test.mjs` |
| D1 migrations | `node test/migrations.test.mjs` |
| Recovery | `node test/verified-recovery.test.mjs` and `node test/cloudflare-recovery-adapter.test.mjs` |
| Worker data plane | `node worker/test/routes.test.mjs`, `node worker/test/store.test.mjs`, and `node worker/test/store-d1.test.mjs` |
| Evaluation | `npm run test:eval` |
| Published package privacy | `node test/package-privacy.test.mjs` |

Required release checks:

```bash
node scripts/field-prepare.mjs --plan --json --expect-sha <reviewed-40-character-SHA>
npm ci --ignore-scripts
npm ci --prefix frontend --ignore-scripts
npm --prefix frontend run test:browser:install
npm test
npm --prefix frontend test
npm --prefix frontend run test:browser
npm run audit:regressions
git diff --check
npm audit --offline
npm pack --dry-run --json --ignore-scripts
```

The plan command is a no-write candidate-binding check. It reads only local Git
identity and cleanliness plus `package.json`/`package-lock.json` alignment. It
runs none of the listed checks, creates no `.field-prepare` output, reads no
manifest or credential store, and performs no network or live action. Its JSON
reports the expected and actual commit plus a `candidate_binding` status; a
different SHA, dirty or shallow checkout, diff-check failure, project `.npmrc`,
or package/lock mismatch is a refusal. Use that direct Node command for planning:
starting through npm may read npm configuration or write npm-owned logs before
this script starts, so the `field:prepare` package script is reserved for the
later offline execution that writes the private receipt and checklist.

Run `node --check` on every changed JavaScript module. The full GitHub matrix
must pass on Windows, macOS, and Linux with Node 22 and 24. That is six jobs.
Local macOS success does not replace Windows and Linux evidence.
Install the pinned browser runtime before offline fixture execution. Browser
tests use synthetic loopback APIs and no owner browser profile. Packed reinstall
tests run through the verified npm CLI provided by `npm test` or
`npm run audit:regressions`; do not replace it with a Windows shell wrapper.

There are three separate claims:

- Offline tests prove shared deterministic behavior.
- Disposable field gates prove real provider behavior without touching an
  owner install.
- An install's private release evaluation proves that install's retrieval and
  refusal behavior against its promised corpus.

Never combine those into a broader claim than the evidence supports.

## Cut an immutable release

The current 0.4.27/schema61 field candidate remains held. The earlier 0.4.7,
0.4.8, and 0.4.9 candidates were never tagged, published, or offered as customer
updates; their identities are retired so their evidence cannot be mistaken for
evidence from these changed bytes. At this freeze the current candidate's
41-row audit has 37 unresolved incidents and four rows closed on reviewed
evidence. Two of the unresolved rows, UPDATE-012 and UPDATE-044, carry
owner-facing limitations in the release note but no exact-version 0.4.27
deferral. All 37 unresolved rows remain held. The prior 0.4.19 deferrals have
expired and were not renewed. Since the held 0.4.8 candidate,
three acceptance texts changed and one row was added, because two clauses
were re-homed, not weakened:
[ADR 007](./decisions/007-rehome-update-006-arm64-clause.md) moves UPDATE-006's
Windows ARM64 clause into UPDATE-012, and
[ADR 008](./decisions/008-rehome-update-025-breadth-into-update-044.md) moves
UPDATE-025's two-institution, two-business and business-banking-login breadth
into the new UPDATE-044. ADR 008 defines that narrowing, and the current
candidate plan records that no exact-version 0.4.27 deferral was renewed.
Against the last shipped release, v0.4.6, five
acceptance texts changed and two rows were added: those three texts and
UPDATE-044, plus UPDATE-043 and the UPDATE-036 and UPDATE-037 texts rewritten
in the unshipped 0.4.7/0.4.8 work; [UPDATE-AUDIT.md](./UPDATE-AUDIT.md) records
all of them. A tag requests the release workflow; it never
bypasses CI, unresolved incidents, owner acceptance, or the repository's
immutable-release setting. Do not create or publish releases by hand to work
around a failed workflow. The
[0.4.27 candidate evidence plan](./release-evidence/v0.4.27-candidate-release-evidence-plan.md)
is planning only until a reviewed change binds it to the final candidate SHA.

1. Keep package.json, both root lockfile versions, the manifest template, newest
   changelog heading, README archive URLs, the Worker version constant,
   `LOCKED_WRANGLER_LOCK_ROOT_VERSION` in
   `operations/locked-wrangler-runtime.mjs`, and current-version checks aligned.
   Commit every required module, migration, test, and generated owner bundle.
   The release checkout must not contain a tracked node_modules link or depend
   on another worktree's dependencies. Run npm ci from the lockfile.
2. Run the complete offline suite, audit:regressions, npm audit --offline, package
   privacy, frontend tests/build parity, and diff checks. Review
   [UPDATE-AUDIT.md](./UPDATE-AUDIT.md). Stable incident IDs and dispositions stay
   in update-incidents.json; only reviewed, applicable evidence can close them.
   Earlier candidate receipts do not automatically cover changed executable code.
3. Complete the applicable disposable upgrade/recovery and physical owner
   ceremonies separately. Record actual executable, architecture, package hash,
   versions, source boundaries, pause state, and retrieval proof. Hosted Windows
   CI does not establish Windows ARM64 physical runtime acceptance.
4. Integrate the reviewed candidate into main. Tag the exact reviewed source,
   preserving its identity and history. Do not move or recreate a release tag.
   The tag invokes .github/workflows/release.yml, which calls the same CI gate
   plus the reusable current-public-package contract matrix.
5. CI first requires zero findings in public and candidate Git history, then
   creates one tarball from exact locked dependencies. Every Windows/macOS/Linux
   Node 22/24 job and the Windows planted traps download that immutable artifact
   ID and verify its raw SHA-256. The six jobs also retain frontend bundle parity,
   installed CLI checks and both source and packed Windows DPAPI gates.
6. Release publication cannot start until reusable CI and the four-runner
   public package-contract matrix succeed. The latter validates and installs
   the current sealed field kit; it does not provision Cloudflare, exercise a
   deployed browser, or replace the separate physical-device gates. CI checks
   tag/event/checkout identity and main ancestry, then audit:updates must pass
   before any release write. A separate one-repository administration-read
   RELEASE_ADMIN_READ_TOKEN proves immutable releases are enabled. Do not place
   the credential in source, artifacts, command lines, or logs.
7. The workflow downloads the already-tested artifact without repacking, makes
   byte-identical brain-installer-<version>.tgz and brain-installer.tgz names,
   and downloads the exact raw runtime-identity receipt produced by the same CI
   run. It creates one private draft with all three assets and verifies each
   asset's server-computed byte count and digest. It pins the draft's numeric
   identity and run marker before publishing. Failed cleanup can remove only
   its owned draft and never deletes the Git tag or a published release.
8. Publication is followed by immutable-state and independent byte checks and a
   fresh-prefix installed CLI check. Only the reviewed exact archive, version,
   digest, byte count, source commit, package file count, runtime identity
   scheme, and runtime payload digest may enter stable website metadata
   afterward. A green held-page check means the hold is working, not that
   promotion is allowed.

Public doorway monitoring uses the schema-2 /update/manifest.json and matching
/update/agent.md. The install document independently controls the unlisted
platform install routes.
A held release requires the exact closed-door document and selects no install
artifact. Stable updates may pair with that same held install document; the
release checker still verifies the stable archive and runtime identity, while
the install matrix exits successfully without selecting or executing an install
artifact. A candidate release requires the version-2 supervised field-kit
contract. Stable updates may also pair with that supervised contract, whose kit
may intentionally be older than the public release. Changing
either doorway contract requires coordinated review, not substitution of
releases/latest. Do not rewrite or resync a sealed field kit casually.

Run `node scripts/check-install-page-version.mjs` to check the current public
contracts. `--require-stable` additionally refuses held/candidate states. In
stable mode it requires the matching latest immutable release, both package
names, the versioned runtime-identity receipt, and independent downloads of the
archive and canonical receipt bytes. The stable manifest binds the receipt's
URL, size, digest, source commit, package file count, identity scheme, and
runtime payload digest. It does not prove a client's update or physical
acceptance. Verify final website behavior at desktop and mobile widths after
authorized deployment.

## Close the held disposable recovery gate

Use only the exact installed-package entry points documented in
[`v0.4.8-disposable-vector-field-plan.md`](./release-evidence/v0.4.8-disposable-vector-field-plan.md).
Read each supported help surface from that package before preparing private
arguments:

```bash
brain-v048-disposable-keychain-prep help
brain-v048-disposable-deploy help
brain-v048-disposable-teardown help
brain-v048-disposable-closeout help
```

Target evaluation accepts only the fully specified `preview` and `execute`
forms in the field plan. An incomplete or unknown invocation refuses before it
reads private evidence.

The fixed causal order is K0; A1 source provisioning; separately approved A3
target provisioning; full plan freeze; A2 source deployment; the synthetic
seed; A4 target deployment; provider-neutral recovery through exact active
promotion; target evaluation and private A12 retention; source A13 preview and
separately approved A14 deletion; target A15 preview and separately approved
A16 deletion; then the held A17 Keychain closeout. Aggregate publication is a
later independent decision. No command in this ladder authorizes it.

K0 has no provider path. It prepares only four fixed campaign Keychain values
under one exact approval and has a separate previewed reset for interrupted
work. Every A1 through A4 provider boundary revalidates the same K0 receipt and
four values. Target evaluation changes neither corpus nor provider state,
although its private questions may create ordinary aggregate usage records.
Its fixed A12 receipt remains in the campaign receipt directory for teardown.

The source and target teardown ceremonies have separate approvals, exact
receipt-bound identities, ambiguity journals, source-before-target ordering,
and Worker, Vectorize, D1 deletion order. A17 is implemented offline and
locally fixture-tested, but remains held, unfielded, and uncertified. It has no
field or live proof and grants no release authority. Any execution must still
prove that it retains the exact manifests, plan, state, package, field receipt,
recovery wrapper, golden, receipt directory, and encrypted provenance artifact
while deleting only the four campaign values
and preserving the shared token. Transient provider runtime directories are
not retained evidence.

These paths remain held and unapproved until the exact candidate passes its
offline and live gates. Their presence in a package is not authority for a
provider call, release, customer update, or public change.

## Update an existing Brain

Updating an install is different from releasing the installer. First install
the exact immutable package named on `financialbrain.ai/update`. Then use the
installed CLI, not a source checkout:

```bash
brain whatsnew
brain doctor
brain status <manifest>
brain update <manifest>
brain health <manifest>
brain status <manifest>
brain sources <manifest>
```

`brain update` obtains a D1 restore bookmark before mutation. For the D1 vector
writer protocol it deploys and verifies paused mode, waits one lease window,
applies pending migrations, drives the accelerated legacy vector bootstrap to
its exact completion receipt while the pause still holds, and only then deploys
and verifies active mode, reconciles only known obsolete provider secrets, runs
exact-version health and the full acceptance suite, commits version state to
D1, reads it back, and finally advances the local manifest. If only acceptance
fails after active deployment and exact-version health, update still records
the running version and completes daily and assistant recovery. It records
`acceptance_failed`, returns a failure with the exact safe check identity, and
does not claim the checks passed. Failures before verified active runtime keep
the recovery fence and the existing safe retry path.

That order is a hard requirement of the endpoints, not a preference.
`POST /api/admin/brain/bootstrap` answers `409` unless
`VECTOR_DRAIN_MODE=paused-for-upgrade`, and `POST /api/admin/brain/drain` and
`POST /api/admin/brain/reindex` answer `503` while that pause holds. There is
no mode in which both work. Never clear the pause by hand to give a stalled
client their brain back sooner: retrieval already answers while paused, and
clearing it removes the only endpoint that can finish the rebuild.

After a successful update, require zero failed health checks and exact vector
readiness, not merely an empty queue. Run the install's private release evaluation for any release that
changes extraction, chunking, indexing, ranking, answer generation, source
lifecycle, or authorization. Keep the private suite and artifacts outside the
repository.

Do not infer an install's live state from Git or GitHub. A release changes no
Worker until that owner-approved update completes and is read back.

## Failure, rollback, and recovery

Prefer fixing forward. The update is idempotent, and its failure output keeps
the pre-change bookmark and safe rerun path.

```bash
brain status <manifest>
brain update <manifest>
```

Use rollback only when fixing forward is unavailable. Preview first:

```bash
brain rollback <manifest> <bookmark>
```

The confirmed restore is destructive. It discards D1 writes after the
bookmark, and it does not restore Vectorize. After reviewing the exact target:

```bash
brain rollback <manifest> <bookmark> --yes
# Worker intentionally remains paused here, and it stays paused until the
# projection has been rebuilt and proven. Recreate and rebind a clean Vectorize
# index plus every metadata index under the supervised recovery procedure first.
#
# `brain update` is what rebuilds the projection: it re-establishes the verified
# pause, forward-migrates, drives the accelerated bootstrap to its exact
# completion receipt, and only then deploys active mode.
brain update <manifest>
#
# Active mode is back, so reindex and drain are now reachable at all. Run them
# before this point and they answer 503, because the pause refuses them.
brain reindex <manifest> --yes
brain drain <manifest>
brain health <manifest>
brain test <manifest>
```

Do not return the Brain to normal use until D1, FTS, Vectorize, version health,
and the install's required evaluation agree again.

That direct reindex repairs missing/current vectors only. If the restored D1
bookmark predates Vectorize writes, provider-only IDs can remain and reindex
cannot enumerate them. Recreate and rebind the exact Vectorize index under the
reviewed recovery procedure, recreate all metadata indexes, then reindex and
require exact count/readiness before returning the Brain to use. Reindex and
drain are active-mode operations; they answer `503` while the Worker is paused,
so a paused Brain must reach its verified active deployment before either of
them is reachable at all.

Rollback first deploys and verifies the same complete write barrier, waits one
old-invocation window, restores D1, then clears any restored lease/mutation
receipt and records an exact bootstrap high-water. It deliberately does not
return active mode: a clean Vectorize replacement/rebind is required because
provider-only post-bookmark ids cannot be enumerated by reindex. A bookmark from
before schema 12 also fails closed with the Worker paused; forward-migrate the
restored schema as part of the supervised recovery, then recreate/rebind a
clean Vectorize index before reindexing. Forward migration and reindex alone do
not remove provider-only vectors written after the restored bookmark.

Rollback leaves the corpus marked `bootstrap_required`, and that state is
rebuilt under the pause, never around it. Run `brain update` against the
restored Brain: it re-establishes the verified pause, migrates, drives the
accelerated bootstrap to its exact receipt, and deploys active mode only after
that receipt passes. It does not refuse a Brain that is already on this
release, so it is the supported path after a rollback as well as after a
version change. Do not clear `VECTOR_DRAIN_MODE` first to reach reindex and
drain sooner; that only makes the bootstrap answer `409` and leaves the
projection where it stalled.

A bookmark rollback is not disaster-recovery proof. Full recovery means an
isolated D1 export and restore, FTS recreation, a visibility-confirmed Vectorize
rebuild with exact count agreement, health, and the same private release
evaluation. Follow `docs/RECOVERY.md` and use disposable resources. Never
improvise that drill against a live target.

## Credential boundaries

Normal owner setup and updates use the Brain's named Cloudflare browser profile
in the operating-system credential store. The owner signs in, completes 2FA,
selects the exact account, and approves Cloudflare's consent page. The command
uses the short-lived access value only for its exact control-plane action and
clears it afterward. Ordinary fresh setup does not create, reveal, copy, or
paste an API token.

A scoped Cloudflare token is limited to an explicitly selected automation,
recovery, or older-manifest path. It has exactly these permissions:

- Workers Scripts Edit
- D1 Edit
- Vectorize Edit
- Workers AI Read

Add Workers R2 Storage Edit only if the manifest really provisions R2. Scope
the token to the intended account, give it an expiry of about one year, and
keep the owner's saved key for later updates. Roll it if it is exposed.

The released CLI may request a recovery token only in its hidden terminal
prompt after the owner explicitly chooses that path. The token must not be
placed in source, a manifest, an argument, shell history, a support note, a log,
or a shared message. Low-level automation must use an approved
secret-manager-backed launcher that resolves the secret only at execution time
and passes a minimal environment to the child process.

Every setup lane must also pass the same Node, install-drive, and non-elevated
session checks. Before resource creation, the exact Cloudflare account must be
verified and the owner must confirm its Workers & Pages > Plans page says Paid.
For non-interactive setup, `BRAIN_WORKERS_PAID_ACCOUNT_ID` is a non-secret,
account-bound confirmation supplied by the approved launcher only after that
owner check. It must exactly match the verified manifest account. A generic yes,
a missing value, or another account ID is not approval and must stop setup.

The Brain admin key is a different credential. It grants operator access to the
whole Brain and lives only in the install's declared durable store. Routine
commands resolve it at runtime. Owner and scoped-user access instead use
passkey sessions and D1 authorization. Do not copy the admin key into an MCP
configuration, release job, maintainer password manager, or Cloudflare token
store.

Repository permission grants no Cloudflare or corpus permission. A maintainer
needs a fresh, owner-approved scoped token only for a specific live operation.
There is no shared master credential and no support backdoor.

Plaid application-credential setup is intentionally absent from generic setup.
For any enabled bank provider, setup, update, and deploy create and verify the
independent random wrapping key only when its Worker secret name is absent.
They never accept its value, read or replace an existing value, derive it from
another credential, or return it in output. Provider credentials remain in the
reviewed owner-present flow and may be absent during setup. `brain secrets`
preserves the bank allowlist, requires only the wrapping-key name for an enabled
feed, and never manufactures a bank value.

Windows code signing has its own identity and stores no secret. The sign job
in `.github/workflows/windows-daemon-signing.yml` runs in the
`artifact-signing` environment and signs in through GitHub OIDC as one Entra
app registration. Its federated credential trusts only that environment, and
its only role is Artifact Signing Certificate Profile Signer on the publisher's
signing account. It grants no Cloudflare, corpus, subscription, or Brain
access. Do not replace it with a client secret or reuse it for anything else.

## Issue-note collection and regression tracking

Recognized command failures already create immutable, sanitized local issue
events under the current user's private Brain support directory. This is
automatic local collection, not telemetry. Version 0.1.14 has no automatic
upload and no network path in the journal module.

An event can contain the product version, command, platform, architecture, Node
major, connector class, typed failure code, timestamp, random event ID, and an
optional validated product-code fingerprint. An unexpected doctor failure can
also include the fixed check name shown beside the installer bug message.
Deployed check names cover upgrade state, the Anthropic Worker key, migration
checksums, the bank feed redirect, and the priority slice.
The schema rejects content,
filenames, paths, URLs, account or document identifiers, queries, answers, raw
errors, logs, stacks, arguments, environment values, and credentials.

The owner controls review and export:

```bash
brain support
brain support --preview
brain support --export brain-support-review.jsonl
brain support --clear --yes
```

`--preview` shows the exact shareable bytes. Export includes at most the newest
200 valid events from the last 30 days and is capped at 2 MiB. Nothing is sent
automatically. Choosing a synced export destination may cause that sync service
to upload it, so obtain the owner's approval for the exact destination first.
Never ask an owner to send raw logs, a manifest, source files, a private golden
set, or a credential as a substitute.

Turn a reviewed product failure into a durable fix in this order:

1. Record only the version, platform, command, typed error code, and the exact
   shareable support event approved by the owner.
2. Reproduce the behavior with a synthetic fixture.
3. Add a test that fails for the reproduced contract violation.
4. Fix the owning layer and run its failure, retry, privacy, and lifecycle
   checks.
5. When adding an error category, update the failure classifier,
   `support-journal.mjs` schema, support tests, error-path tests, and the
   troubleshooting runbook together.
6. Describe the owner-visible outcome in `CHANGELOG.md`.

The opt-in help flow uses the fixed public write-only intake under the
commissioned credential exception. It sends the reviewed fixed-phrase summary,
selected reply address and optional owner-authored note using no owner
credential. The local journal and its export stay outside that payload.

## Maintainer handoff checklist

Before another maintainer takes over, provide repository access and verify it
with a read-only clone or `gh repo view`. Do not send credentials with the
invite. Then point them to this guide and record:

- the exact branch and commit under review;
- whether the working tree is clean and which uncommitted changes belong to
  whom;
- the latest immutable release tag, asset digest, and six-job CI result;
- which live field gates are completed and which remain unverified;
- whether any public install or update page has been deployed and live-tested;
- known risks, open decisions, and the next commands in priority order; and
- every external write already made, such as a tag, release, deployment,
  permission change, token creation, or field-gate resource.

Do not copy an owner's instance state into that handoff. Instance operations
require a separate, owner-approved session and the exact local manifest.
