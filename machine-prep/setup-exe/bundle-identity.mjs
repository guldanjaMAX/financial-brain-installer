// Archive-derived pins shared by owner and TEST payload preparation. No I/O or code from the archive is executed.
import { createHash } from 'node:crypto';
import { inspectNpmArchiveBytes } from '../../operations/package-bundle-verifier.mjs';
import { deriveUpdateRuntimePayloadSha256 } from '../../operations/update-preview.mjs';
import { verifyRuntimeIdentityArtifact } from '../../scripts/runtime-identity-receipt.mjs';
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function verifyArchiveIdentity(archive, identityBytes) {
  const { rows, packageJson } = inspectNpmArchiveBytes(archive);
  const version = packageJson?.version;
  if (packageJson?.name !== 'brain-installer' || !/^\d+\.\d+\.\d+$/.test(version || '')) throw new Error('BUNDLE_PACKAGE_IDENTITY');
  const filename = `brain-installer-${version}.tgz`;
  const runtime = deriveUpdateRuntimePayloadSha256(rows.map(({path,bytes,sha256}) => ({path,bytes,sha256})));
  const receipt = verifyRuntimeIdentityArtifact({bytes:identityBytes,artifactSha256:sha256(identityBytes),artifactBytes:identityBytes.length,
    expected:{packageFilename:filename,packageVersion:version,packageBytes:archive.length,packageFileCount:rows.length,packageSha256:sha256(archive),identityScheme:'brain.runtime-payload.sha256.v1',runtimePayloadSha256:runtime}});
  return Object.freeze({ receipt, rows, archive, identityBytes, packageName:filename, identityName:`brain-installer-${version}-runtime-identity.json` });
}
// Record byte offsets at each edit. Reversing in reverse order proves that all
// bytes outside the declared identity spans, including CRLF, are untouched.
export function reverseReplacements(bytes, replacements) {
  let result=Buffer.from(bytes);
  for(const {offset,before,after} of [...replacements].reverse()) {
    if(!result.subarray(offset,offset+Buffer.byteLength(after)).equals(Buffer.from(after))) throw new Error('BUNDLE_REVERSE_MISMATCH');
    result=Buffer.concat([result.subarray(0,offset),Buffer.from(before),result.subarray(offset+Buffer.byteLength(after))]);
  }
  return result;
}
export function renderClientStart(input, derived) {
  let bytes=Buffer.from(input);const replacements=[];
  const change=(pattern,value,label,expected=1)=>{
    const text=bytes.toString('utf8'),matches=[...text.matchAll(pattern)];
    if(matches.length!==expected)throw new Error('BUNDLE_START_ANCHOR_'+label);
    for(const match of matches.reverse()) {
      const before=match[1],pos=match.index+match[0].indexOf(before),offset=Buffer.byteLength(text.slice(0,pos)),after=String(value);
      if(before===after)continue;
      replacements.push({label,offset,before,after});
      bytes=Buffer.concat([bytes.subarray(0,offset),Buffer.from(after),bytes.subarray(offset+Buffer.byteLength(before))]);
    }
  };
  // Only the current branch values change. The legacy hash/source/runtime
  // branches remain byte-identical. Names are rebound together, never versions
  // in unrelated comments, ownership markers, paths, or earlier receipts.
  change(/^[ \t]*'(brain-installer-[0-9.]+\.tgz)' = '[a-f0-9]{64}'\r?$/gm,derived.packageName,'package-name');
  change(/^[ \t]*'(brain-installer-[0-9.]+-runtime-identity\.json)' = '[a-f0-9]{64}'\r?$/gm,derived.identityName,'identity-name');
  const currentName = input.toString().match(/^[ \t]*'(brain-installer-[0-9.]+\.tgz)' = '/m)?.[1];
  const currentIdentity = input.toString().match(/^[ \t]*'(brain-installer-[0-9.]+-runtime-identity\.json)' = '/m)?.[1];
  // Replace references outside legacy detection/override lines. The usual TEST
  // case already uses the owner's version; different-version fixtures prove
  // that no filename or count is obtained from stale source constants.
  for(const [oldName,newName] of [[currentName,derived.packageName],[currentIdentity,derived.identityName]]) {
    if(!oldName)throw new Error('BUNDLE_START_FILENAME');
    const escaped=oldName.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const pattern=new RegExp(`^((?!.*(?:legacyPackageHash|legacyIdentityHash|\\$pins\\[|\\$legacy\\[)).*)$`,'gm');
    // Use exact token edits; do not normalize the rest of a line.
    const text=bytes.toString('utf8');const spans=[];
    for(const m of text.matchAll(pattern))for(const n of m[0].matchAll(new RegExp(escaped,'g')))spans.push({pos:m.index+n.index});
    for(const {pos} of spans.reverse()) {
      const offset=Buffer.byteLength(text.slice(0,pos));if(oldName===newName)continue;
      replacements.push({label:'filename-reference',offset,before:oldName,after:newName});
      bytes=Buffer.concat([bytes.subarray(0,offset),Buffer.from(newName),bytes.subarray(offset+Buffer.byteLength(oldName))]);
    }
    // The normal receipt's exact hash lookup is outside the legacy override.
    const lookup=new RegExp(`(\\$identity\\.package_sha256[^\\r\\n]*\\$pins\\[')${escaped}('\\])`,'g');
    const txt=bytes.toString();const m=[...txt.matchAll(lookup)];
    for(const row of m.reverse())if(oldName!==newName){const pos=row.index+row[1].length,offset=Buffer.byteLength(txt.slice(0,pos));replacements.push({label:'receipt-filename',offset,before:oldName,after:newName});bytes=Buffer.concat([bytes.subarray(0,offset),Buffer.from(newName),bytes.subarray(offset+Buffer.byteLength(oldName))]);}
  }
  const escaped = name => name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  change(new RegExp(`^[ \\t]*'${escaped(derived.packageName)}' = '([a-f0-9]{64})'\\r?$`,'gm'),derived.receipt.package_sha256,'package-pin');
  change(new RegExp(`^[ \\t]*'${escaped(derived.identityName)}' = '([a-f0-9]{64})'\\r?$`,'gm'),sha256(derived.identityBytes),'identity-pin');
  change(/\$archiveBytes=if \(\$legacy\) \{ \d+ \} else \{ (\d+) \}/g,derived.receipt.package_bytes,'archive-bytes');
  change(/\$sourceTag=if \(\$legacy\) \{ '[^']+' \} else \{ '([^']+)' \}/g,derived.receipt.source_sha,'source-sha');
  change(/\$runtimeHash=if \(\$legacy\) \{ '[^']+' \} else \{ '([^']+)' \}/g,derived.receipt.runtime_payload_sha256,'runtime-sha');
  change(/\$identity\.package_version -cne '([^']+)'/g,derived.receipt.package_version,'package-version');
  change(/\$identity\.package_file_count -ne (\d+)/g,derived.receipt.package_file_count,'file-count');
  change(/\$members\.Count -ne (\d+)/g,derived.receipt.package_file_count,'archive-count');
  change(/\$details\.Count -ne (\d+)/g,derived.receipt.package_file_count,'archive-details');
  return {bytes,replacements};
}
