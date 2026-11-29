READY
IN partner/INTEGRATE-0436-S2T-1129 (all of S2T) and partner/FIX-UPDATE-D1-BUSY-RETRY-1129 (recover from D1 overload during update version commit or readback) | LATE none | DROPPED none
tests=754/766 mutants_killed=10/10

- S10 AMBER. The retry protects delivery of S4 through S9 on the Windows and Mac owner updates.
- `brain.mjs:7968` retries the D1 version commit and readback after 5, 15 and 30 seconds on busy replies, revalidates the target, and preserves the recovery bookmark if retries run out.
- `test/healthy-schema22-update-rehearsal.test.mjs:280` passed 27/32 before the fix, 32/32 with it, and 27/32 with retry removed. The retry was restored. The nine S2T mutation checks also passed. Upgrade verification passed 254/254 and frontend passed 321/321.
- Detached S2T base matched. Syntax and diff checks passed. Pack inventory matched all 998 S2T paths and the clean tarball install started `brain` at 0.4.36. Offline audit returned zero advisories. Online dependency installs reported four high root advisories and two high and two moderate frontend advisories.

## Failures

- The authorized Windows Node 24 test graph passed 752/766 initially and 754/766 after default-cache replays of package privacy and bundle verification. All 12 remaining failures match the S2T baseline by command and failed assertion and appear in KNOWN-FAILURES.json.
- The 12 commands and their last 40 lines are in `%TEMP%/integrate-s4-0436-proof/failure-tails.txt`. The assertion comparison is in `comparison.json`, and the initial packaging failure tails are in `package-replay-initial-tails.txt` in the same folder.

## What MAIN must check

- Rehearse the update from 0.4.34 on authorized Windows and Pro Mac test Brains. Check recorded version and exact scheduler restoration after recovery from a busy reply. On a deliberately persistent busy reply, check the recovery bookmark and paused import state. Verify the healthy and deliberately broken owner self-check paths from S2T.
- Run all six CI jobs on Windows, macOS and Linux with Node 22 and 24, including the three Git-writing suites excluded here under the lane authorization. They are `admin-key-rotation`, `field-prepare` and `full-history-privacy`. Carry forward the S2T live help-intake, Windows scheduler and connector, owner-notes and store-freshness gates.

LANE INTEGRATE-0436-S4-1129: READY
