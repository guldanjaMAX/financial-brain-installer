# Unsigned Windows visual CI

This S11 review build adds one dispatch-only workflow. It does not sign, publish, run the Brain CLI, connect an account, or install the product. All engine tests use synthetic fixtures and mocks. Windows CI results still need MAIN's review and the owner's publish decision.

## Copy into the installer repository

The visual root is `machine-prep/setup-exe/visual/`. Preserve the nested `source/setup-exe/`, `ui/`, `tests/` and `ci/` paths. The existing build resolves `ui/flow.json` two directories above its script. Flattening these paths breaks the build.

`ci/copy-map.json` is the exact allowlist, one source and destination per file. MAIN copies only that allowlist, plus the map itself to `machine-prep/setup-exe/visual/ci/copy-map.json` if desired. The workflow goes to `.github/workflows/visual-installer-ci.yml`. Do not copy this entire delivery over `machine-prep/setup-exe/`.

The map leaves the existing text installer's sources, build script, smoke script and workflows in place. In particular, neither `workflows/setup-exe-signing.yml` nor `workflows/setup-exe-smoke.yml` from this delivery is on the map. Those are inherited round 2 integration drafts, not replacements to apply in this round. `SCREENS/`, historical evidence, baselines and release helpers are also excluded. Reference PNGs are not CI proof.

MAIN first inspects the actual repository status and current instructions, then integrates the allowlist on an owner-approved branch. No repository or Git write was available in this lane. GitHub requires a dispatchable workflow to exist on the default branch before it can be run against another ref. MAIN owns that reviewed integration.

## Complete pins before the first green run

`webview2-sdk.lock.example.json` is the actual CI input despite its example suffix. Version `1.0.4370.26` and its exact official flat-container URL are fixed. Replace all PIN_ME values in MAIN's checkout after an approved fetch. Set `sha512` to NuGet catalog `packageHash`, in base64, whose `packageHashAlgorithm` must be SHA512 and whose package id/version must match. Keep the catalog leaf and package-size receipt for review. SHA-256 is computed independently from those same bytes. Fill all three DLL hashes after verifying the exact archive members and their Valid Microsoft Corporation signatures. Never copy a hash from a different version or infer it from a filename.

Until then `sdk-prepare.log` fails with `SDK_PIN_ME_REQUIRED` before any package request. Native fixture suites and text compatibility compilation still run. This deliberate failure is not a passing Windows build. See `WEBVIEW2-SDK.md` for the official sources and extraction paths.

The SDK is separate from the WebView2 Runtime. CI checks the runtime with the actual Core API. If the fresh runner lacks it, `ci/runtime-installer.lock.example.json` must contain MAIN's reviewed x64 Evergreen standalone installer: direct HTTPS Microsoft delivery URL, exact byte size and SHA-256. The accepted host is `msedge.sf.dl.delivery.mp.microsoft.com`, with `/filestreamingservice/files/` path, no credentials, query or fragment; transport permits only same-host HTTPS redirects. Obtain this direct URL through Microsoft's WebView2 download page. CI verifies Valid Microsoft Corporation Authenticode before `/silent /install`, waits with a timeout and requires the runtime API to succeed afterward. With no runtime and unfilled pins, it fails `CI_RUNTIME_PIN_ME_REQUIRED`. An already installed runtime requires no extra download or install. No bootstrapper or floating runtime download is executed.

## Dispatch and inspect

These commands are instructions for MAIN only. This lane did not contact GitHub or run them. Set the two local variables to the approved installer repository slug and the reviewed branch or commit:

```sh
INSTALLER_REPO='OWNER/INSTALLER_REPOSITORY'
REVIEWED_REF='REVIEWED_BRANCH_OR_COMMIT'
gh workflow run visual-installer-ci.yml --repo "$INSTALLER_REPO" --ref "$REVIEWED_REF"
gh run list --repo "$INSTALLER_REPO" --workflow visual-installer-ci.yml --limit 5
```

Choose the run whose `headSha` matches the reviewed commit. Use that exact numeric run id, never just the latest run:

```sh
RUN_ID='RUN_ID_FROM_THE_MATCHING_RUN'
gh run view "$RUN_ID" --repo "$INSTALLER_REPO" --json headSha,conclusion,url,jobs
gh run watch "$RUN_ID" --repo "$INSTALLER_REPO" --exit-status
gh run download "$RUN_ID" --repo "$INSTALLER_REPO" --dir ./visual-ci-review
```

The Actions job summary and `summary.md` contain the stage table; `summary.json` records source SHA, run id, actual PowerShell version and every stage status. PASS requires every one of the 15 required stage names exactly once, each PASS. Missing, duplicate, unknown, failed or skipped stages produce FAIL. Tests run in separate `powershell.exe` processes with a scratch HOME and `BRAIN_NO_WRANGLER_LOGIN=1`; no credential helper or Brain CLI is involved.

Compilation uses the x64 .NET Framework compiler already on the Windows runner: `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`. Missing compiler, parse error, absent package member, hash/signature failure, failed resource readback, unavailable runtime or render failure all stop a green verdict. The coordinator continues independent stages after a failure and preserves their logs. The workflow uploads artifacts with `always()` and no OIDC permission or secrets. A checkout/harness parse failure gets a FAIL summary instead of a false green.

## Expected artifact

`visual-installer-windows-<run-id>-<attempt>` contains:

- `summary.md`, `summary.json` and each stage's stdout/stderr logs.
- `visual-build/FinancialBrainSetup-<four-part-version>.exe`, explicitly unsigned, with `build-identity.json` containing its SHA-256, byte count, source SHA and run id. The companion text compatibility output is under `text-build/`.
- `sdk/sdk.nupkg` and the three Microsoft DLLs that passed both package preparation and compile-time signature/hash checks.
- `runtime-receipt.json` with the detected runtime version and whether CI installed it. A downloaded runtime installer is retained only when it was needed.
- `screens/`: exactly 132 PNGs, all 33 catalogue screens at 1280x800, 1366x768, 1920x1080 and 390x844, plus `render-receipt.json` from the real WebView2 host. The native suite verifies PNG signatures/dimensions, screen coverage, varied hashes, and above-fold primary action/headline measurements. Partial images are preserved on failure and never called complete.
- `fallback/fallback-receipt.json`: reached runtime-missing branch once, real PowerShell child once, child exit sentinel 37, zero engine starts and one text fallback. This is a fixture-only `--test-text-fallback` launcher mode, not an environment override that can affect normal installs. A successful real-runtime capture of the same candidate is its green control.

Capture mode and fallback probe mode are parsed before updater/elevation/fallback decisions and never enter product setup. The fallback probe changes only a fresh private extraction's script to a fixed harmless child. Normal fallback still uses the original embedded setup bytes. Native tests also check bad arguments and reused output directories.

## Signing and remaining host gates

This workflow contains no signing. Keep `setup-exe-signing.yml` and its protected environment unchanged for this first CI run. After the exact source has a complete green Windows run and MAIN has reviewed the screenshots, apply the additive candidate `ci/setup-exe-signing-extension.patch` to the original text signing workflow only if its baseline still matches. The patch adds an opt-in visual build, runs all visual CI gates again in that same protected job, then adds a separate signing and verification/upload step for the exact visual EXE. Existing text steps stay unchanged. Do not sign the SDK DLLs with the product certificate. The patch is excluded from the CI copy map and must not be applied before visual CI passes. It is a zero-context unified patch against SHA-256 `283abf670373b262e9258252f07a1eb5643c526f8e389651af3b2a29ada8b11e`; require that baseline before a dry-run with `patch --dry-run -p1 -i <patch-file>`. Rebase manually if it differs.

The original thirteen-stage signed-candidate/product smoke is preserved byte-for-byte from round 2. It is a separate gate and requires a signed executable plus the reviewed product kit and live tool downloads. It is not silently replaced by the 15 CI stages or run with an unsigned candidate. MAIN must run that existing workflow and require all thirteen stages after signing.

MAIN still checks the native suite counts, screenshots at every width, keyboard/Narrator/200% scaling, below-fold content, normal standard-user missing-runtime fallback, real updater trust/relaunch and actual private sign-in handoffs. The embedded product panel remains explanatory; pending product screens remain fixtures. No owner-answer generation or confidence scoring changed. The five-part answer guide remains figure/period, coverage, missing or duplicate amounts, estimates with reasons, and how to check. A refusal or a wrong figure at High remains a release blocker.
