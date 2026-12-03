# Reviewed trust pins

Start at financialbrain.ai/install; allow about 2 hours, plus any account waits.

| Input | Current identity | Remaining host proof |
| --- | --- | --- |
| Node x64 MSI | 24.22.3; SHA-256 4a1ab5bdec5434bae58efae6c3e5077a011f6f1e76d2b47b7b10af043f7db545 | Fresh standard-user Ready and Windows approval/reboot behavior |
| Claude bootstrap | Official vendor-current native installer | Verify vendor documentation and native model/default-permission support on the host |
| Integrated runtime candidate | brain-installer-0.4.36-integ2-1203.tgz; 8603023 bytes; SHA-256 47415a02f696bc33f6abf934f539471abdfbe600ccf0ff3b1c74a464b475ca69 | Local npm pack only; source/CI identity and Windows proof pending |
| Client ZIP | PENDING rebuild containing the integrated runtime under the canonical name brain-installer-0.4.36.tgz | Regenerate identity, start.ps1 pins, SHA256SUMS, ZIP and Setup ZIP pins before building |
| Setup executable | Not built or signed in this lane | Compile exact reviewed resource, sign, inspect publisher/signature, record new hash and bytes |

The supplied fresh-Windows result reported installation completed but Claude was signed out before tools; this revision opens interactive sign-in before the tools check. This lane did not independently contact those services or repeat the native run.

build-artifacts.py requires --google-client with a local Desktop-app file path. --allow-fixture is offline review only. Assert-SetupPins prevents compiling or running a fixture bundle. build.ps1 has no --release flag. The smoke script requires the newly signed executable hash and byte count as explicit parameters.

Claude auth status (exit 0 signed in, 1 signed out) and auth login are documented at https://code.claude.com/docs/en/cli-reference (checked 2026-11-28; page publication date not supplied). The sign-in command inherits the console and Setup waits, then checks status again.

The active BundleUrl/BundleSha256/BundleBytes in setup.ps1 still describe the previous financial-brain-0.4.36-ee7d7dd143aabe90.zip (8631785 bytes, SHA-256 ee7d7dd143aabe90ae0a75004c3249e78705e9ac1940aa3b9cf42502cb251db6). That ZIP was not supplied. Its runtime cannot satisfy the new enforced RuntimePackageSha256/RuntimePackageBytes pins. This source must not be shipped until MAIN rebuilds and repins the client ZIP. The old ddb260 documentation row did not match the supplied executable source and has been corrected.

runtime-package-pin.json records the candidate archive and computed runtime payload identity. It deliberately has no source_sha and release_ready is false; it is not a CI runtime identity receipt. Keep the installed kit filename brain-installer-0.4.36.tgz and package version 0.4.36. The artifact filename and package.json buildTag identify this local build.

After MAIN changes the ZIP pins, copy setup.ps1 byte for byte to visual/source/setup-exe/engine/setup.ps1, refresh engine-hooks.json's setup.ps1 hash and both setup-exe-smoke.ps1 source hashes, and refresh both engine-exit test line inventories. Regenerate the TEST overlay with make-test-bundle.mjs; it now requires nine hooks, including two separate TEST runtime archive pins. See INTEGRATION-NOTES.md. No dependency was downloaded or installed here.
