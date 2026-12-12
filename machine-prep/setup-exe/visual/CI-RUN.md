# Visual real-engine review CI

This is an offline S11 integration candidate. No signing, publishing, account operation or release acceptance occurred in the lane. All runtime and test paths are relative to the installer repository. The integration report and MAIN handoff are separate review artifacts.

`ci/copy-map.json` inventories repository-relative source and destination paths. `visual-installer-ci.yml` runs on relevant pushes to main and supports manual dispatch. Route A in `setup-exe-signing.yml` signs and smokes the visual variant in one run on separate Windows runners. Its default remains text. The text signing job differs only by its variant selector; its steps, signing options, text sources and standalone smoke workflow are unchanged.

Run the five offline Node suites (`real-path`, `ui`, `r2`, `r5`, `host-script`), `tests/integration-self-test.cjs`, and `python3 tests/route-a-self-test.py` before the Windows coordinator. The Python check needs PyYAML. The real-path suite reads the live `machine-prep/setup-exe/setup.ps1` plus the numbered-source fixtures under `tests/fixtures/engine/`. Their hashes must match `source/setup-exe/engine-hooks.json`. No sibling workspace or installed Brain is read. The frozen hash receipt `tests/fixtures/text-regression.json` proves text signing/source/smoke parity against the supplied baseline.

On Windows PowerShell 5.1, run `tests/engine-visual-self-test.ps1 -Root <visual-root>` first. Its existing stage includes the five-decision `tests/engine-source-self-test.ps1` drift probe and `tests/real-engine-self-test.ps1`. Both use synthetic files and in-process doubles, with scratch HOME, an injected launchctl path and a fixture admin-key file. No real CLI, sign-in or browser is involved in those suites. The native suite compiles the actual observed engine and walks numbered stages 2 through 4 with the real picker and native consent boundaries doubled. Also run `tests/signed-candidate-policy-self-test.ps1 -Root <visual-root>` and require all 51 native decisions.

Then MAIN runs the existing coordinator with a fresh output path:

```powershell
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File <visual-root>\ci\run-windows-ci.ps1 -Root <visual-root> -Output <fresh-output> -OwnerKitZip <reviewed-owner-zip>
```

The 16 required stages include every original stage plus `zero-prework-native`, which compiles the real helper service with injected Windows Hello and page-launch doubles. Native parser coverage now recurses into the engine snapshots. Independent resource readback requires 15 bundle entries, including the unchanged setup engine and the sidecar adapter. A complete render is 36 screens at four widths, exactly 144 PNGs. Fallback proof requires that complete capture of the same candidate first; count is derived from the actual catalogue, with nonuniform PNG and layout checks retained.

Also run `tests/zero-prework-self-test.cjs`, `tests/solo-forms-self-test.cjs` and `tests/ui-self-test.cjs` for the helper page and its original approvals. MAIN must inspect the new helper panels on the real typed-prompt path at desktop and mobile widths. Existing progress-only screenshot fixtures do not contain the new native helper offers.

The embedded engine is byte-identical to the live text Setup and retains its public 0.4.36 bundle pin, byte length and `BundleIsFixture = false`. The fixture rejection branch remains present. Build and independent readback reject a changed embedded copy or stale observer pin. The build stages the live repository file for both the legacy resource and visual bundle. Git attributes preserve the pinned live and embedded bytes on Windows. Fixture source belongs under `tests/fixtures`, never in the runtime copy. The SDK lock is already populated; runtime download placeholders are used only when the runner has no installed WebView2 Runtime. Missing or invalid dependency pins remain failures.

MAIN inspects the 144 native screenshots, keyboard operation and 200% scaling, then rehearses the actual private account handoffs with the exact candidate. Check welcome and native preparation consent, one folder or explicit no-folder approval, Cloudflare readiness and actual sign-in, create, first-check wait and timeout, Google, Claude, final five-stage completion, and the saved/opened help note for stops. The detailed account/plan, bank, record-loading and reconnect screens remain pending product hooks. No all-records-ready claim is enabled.

The route-A signed-candidate smoke requires six visual stages plus the existing thirteen product stages. Its product smoke uses the embedded live text engine for source identity and strict resource byte comparison. The separate text variant and text smoke retain their existing behavior. If visual smoke fails, rerun all workflow jobs so signing run/attempt and the selected artifact still match. The owner's publish decision remains separate. Nothing here is release evidence.
