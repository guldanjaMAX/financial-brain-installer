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

Production success is **not yet exercised**: the source ZIP is absent from the
OWNERKIT-1209 handoff. The live kit's pinned app file, instruction sheet and
preparation scripts are absent from all 11,212 historical blobs. The runtime
archive does not contain these files. Synthetic codec and real C9 rendering
tests do not substitute for a successful production build.

After the exact ZIP arrives, independently reopen the generated ZIP with a
second implementation. Then review/apply the engine and hook outputs, update
the visual smoke archive/version/count and source/start hash pins, and update
the reconnect archive path. The visual engine-source equality guard must be
adapted to the separately pinned C9 engine; never edit the working text
installer to make it equal. The candidate policy must require actual artifact
verification. It currently blocks assembly, correctly. No readiness flag or
literal seven-site edit can replace these steps. Run all affected native and
offline gates before a candidate build.
