# Reviewed trust pins

Start at financialbrain.ai/install; allow about 2 hours, plus any account waits.

| Input | Current identity | Remaining host proof |
| --- | --- | --- |
| Node x64 MSI | 24.22.3; SHA-256 4a1ab5bdec5434bae58efae6c3e5077a011f6f1e76d2b47b7b10af043f7db545 | Fresh standard-user Ready and Windows approval/reboot behavior |
| Git x64 installer | 2.56.1; SHA-256 c330c72e10b408cc39994bfefdb63542b0d93d21699325c3e0bd874af8a5a559 | Explicit per-user directory; no unexpected elevation; both discovery locations |
| Claude bootstrap | Official vendor-current native installer | Verify vendor documentation and native model/default-permission support on the host |
| Client ZIP | financial-brain-0.4.36-ec0761299305ff9f.zip; 8528933 bytes; SHA-256 ec0761299305ff9fac34f4c175317b9f05bcc0b9b5f53420c39f846ba472c0c6 | Native fetch/readback and owner release decision |
| Setup executable | Not built or signed in this lane | Compile exact reviewed resource, sign, inspect publisher/signature, record new hash and bytes |

The supplied fresh-Windows result reported signed-exe and Node passes and a Git-location failure. This lane did not independently contact those services or repeat the native run.

build-artifacts.py requires --google-client with a local Desktop-app file path. --allow-fixture is offline review only. Assert-SetupPins prevents compiling or running a fixture bundle. build.ps1 has no --release flag. The smoke script requires the newly signed executable hash and byte count as explicit parameters.

The source archive/runtime identity, Google helper and readiness helper retain their original pins. No dependency was downloaded or installed here.
