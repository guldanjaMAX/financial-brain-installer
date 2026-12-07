# Lessons enforced by checks

A code lesson is closed only while its check runs and its deliberate regression
is caught. Every row marked `code` must name an executable check below. The
coverage test rejects missing, unknown or unwired checks and missing index rows.

| Lesson | Kind | Check file | Test name |
| --- | --- | --- | --- |
| guard-checks-must-exit | code | test/lesson-checks.test.mjs | gates-return-failure |
| update-closing-line-regression | code | test/lesson-checks.test.mjs | update-completion-lines |
| windows-update-versioned-folders | code | test/lesson-checks.test.mjs | windows-versioned-runtime |
| money-account-ref-mismatch | code | test/lesson-checks.test.mjs | plaid-production-identities |
| powershell-stdin-single-line | code | test/lesson-checks.test.mjs | powershell-stdin |

Run all five, their positive controls, and the coverage check:

```sh
mkdir -p .lane-scratch/home .lane-scratch/tmp
HOME="$PWD/.lane-scratch/home" TMPDIR="$PWD/.lane-scratch/tmp" \
  BRAIN_NO_WRANGLER_LOGIN=1 \
  NODE_OPTIONS="--require $PWD/test/helpers/credential-helper-guard.cjs" \
  node --test test/lesson-checks.test.mjs
```

The same suite runs in `npm test`. To run one check, put
`--test-name-pattern=<Test name>` before the test file.

The gate check runs actual passing and failing child programs, proves the
failing child executed, and requires a failing exit status with and without
continue-on-failure. A mutated gate that returns zero is caught.

The update check runs the real update, migration and acceptance functions with
injected host and provider boundaries. Verified success needs one versioned
Done line followed by the complete restart block. The Windows completion
renderer needs its desktop restart line. Omitting or duplicating these lines
is caught. A check needing attention must keep its existing honest wording;
this rule does not label that outcome as having passed every check.

The Windows check exercises the local launcher cutover with an older first
install and a current versioned folder, using the version from package.json.
It checks every launcher and rejects a folder whose package reports a different
version. A module mutated to ignore versioned folders is caught. The website's
separate eligibility gate is outside this repository and still needs its own
page-updated Windows rehearsal.

The Plaid check uses opaque synthetic provider IDs and the real discovery,
assignment and promotion functions. It requires the ledger's provider ID and
the distinct public `acct_` reference, then reads both money tools and verifies
the exact posting total. A public-reference-only join and an unrealistic
public-reference ledger fixture are caught. No provider is contacted.

The PowerShell check captures the real native invocation before any host tool
runs. Its stdin program must be one complete line with a final confirmation
write. A multiline module mutation is caught. An inventory also rejects new
product `-Command -` call sites until they have an exercised check.
