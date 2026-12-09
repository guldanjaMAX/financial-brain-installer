# Offline OWNER kit builder (NEW)

`make-owner-kit.mjs` prepares a C9 OWNER kit without running archive code,
installing dependencies, contacting a service, changing source pins, signing,
or publishing. It uses Node 22 or newer with `node:zlib.crc32` support.

The live ZIP is an input, not an output reproducible from this repository.
Commit `b47d360009a3f7148a199580a4d2b90c18042b02` repins it in
`visual/source/setup-exe/engine/setup.ps1:12-14`. The signing workflow consumes
that download in `.github/workflows/setup-exe-signing.yml:369-382`; it does not
produce it. `INTEGRATION-NOTES.md:33`, introduced by
`4e8ccddfd88998c50c8f32efb8e04843485c5a05`, references an external
`tools/quickfix-ship-onewin.zsh` that is absent from the complete supplied
history. No recovered producer or exact hand procedure is available.

The frozen source ZIP is 8,641,295 bytes with SHA-256
`e2596377645ff17d14d7159b2954371ea1a297f93396504c2b306131fb86a2a5`.
Supply those exact bytes locally as `owner-source.zip`. The command is:

```sh
node machine-prep/setup-exe/make-owner-kit.mjs \
  --archive brain-installer-0.4.46.tgz \
  --identity brain-installer-0.4.46-runtime-identity.json \
  --owner-zip owner-source.zip --out owner-kit
```

The output directory must not exist. The command first verifies the archive's
canonical runtime identity and the checked C9 candidate pins, then verifies the
source ZIP's frozen digest, fourteen-member inventory, checksums, old runtime
identity, all three source hashes and all 57 sequential hook anchors. Missing
source bytes are an error; placeholder Google app files or replacement scripts
are never manufactured.

It also rejects old runtime/version references in the other eight enclosing
launchers, preparation scripts and instruction sheets. If that check stops,
review their actual sources and extend the reviewed transformation contract;
do not replace arbitrary script text or bypass the check. Their compatibility
cannot be established without their bytes.

The output preserves every enclosing file except the runtime archive, runtime
identity, `start.ps1` identity spans, its executable version check and its two
current-version guidance lines, and `SHA256SUMS`. All other start bytes are
proved unchanged by reversing the edits. Existing ownership markers, paths,
legacy receipt branches and `steps.ps1` remain intact. ZIP metadata has a fixed
timestamp and stored entries, making builds deterministic across platforms.

The builder reopens the ZIP and verifies member bytes, checksums and runtime
identity. It emits candidate engine and hook files plus a receipt. These are
staged outputs: its receipt explicitly requires independent ZIP readback and
native verification. Its computed download pathname reserves no asset and
does not prove publication.

Production assembly is now exercised with the frozen source ZIP and the exact
C9 archive/identity. The deterministic result has 14 members, 10,128,291 bytes,
and SHA-256 `33335419ea14bb580e53e1512f80f1fcfc77c22ee51db13c537aba064dedf87e`.
A second Python ZIP/tar implementation verifies all checksums, the canonical
runtime identity and payload digest, and all ten preserved members (eight
wrappers, the desktop app configuration and `steps.ps1`). Two builds produce
identical bytes. This establishes local kit assembly, not publication or native
Windows acceptance.

`owner-kit-source/` freezes the original engine, hook plan and start fixture so
that rebuilding still consumes the reviewed source after visual repinning.
The working text installer remains byte-identical. The visual engine and hook
plan, smoke archive/version/count/source hash, reconnect archive path and start
fixture now bind the generated kit. The five package-section checks are rebound
to those verified bytes, with all reached mutation controls retained.

Both build entrypoints require `-OwnerKitZip <local-generated-zip>` for actual
assembly. Their shared policy reopens the ZIP, checks its exact hash/size/member
inventory, all member checksums, runtime identity, source and payload, engine
assignments, source hashes and all 57 sequential hooks. A plan without the kit
still reports `buildReady:false`. `--check-engine --kit-zip <zip>` reports only
local assembly readiness. It authorizes no signing, publication or owner run.

The native source guard separately pins the candidate engine and frozen text
engine, returning the candidate for compilation and independent EXE resource
readback. The TEST derivative CLI also reads the visual candidate rather than
the legacy text engine. Its same-version mutation and identity checks remain.

Windows PowerShell 5.1 parsing, native C#/engine execution, SDK verification,
unsigned EXE compilation, independent EXE resource readback and rendered UI
checks remain host gates. Full release verification also needs the reviewed
seeded npm cache; the supplied runtime's bundled libraries alone cannot prove
registry archive integrity. No published URL or readiness flag substitutes for
those receipts.
