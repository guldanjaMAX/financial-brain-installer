# TEST owner journey continuation

This is source for the Windows TEST twin, not a completed live journey receipt or release approval.
The normal owner bundle, owner UI, engine, runtime and answer implementation are unchanged.
Without the explicit continuation opt-in, the existing TEST autopilot still stops at the first answer.

## Runner contract

Build with the existing `build.ps1 -TestBuild -TestOverlay <verified overlay>` route, after completing
INTEG2's owner ZIP/runtime repinning and release checks. The new native source and three page/helper
scripts are included only under `SETUP_TEST` / `-TestBuild`. Bundle readback includes those scripts.
The owner executable contains none of the continuation entry points or environment identifiers.

Invoke the existing `--test-autopilot <private once file> <fresh result file>` entry point as a
standard user. Preserve its protected one-shot directory, DACL, single-use file and paired TEST ZIP
requirements. The runner supplies these values to that TEST child at execution time:

| Environment identifier | Value/meaning |
| --- | --- |
| `BRAIN_SETUP_TEST_CONTINUE` | Exactly `owner-journey-v1` |
| `BRAIN_SETUP_TEST_PLAID_CLIENT_ID` | Sandbox client ID, transient process environment only |
| `BRAIN_SETUP_TEST_PLAID_SECRET` | Sandbox secret, transient process environment only |
| `BRAIN_SETUP_TEST_PLAID_RETURN_REGISTERED` | `1` only after the runner has verified the test Brain's bank return address is registered |

Never put actual values in files, argv, commands, captures or logs. The native host removes the three
Plaid inputs from its environment before creating engine children, retains the keys in memory and
fills the ordinary key boxes over the private TEST page bridge. Setup's existing save action clears
the boxes and uses its existing protected bank-key path. The robot channel never records these fields.
Native stops and receipt writes use fixed codes and a closed, scalar-only receipt vocabulary.

Use a fresh synthetic Brain with no existing bank connection. A mismatched account, slug, installed
manifest hostname, production bank configuration, unknown source or ambiguous owner assignment stops
the run. Do not relabel an existing owner Brain as TEST. The compile-time boundary and consumed
one-shot remain mandatory; an ambient continuation variable cannot enable the owner executable.

## Journey and receipt

1. The ordinary folder button selects a fresh synthetic folder via Setup's native FolderSelection
   validation and result message. Review chooses that folder; folder include and the production
   `source.review` prompt for `sourceId: folder` are approved through their leased UI buttons.
2. Passkey choice/start open the real installer enrollment page in a separate TEST WebView2 with an
   in-memory CDP virtual authenticator. The real page's two Continue/Test sign-in clicks register,
   verify, test sign-in and sign out. No session, OAuth code or bearer is fabricated. This does not
   prove physical Windows Hello, biometric or device PIN behavior.
3. The visible, bound five-part first answer is checked and confirmed through `matched`. The native
   broker records acceptance. The driver reaches Finish, opens bank setup, fills Sandbox key boxes,
   saves, returns and clicks the existing `finish-start` button. There is no literal Finish button.
4. In the same origin-bound TEST WebView, the probe signs in with that real test passkey, verifies the
   owner principal, registers a librarian client, makes the owner's OAuth consent decision, validates
   state and exchanges an S256 PKCE code. It checks unauthenticated MCP rejection, then calls MCP
   tools/list, search and brain_money_overview with the issued bearer. A transport-successful but
   unavailable money overview fails. Empty Sandbox-excluded money accounts are permitted by product.
5. The bank probe creates the normal owner Link session, obtains a Sandbox public token from the
   fixed Plaid Sandbox endpoint, exchanges it through the Brain's owner bank endpoint and assigns
   the discovered accounts to the one synthetic owner. It waits for healthy, current, complete
   ledger history with nonzero transaction counts. Plaid Link's UI is explicitly NOT TESTED.
6. The installed runtime's real daily status must report an enabled, verified, usable native
   definition, exact selected folder and future next run. Every connected source is recorded:
   daily-task sources use the native next run; bank_feed uses its observed worker reconciliation
   next due time. Other scheduler owners need their own implementation/readback and fail here.
7. Search must first return no marker hits. Only then is a new synthetic invoice file created with
   CreateNew in the identity-revalidated chosen folder. The ordinary `brain daily run` path checks
   it; no direct ingest, schedule enable or repair is used. Polling search plus fetch must recover
   that exact marker and amount. This proves the daily source path, not a timer firing unattended.
8. One document question about the synthetic invoice and one money question about a dated, observed
   Sandbox transaction row go to the real owner answer endpoint. Each must carry the five parts,
   a resolved numbered citation, the exact observed minor-unit amount, no visible confidence and
   all reported missing evidence below internal 100. No answer or internal score is stored in the
   journey receipt. This focused check is not the full wrong-high/refusal answer evaluator.

The fresh result file has `schema: 1`, `kind: setup-test-owner-journey`, `mode: LIVE_TEST`, `pass`,
`firstAnswerMatched`, `finishReached`, and separate bank/daily/folder/connector/moneyAnswer/
documentAnswer statuses. PASS requires all six observed statuses, native matched acceptance and
Finish. Native pre-probe stops use `stoppedReason` with unobserved steps NOT TESTED. The receipt
always marks `connector.claudeAiAddConnector: NOT TESTED`; no claude.ai interaction is automated.
The continuation's total host deadline is 200 minutes and its owner probe deadline is 110 minutes;
ordinary first-answer mode retains its existing 100-minute deadline.

The fleet runner must select this journey receipt contract instead of interpreting it as the legacy
first-answer-only `matched: false` receipt. It must keep captures/logging paused while secret fields
are present, scrub the child environment on teardown and preserve its usual one-shot cleanup.

The TEST native action `answer-lead-evidence` writes two independent, bounded sidecars next to
the protected result file: `<result-file>.answer-lead-document.json` and
`<result-file>.answer-lead-money.json`. Collect those exact sibling paths into the existing fleet
ZIP. They are outside the watched ingest folder and are never fields of the journey receipt.
The collector is external to this repository; updating this host action alone does not prove
that a fleet ZIP contains them. Retain the files for failed answer stages too.

Each sidecar contains the closed route (`document`, `ledger`, `bank_handoff`, or `unknown`),
a redacted projection of the first substantive line, and at most 128 section/minor-unit/origin
entries. `target` identifies the requested synthetic record, not proof of the requested field.
`synthetic-context` requires an independently fetched quotation bound either to this run's
native marker document or to the current fresh Sandbox account's generated bank activity ID.
Unknown-origin values are null with origin `unverified`; source titles and arbitrary prose are
always redacted. No question, identifier, raw answer or internal assessment is stored.
An HTTP answer failure records `[unavailable]`. A failed diagnostic write cannot replace an
already reached answer-quality failure; an otherwise passing stage requires a successful write.

## Checks

### Engine-exit stops

The native TEST host preserves `recover:engine-exited:at:<step>` and adds a closed
`engineStop` object to both first-answer and owner-journey stop receipts. Its `reason`
is `engine-exit-code-zero`, `-nonzero`, `-crash`, `-killed`, `-oom`, or `-unavailable`
(each shorthand has the full `engine-exit-code` prefix). These are Windows exit-code
classes, not proof of an underlying cause. Generic code 137 remains nonzero. Unobserved
exit status is unavailable, never zero. `window` is `window-lost-seen` or
`window-lost-not-seen`; `process` is `process-failed-seen` or `process-failed-not-seen`.
These signals describe events observed before the receipt snapshot, not Windows Event Log
queries. All diagnostic values satisfy the letters-and-dashes reason grammar.

Collect the exact sibling `<result-file>.engine-exit.json` with the result, including on
failed runs. It is written with CreateNew in the protected result directory, outside the
watched folder, once only. It contains at most 40 terminal lines, each bounded to 256 input
characters. Only fixed engine stages and known diagnostic error codes survive redaction;
all other lines become `[engine output redacted]`. Paths, script line numbers, arbitrary
prose and credentials are never retained. `truncated` records dropped or oversized lines.
The snapshot includes a partial final line and only terminal bytes already observed when
recovery starts; it does not wait for a live or blocked drain thread. Empty logs are explicit
empty arrays. `engineStop.log` is `engine-log-written` or `engine-log-write-failed`; a failed
diagnostic write cannot replace the original recovery stop. The external fleet collector
must collect this sibling explicitly. This change does not prove ZIP collection or explain
past receipts which did not capture this evidence.

`visual/tests/engine-stop-1203.test.cjs` checks the mapping table and host wiring offline.
`visual/tests/engine-stop-1203-native.ps1 -Root <visual-root> -Output <fresh-scratch>`
compiles and exercises the actual TEST receipt/writer source with synthetic data, including
ring and line bounds, concurrent capture, redaction, both receipt modes, closed fields,
single-write behavior and write failure. It also runs the real ConPTY engine adapter against
its own synthetic child to prove terminal forwarding and exit capture before the original
callback. It opens no browser or endpoint. Both are wired
into the Windows engine test chain. MAIN must run the native probe and compiled owner/TEST
build comparison; source projection alone does not establish executable byte parity.

`visual/tests/testcont1203.test.cjs` runs without endpoints, credential stores or a browser. It loads
the real driver and TEST scripts, checks mocked transport/observations, rejection decision counters,
PKCE/state, exact figures/citations, native source boundaries, packaging and 49 pinned owner input
hashes from the supplied combined source. Tests must use a lane-local scratch HOME and
`BRAIN_NO_WRANGLER_LOGIN=1`. These tests prove no live steps. MAIN must compile/read back owner and
TEST executables and run the actual Windows journey and desktop/mobile visual checks before READY.
