# The never-worse gate

Run `node scripts/owner-smoke.mjs` for the bounded offline owner journeys. It
walks stored schema cohorts 70, 72, 73 and 75 through the real migration statement
runner, checks an independently scored money witness, then runs update self-check,
MCP search, daily selection/status and hidden-confidence suites. The entire smoke,
including one retry, shares a ten-minute deadline. `--plan` lists the commands.
Timeout cleanup stops the process tree on Windows and the process group on
POSIX, with time reserved for cleanup. A retained descendant pipe cannot keep
the smoke waiting for a close event after the deadline.
Its private receipt lives under `.lane-scratch/owner-smoke-*`. A smoke pass does
not certify installation, a real provider, the full chain or an owner release.

Prepare dependencies before the full gate. With an explicitly chosen local npm
cache containing the reviewed objects, run:

```sh
node scripts/prepare-test-gate-cache.mjs --source-cache /path/to/source-cache --dest /path/to/new-private-cache
```

The destination must be new and its existing parent must be owner-only. The
repository's `materializeVerifiedBundleCache` proves the four reviewed archives
first. Locked objects are copied only after SHA-512 verification. Missing required objects
produce a nonzero result, never a download. Keep the cache path, inventory SHA-256,
missing counts and receipt with the gate result. Optional archives for other operating systems are reported
and copied when available, but cannot block the current host's cache.
The reviewed external seeder from the standing
rules remains required for the host gate; this checked-in preflight does not waive
it. Run the full `npm test -- --continue-on-failure` chain with that seeded private
cache, plus the standing regression, syntax, privacy and field-prepare gates.
The full chain remains a nightly and final-candidate requirement.

Both chain runners execute every scheduled test. `ci/test-quarantine.json` is
the single quarantine registry. Each entry requires an exact scheduled command,
a specific reason, a nonzero code and the output fingerprint from a real attempt.
The fingerprint hashes each output stream separately, then hashes their pair, so
serial and parallel runs use the same policy. A different failure in that command
blocks. Signals, timeouts, spawn errors and credential tripwires cannot match.
Named answer and money safety suites are also rejected by the policy. An empty registry
means no failure has been approved; historical aggregate counts are not evidence
for inventing entries. Never add a wildcard, skip a suite or weaken an assertion.

The runners retry an ordinary failed exit once. Every attempt's code and output
fingerprint is retained. Parallel attempts also have separate raw log files.
Signals and credential tripwires are not retried. The serial CLI writes
`.lane-scratch/test-chain-receipt.json`; the parallel CLI writes `results.json`
under its output directory. Counts distinguish passed, failed, quarantined and
retried commands. `ok` means the regression policy accepted a complete run.
`releaseReady` additionally requires every command to pass on its first attempt
in the same clean checkout. A quarantined or retried run cannot authorize release.
Both CLIs use scratch homes and allowlisted environments. They do not copy desktop
npm configuration or credential helpers into a test home.
Temporary directories are canonical private children of the configured OS temp
root, outside Git. This preserves Help's existing refusal to store private
snapshots beneath a checkout. HOME stays inside the worktree. Temp paths are
recorded in the private receipts; choose a temp root inside the lane scratch
folder but outside the checkout when the packet limits scratch writes.

Tests use `test/helpers/package-version.mjs` for current and previous release
identities. The current-version suite still compares independent package, lock,
Worker, manifest, changelog and release-evidence identities. The version-literal
ban recursively checks every regular file under `test/`, including helpers,
PowerShell and regex text. New tests must join the ordered chain.

For promotion, MAIN supplies an independent control record from the last shipped
owner release, the actual packed candidate, the full chain receipt, matching
money replay inputs/runs, owner-case outcomes and before/after source outcomes:

```sh
node scripts/owner-smoke.mjs --promotion /private/proof.json --control /private/shipped-control.json --artifact /private/candidate.tgz
```

The script hashes the actual archive and calls the existing money comparator.
The promotion operation rejects inherited wrong figures and unanswered owner
questions, even when an intermediate comparison was green. It requires all five
answer parts, scoped citations, computed internal confidence that the model can
only lower, and a plain missing-evidence explanation below full confidence. It
also requires money, document, missing-data and Help-preview outcomes, complete
source status, and a full clean-chain receipt for the exact candidate commit.
Low-level write/authorization denials remain unchanged.

The private control has `candidateCommitSha`, `shippedSourceSha256`,
`shippedArtifactSha256`, `candidateSourceSha256`, `candidateArtifactSha256`,
`fixtureBankSha256`, `scorerSha256`, `ownerCases: [{id, kind}]` and `sourceIds`.
The proof carries the same `recordedIdentity`, `baseline`, `candidate`, `inputs`,
`chain`, `ownerOutcomes`, `sourceOutcomes` and `gates`. Each required gate receipt
contains its `name`, `passed`, `candidateCommitSha` and `artifactSha256`. The
The `money-scale` receipt covers `worker/test/money-scale-1205.test.mjs`. The
required names are audit:regressions, money-scale, syntax, diff, package-privacy, history:field
and field-prepare; an absent or red gate blocks. Source rows contain `id`, `before`
and `after`, using healthy, partial, held, failed or disabled. Disabled sources
must remain disabled in this release comparison. Answer outcomes contain
`id`, `kind`, `answered`, `refused`, `correctFigures`, `scopeVerified`,
`citationsVerified`, `parts`, `missingExplained` and internal
`confidence: {computed, final, ownerVisible}`. The exact ordered `parts` are
answer, coverage, missing, estimates and next_step. Help outcomes instead require
`previewVerified`. These are receipts from the trusted installed-client scorer,
not manually inferred checkboxes. Keep questions, answers and source identifiers
private. Do not copy this proof into a public commit.

MAIN must establish that the control really is the last shipped release and that
the owner-outcome receipts came from the exact installed artifact. Local synthetic
tests cannot establish those facts. An absent proof prints promotion NOT READY.
Re-run the gate after joining lanes; earlier receipts do not cover changed bytes.
