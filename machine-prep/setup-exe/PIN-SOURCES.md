# Reviewed trust pins

Start at financialbrain.ai/install; allow about 2 hours, plus any account waits.

| Input | Current identity | Remaining host proof |
| --- | --- | --- |
| Node x64 MSI | 24.22.3; SHA-256 4a1ab5bdec5434bae58efae6c3e5077a011f6f1e76d2b47b7b10af043f7db545 | Fresh standard-user Ready and Windows approval/reboot behavior |
| Git x64 installer | 2.56.1; SHA-256 c330c72e10b408cc39994bfefdb63542b0d93d21699325c3e0bd874af8a5a559 | Explicit per-user directory; no unexpected elevation; both discovery locations |
| Claude bootstrap | Official vendor-current native installer | Verify vendor documentation and native model/default-permission support on the host |
| Client ZIP | financial-brain-0.4.36-ec6a1bc6b96e726f.zip; 8531686 bytes; SHA-256 ec6a1bc6b96e726fcc799292c71dde6e9298d7907ffc21229732e5680da67451 | Native fetch/readback and owner release decision |
| Setup executable | Not built or signed in this lane | Compile exact reviewed resource, sign, inspect publisher/signature, record new hash and bytes |

The supplied fresh-Windows result reported installation completed but Claude was signed out before tools; this revision opens interactive sign-in before the tools check. This lane did not independently contact those services or repeat the native run.

build-artifacts.py requires --google-client with a local Desktop-app file path. --allow-fixture is offline review only. Assert-SetupPins prevents compiling or running a fixture bundle. build.ps1 has no --release flag. The smoke script requires the newly signed executable hash and byte count as explicit parameters.

Claude auth status (exit 0 signed in, 1 signed out) and auth login are documented at https://code.claude.com/docs/en/cli-reference (checked 2026-11-28; page publication date not supplied). The sign-in command inherits the console and Setup waits, then checks status again.

The source archive/runtime identity, Google helper and readiness helper retain their original pins. No dependency was downloaded or installed here.
