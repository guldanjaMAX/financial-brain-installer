import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256, verifyArchiveIdentity } from '../../bundle-identity.mjs';
import { checksums, readOwnerZip, renderOwnerStart, verifyChecksums, writeOwnerZip } from '../../make-owner-kit.mjs';
import { inspectNpmArchiveBytes } from '../../../../operations/package-bundle-verifier.mjs';
import { deriveUpdateRuntimePayloadSha256 } from '../../../../operations/update-preview.mjs';
import { createRuntimeIdentityReceipt, runtimeIdentityReceiptBytes } from '../../../../scripts/runtime-identity-receipt.mjs';

const referenceSha256 = '71ebcf249e4ff205940760bedf1747fc8b180169146a3be762fbd1f6d6a2d86f';
const referenceBytes = 10221138;
const visual = dirname(dirname(fileURLToPath(import.meta.url)));
const pins = JSON.parse(readFileSync(join(visual, 'candidate-pins.json')));

export function assembleOwnerKit(reference, archive, sourceSha) {
  assert.equal(reference.length, referenceBytes, 'OWNER_REFERENCE_SIZE');
  assert.equal(sha256(reference), referenceSha256, 'OWNER_REFERENCE_HASH');
  const entries = readOwnerZip(reference);
  assert.equal(verifyChecksums(entries), 13, 'OWNER_REFERENCE_CHECKSUM_COUNT');
  const member = (name) => {
    const entry = entries.find((item) => item.name === name);
    assert.ok(entry, 'OWNER_REFERENCE_MEMBER');
    return entry.data;
  };
  const { rows, packageJson } = inspectNpmArchiveBytes(archive);
  const packageVersion = packageJson.version;
  assert.equal(packageJson.name, 'brain-installer', 'OWNER_PACK_NAME');
  assert.equal(packageVersion, pins.package_version, 'OWNER_PACK_VERSION');
  const packageName = `brain-installer-${packageVersion}.tgz`;
  const identityName = `brain-installer-${packageVersion}-runtime-identity.json`;
  const previous = verifyArchiveIdentity(member(packageName), member(identityName));
  assert.equal(previous.receipt.package_version, packageVersion, 'OWNER_REFERENCE_VERSION');
  // Render the checked-in launcher so fixes to resume survive assembly.
  // The verified reference kit still supplies the remaining wrappers.
  const receipt = createRuntimeIdentityReceipt({
    sourceSha,
    packageFilename: packageName,
    packageVersion,
    packageBytes: archive.length,
    packageFileCount: rows.length,
    packageSha256: sha256(archive),
    identityScheme: 'brain.runtime-payload.sha256.v1',
    runtimePayloadSha256: deriveUpdateRuntimePayloadSha256(rows.map(({ path, bytes, sha256 }) =>
      ({ path, bytes, sha256 }))),
  });
  const identity = runtimeIdentityReceiptBytes(receipt);
  const derived = verifyArchiveIdentity(archive, identity);
  const start = renderOwnerStart(readFileSync(join(visual, '../owner-kit-source/start.ps1')), derived).bytes;
  // Bind Finish to the external kit receipt, outside the payload it authenticates.
  const wrapper = member('steps.ps1').toString('utf8');
  const anchor = "        } catch { $script:Reached.Add('finished-context-unavailable') }";
  assert.equal(wrapper.split(anchor).length, 2, 'OWNER_FINISH_ANCHOR');
  const steps = Buffer.from(wrapper.replace(anchor, () => `        } catch {
            if ($status -ceq 'verified') { throw }
            $script:Reached.Add('finished-context-unavailable')
        }
        if ($status -ceq 'verified') {
            $adapter=Join-Path $script:Run 'package\\scripts\\run-approved-release-update.mjs'
            $seed=New-SetupBackgroundStartInfo @($adapter,'--seed-finish',$script:Manifest,'0436','${packageVersion}','${receipt.runtime_payload_sha256}')
            $child=Invoke-SetupBackgroundProcess $seed
            try {
                $child.WaitForExit()
                if ($child.ExitCode -ne 0) { throw 'APPROVED_RELEASE_OWNER' }
            } finally { $child.Dispose() }
        }`));
  const payload = entries.filter(({ name }) => ![packageName, identityName, 'SHA256SUMS'].includes(name))
    .map(({ name, data }) => ({ name, data: name === 'start.ps1' ? start : name === 'steps.ps1' ? steps : data }));
  payload.push({ name: packageName, data: archive }, { name: identityName, data: identity });
  payload.push({ name: 'SHA256SUMS', data: checksums(payload) });
  payload.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const kit = writeOwnerZip(payload);
  const readback = readOwnerZip(kit);
  assert.deepEqual(readback, payload, 'OWNER_KIT_READBACK');
  assert.equal(verifyChecksums(readback), 13, 'OWNER_KIT_CHECKSUM_COUNT');
  return { kit, derived, start, steps, names: payload.map(({ name }) => name) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 5, 'OWNER_KIT_ARGUMENTS');
  const [referencePath, archivePath, output] = process.argv.slice(2);
  const { kit } = assembleOwnerKit(readFileSync(referencePath), readFileSync(archivePath), pins.source_sha);
  const kitPins = JSON.parse(readFileSync(join(visual, 'owner-kit-pins.json')));
  assert.equal(kit.length, kitPins.zip_bytes, 'OWNER_KIT_SIZE');
  assert.equal(sha256(kit), kitPins.zip_sha256, 'OWNER_KIT_HASH');
  writeFileSync(output, kit, { flag: 'wx' });
}
