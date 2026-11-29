# MAIN host checks required before release

Offline lane material is not release evidence. No browser, Windows process, sign-in, real Brain, signer or account was started in this lane. Native tools are absent on this Mac. No dependency installation is requested or attempted here.

For the integrated repository, `CI-RUN.md` is the current source of commands and counts. The embedded engine is the live text Setup, guarded against drift at build and readback. Route A signs and smokes the visual EXE in one workflow run. The catalogue has 36 screens, 22 live engine screens and 14 pending product screens. Sections labeled by earlier rounds below retain historical context, not evidence for this integration.

## Windows PowerShell 5.1 offline gate

Use a disposable Windows workspace, a scratch HOME, `BRAIN_NO_WRANGLER_LOGIN=1`, fixture-only keys, and an injected launchctl if any broader CLI fixture requires it. These new native tests do not invoke the Brain CLI or a credential helper. Run each in its own PowerShell process because tests install mocks and process-local environment variables. From the installer repository root, use `machine-prep/setup-exe/visual` as the working directory for the relative commands below.

```powershell
Set-Location machine-prep/setup-exe/visual
$env:BRAIN_NO_WRANGLER_LOGIN='1'
$env:HOME=Join-Path $PWD 'home-native-rerun'
New-Item -ItemType Directory -Path $env:HOME -Force | Out-Null
powershell.exe -NoProfile -File tests/parser-self-test.ps1 -Root $PWD
if ($LASTEXITCODE -ne 0) { throw 'PARSER_RED' }
powershell.exe -NoProfile -File tests/signed-candidate-policy-self-test.ps1 -Root $PWD
if ($LASTEXITCODE -ne 0) { throw 'SIGNED_POLICY_RED' }
powershell.exe -NoProfile -File tests/protocol-self-test.ps1 -Root $PWD
if ($LASTEXITCODE -ne 0) { throw 'PROTOCOL_RED' }
powershell.exe -NoProfile -File tests/update-self-test.ps1 -Root $PWD
if ($LASTEXITCODE -ne 0) { throw 'UPDATE_RED' }
powershell.exe -NoProfile -File tests/engine-visual-self-test.ps1 -Root $PWD
if ($LASTEXITCODE -ne 0) { throw 'ENGINE_VISUAL_RED' }
powershell.exe -NoProfile -File tests/sdk-self-test.ps1 -Root $PWD
if ($LASTEXITCODE -ne 0) { throw 'SDK_TRUST_RED' }
powershell.exe -NoProfile -File source/setup-exe/self-test.ps1
if ($LASTEXITCODE -ne 0) { throw 'ORIGINAL_SELF_TEST_RED' }
```

The protocol test parses the changed PowerShell files and exercises real JSONL emission, every engine screen, all 23 storyboard fixtures, rejection of unsupported completion with an emission counter and a green control, cancel/continue correlation and stale replies. The visual engine test invokes real `Invoke-Setup` and `Confirm-WindowsReady` with all external stages mocked, requiring reached consent/Ready decisions, a successful handoff, and cancellation before side effects. The update test replaces transport, OS signature and process creation while exercising the real update decision: newer valid, same/older, offline, bad size/hash/signature/publisher/timestamp/version, launch failure and invalid pointers. These suites are WRITTEN, NOT RUN here. Their passing counts must come from the native run, not a source-count estimate.

## Compile and inspect before running

Follow `WEBVIEW2-SDK.md` to supply the reviewed Microsoft.Web.WebView2 1.0.4370.26 lock and its three matching DLLs. Replace every PIN_ME only after MAIN fetches and hashes the official package. Preparation and build each require valid Microsoft signatures for all three DLLs. Do not fetch an unpinned SDK. Run `source/setup-exe/build.ps1` with a fresh `-Destination`, `-WebViewSdk` and `-DependencyPins`. Build on Windows x64 with .NET Framework 4.6.2 or later. The compiled host and SDK DLLs are embedded in the launcher; only the installed Evergreen runtime is required on the owner machine. The build runs independent allowlist/checksum and source-byte readback. Require all eleven visual bundle entries, the separate embedded setup script and generated four-part file version to match. Also exercise `-TextOnly` as a separate compatibility build; never label that output a visual installer.

## What MAIN must check

1. Render all 36 defined screens at 1280x800, 1366x768, 1920x1080 and 390x844 on an approved browser host: 144 expected images. Use an already approved Playwright browser, never system Chrome from this lane. Honor MAC-QUIET before node. `tests/render-states.cjs --host-render` requires MAIN's host context and an existing Playwright installation. It does not download a browser. The actual command is `node tests/render-states.cjs --host-render`. Verify each screen manually against the approved mockup, all visible text at least 16 px, actions at least 48 px, no horizontal overflow, keyboard focus, Narrator, 200% scaling, forced colors and reduced motion. Inspect action placement at 1280x800 rather than assuming that a full-page screenshot proves above-fold layout. The lane's `SCREENS` directory contains no PNGs.
2. Start the compiled visual launcher as a standard user. Require a responsive, real window, no unexpected remote UI requests, local-only resources, safe origin checks, denied external navigation/popups/downloads, and no private text in the bridge. Do not treat an EXE exit code as proof of a window.
3. With WebView2 absent, require today's original console flow, its same gates and a single engine. Test initialization failure, page script failure, and a startup delay beyond the pre-engine timeout. With a live engine, closing/failing the UI must never silently start a second install or kill the product process.
4. Run the current engine's missing/present Node/Git/Claude branches, reboot boundary, Ready/decline/Windows administrator prompt, failed signature/download, Claude signed-out/login/recheck, plan stop, all product consent gates and source limits. The new visual Ready screen is followed by the original Ready dialog and then Windows. The owner handles every private screen. No remote-control click of administrator prompts is possible.
5. Confirm that product prompts stay readable in the original console. The in-window product panel currently gives instructions; it does NOT embed or mirror the interactive terminal. An actual embedded terminal needs a separate proven Windows implementation. Do not capture arbitrary stdout to simulate it: private links, codes and account details occur there.
6. Use a controlled update pointer/transport fixture with signed test candidates to verify Windows trust, wrong signer, invalid/tampered/unsigned candidates, absent timestamp, same/older version, offline and launch failure. Verify the executable read lock permits image loading on Windows and the new process opens correctly with `--skip-update`. No candidate is trusted just because the pointer or a mocked test says so. Test real network paths only in an owner-authorized host run.
7. Rehearse the release driver using approved disposable branches, complete baseline inputs and all host gate wrappers. First integrate the workflow input changes on default, supply the reviewed SDK lock and set the approved site repository variable. Confirm exact source-SHA/run correlation, non-skipped signing, signed bytes/hash/publisher/timestamp, ZIP pins, missing/red site checks stop, no unrelated staged files, immutable downloads, draft PR only, and the original thirteen smoke stages plus embedded UI checksum assertion. Cross-repository ZIP access must be proved; network failures stop the release.
8. Before publish, supply the missing product events, prove the 14 pending product states and the first-answer acceptance checks, validate the planning estimate with measured setup time, verify the approved trust claims, and record the owner's decision. The supplied kit explicitly excludes banks. Nothing in this delivery changes Brain answers, canonical answer guidance, confidence computation or source ingestion behavior.

## Historical local checks from earlier standalone rounds

The own renderer suite passes 43/43. The offline integrity/release suite passes 14/14. The release dry-run and zsh parse pass. Node syntax checks (four files, including the standalone preview data) and file privacy scans are recorded in the report. These results do not replace any Windows, screenshot or end-to-end release gate.

## Round 2 native CapturePreview gate

This gate is WRITTEN, NOT RUN. Use the exact candidate EXE after compilation/readback and signing. Run on an approved Windows desktop with WebView2 Runtime already available. Nothing in this lane installs the runtime. Use a fresh absolute output directory. The automated fresh-Windows workflow includes the same test with a ten-minute step limit.

```powershell
powershell.exe -NoProfile -File tests/render-mode-self-test.ps1 -Root $PWD -Exe C:\review\FinancialBrainSetup-0.4.36.2.exe -Output C:\review\fresh-windows-screens
if ($LASTEXITCODE -ne 0) { throw 'WEBVIEW_CAPTURE_RED' }
```

Expect 144 PNGs and `render-receipt.json`, mode `webview2-capture-preview`, exact Setup version, 36 screen ids at four actual viewport sizes, zero engine-start and text-fallback attempts. The native test checks real PNG signatures and dimensions, nonuniform screenshots, fresh-output enforcement and argument errors with a valid capture control. The receipt is written only after every capture succeeds. An early failure preserves partial PNGs and returns 2. Test mode never enters the updater or normal setup, including under an elevated CI runner.

The capture also rejects an out-of-viewport primary action at heights of at least 768, or an out-of-viewport headline, with `RENDER_LAYOUT_INVALID`. Each receipt records `primaryBottom`, `primaryInViewport` and `headlineInViewport`.

Before capture, the page acknowledges the specific id, sequence and screen after fonts and two animation frames. Fourteen pending product screens stay fixture-only. The Windows capture is viewport-sized and may require scrolling to inspect long panels; the existing browser harness remains the full-page, below-fold host check. At 200% scaling, require the separate accessibility review; the automated dimensions gate deliberately stops if Windows cannot provide the requested viewport.

Additional MAIN checks:

- Run `tests/r2-self-test.cjs` and `tests/host-script-self-test.cjs` on the approved host, each with a scratch HOME and MAC-QUIET wait if on this Mac. These are browser-free.
- Run the extended protocol and engine suites. They require all five engine stages before launcher completion and all eight stages before full ready and prove that child-process success alone cannot complete the stage list. Run `sdk-self-test.ps1` in a separate process. Its seven mock decisions exercise real SDK hash/trust policy, including wrong publisher and untrusted signatures. These counts must come from the native run.
- Confirm the closed Installer details disclosure, gentle product panel, exact badges, current step, event-updated estimates and private sign-in handoffs at all widths. Confirm the live product questions still appear in the original setup window; this round retains the embedded explanatory text panel and does not host a terminal.
- Confirm normal missing-runtime fallback, updater trust/relaunch and all original native approvals. Capture-mode guards must not disable those normal-launch checks.
- Rehearse the complete release driver and new workflow upload. Verify all three SDK signatures in the Windows preparation/build log and the separate timestamped EXE signature/readback. This remains an unpublished integration draft.

## Round 3 standalone Windows CI

`CI-RUN.md` supersedes the inherited workflow integration instructions for this round. `ci/copy-map.json` now uses repository-relative paths. The integrated visual workflow runs on relevant pushes to main and supports dispatch. The signing workflow adds route A; text signing steps and standalone text smoke are unchanged. This lane did not compile or run Windows.

The coordinator `ci/run-windows-ci.ps1` runs the original native suite and every supplied native visual suite in separate Windows PowerShell 5.1 processes. It parses all included PowerShell, builds both text compatibility and visual variants using Framework64 csc.exe, verifies embedded sources, captures all 144 real WebView2 PNGs, then tests the shared missing-runtime fallback with a fixed harmless PowerShell child. `ci-policy-self-test.ps1` proves missing/duplicate/unknown/failed/skipped stages cannot pass. `package-lock-self-test.ps1` proves placeholder and SHA-512 decisions with green controls. No native passing count is claimed until CI runs.

Complete the exact SDK lock, including NuGet's base64 SHA-512, before expecting green. If the runner lacks a Runtime, supply the separate pinned Microsoft x64 standalone installer described in `CI-RUN.md`. Unfilled pins produce explicit FAIL diagnostics. No signing or product installation occurs in the new workflow; an optional Runtime install affects only the disposable Windows runner.

An earlier standalone delivery contained fifteen inherited PNGs in two reference subdirectories; those PNGs are not evidence for this integration. Their copy-time hashes are recorded; their provenance is not a substitute for the new workflow's real host receipt. None is included by the CI copy map. The older statement above that SCREENS contains no PNGs is stale. The browser harness remains a MAIN-only below-fold/accessibility check, and must never be launched by this Mac lane.

The original thirteen-stage signed-candidate smoke remains an unrun host gate. Its script is unchanged from round 2, and the offline stage/pin preservation check still applies. Do not feed this unsigned CI executable to a signed-candidate smoke or call the CI stage count product-smoke evidence.
