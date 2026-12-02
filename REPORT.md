READY
IN partner/INTEGRATE-0436-QCURS-1129 (all of QCURS), the S2T test fixes and partner/FIX-UPDATE-D1-BUSY-RETRY-1129 (S10 retries the final D1 version write and readback after busy responses and carries S12 and S1-S3 forward) | LATE none | DROPPED none
tests=762/773 mutants_killed=10/10

- `scripts/run-test-chain.mjs:31,647` registers the owner self-check test in both lists. Inventory went 4/5 to 5/5 and the registered self-check suite passed 14/14.
- `test/fix-0419-partner-r1.test.mjs:798` supplies self-check and HTTP imports to the isolated fixture. The suite went 20/25 to 25/25, including nine mutant kills.
- `brain.mjs:7993` retries the final D1 version assignment and readback after 5, 15 and 30 seconds and revalidates the target before retrying. `test/healthy-schema22-update-rehearsal.test.mjs:280` scored 27/32 with unfixed QCURS source and with the retry-removal mutant, then 32/32 restored with real SQLite migrations.
- Upgrade verification 254/254 and frontend 333/333. Syntax, diff and package privacy checks passed. The pack matched all 1,009 QCURS paths and the clean Windows executable started at 0.4.36. Offline audit reported zero advisories. Online installs reported four high root advisories and two high and two moderate frontend advisories.

## Failures

- The authorized chain passed 761/773 initially and 762/773 after the QuickBooks OAuth fixture passed an isolated replay. The 11 remaining failures match QCURS, including four owner-workspace assertions reproduced on an untouched archive of the exact base.
- Pre-existing suites were lifecycle lock fallback, Windows harness boundaries, folder removal, private update, pending update refusal, owner workspace, error journaling, scanned evidence, bank transition, setup output and public setup output.
- The last 40 lines per failed command are in `%TEMP%/qcurs2-proof/failure-tails.txt`. Exact assertion matches and replay results are in `%TEMP%/qcurs2-proof/comparison.json`.

## What MAIN must check

- Rehearse the update from 0.4.34 on authorized Pro test Brains on Mac and Windows. Verify exact version readback after transient D1 busy replies and the recovery bookmark after persistent busy replies. Check the healthy owner summary and the installer review note on a deliberately broken money check before the founder-to-partner beta ring.
- Carry forward QCURS field gates for help delivery and fallback, settings, passkeys, staged cloud, morning connector results, owner notes and store freshness.
- Run the six platform and Node CI jobs, including the three Git-writing suites excluded locally (`admin-key-rotation`, `field-prepare` and `full-history-privacy`).

LANE INTEGRATE-0436-QCURS2-1129: READY
