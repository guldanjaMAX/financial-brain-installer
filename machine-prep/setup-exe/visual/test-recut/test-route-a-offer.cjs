'use strict';

// This preload is embedded only in the unsigned INSTCAND2 TEST recut. Keep the
// exact product adapter and the packages pinned while substituting release reads.
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const [, adapter, mode, manifestPath, runDirectory, baseVersion] = process.argv;
if (process.env.BRAIN_SETUP_TEST_AUTH !== 'api-key-v1' || !process.env.BRAIN_SETUP_TEST_BUNDLE ||
    !/[\\/]scripts[\\/]run-approved-release-update\.mjs$/u.test(adapter) ||
    mode !== '--finish-before-first-load' || runDirectory !== '0445' || baseVersion !== '0.4.46') {
  throw new Error('INSTCAND2_TEST_CONTEXT');
}
const testManifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/u, ''));
const domain = testManifest.brain?.domain?.toLowerCase();
if (!/^robot-win(?:2|4)$/u.test(testManifest.client?.slug) ||
    !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(domain)) {
  throw new Error('INSTCAND2_TEST_BRAIN');
}

const version = '0.4.47';
const stem = `brain-installer-${version}`;
const packageName = `${stem}.tgz`;
const identityName = `${stem}-runtime-identity.json`;
const assetRoot = `https://github.com/guldanjaMAX/financial-brain-installer/releases/download/v${version}/`;
const installer = { url: assetRoot + packageName, bytes: 9961646,
  sha256: 'a5515bf424ea851337d8ea5f4413c0458c42b84025928dad01de880fd8bd24b0' };
const runtimeIdentity = { url: assetRoot + identityName, bytes: 530,
  sha256: 'd5cdcd09341f17a7e0714a5ac3d14bf9729ed349c82ed33da34c378c0fbafda3',
  source_sha: 'c0c834b372ab84c66179bd11333b6df4f6430fea', package_file_count: 1523,
  identity_scheme: 'brain.runtime-payload.sha256.v1',
  runtime_payload_sha256: '2e4443e29776d2ea5af455aa92883f173fdd382eb3ba8166b34851b1b7ae44aa' };
const offer = { schema_version: 2, available: true, release_state: 'stable', release: version,
  update_url: 'https://financialbrain.ai/update', published_at: '2026-12-08', held_reason: null, changes: [],
  proof: { live_client_acceptance: 'required', archive_release_gate: 'passed', automated_release_suite: 'passed' },
  eligibility: { target: version, windows_x64: true, platforms: ['windows-x64'],
    eligible_from: { windows: [baseVersion] }, windows_setup_update_contract: 1 },
  installer, runtime_identity: runtimeIdentity };
const asset = (name, { bytes, sha256 }) => ({ name, state: 'uploaded', size: bytes, digest: `sha256:${sha256}` });
const tag = { tag_name: `v${version}`, draft: false, prerelease: false, immutable: true,
  assets: [asset(packageName, installer), asset('brain-installer.tgz', installer), asset(identityName, runtimeIdentity)] };
const defaultFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  switch (url) {
    case 'https://financialbrain.ai/update/manifest.json':
      return Response.json(offer);
    case `https://api.github.com/repos/guldanjaMAX/financial-brain-installer/releases/tags/v${version}`:
      return Response.json(tag);
    case installer.url:
      return new Response(readFileSync(join(__dirname, packageName)));
    case runtimeIdentity.url:
      return new Response(readFileSync(join(__dirname, identityName)));
    case `https://${domain}/health`:
      return defaultFetch(input, init);
    default:
      throw new Error('INSTCAND2_TEST_UNEXPECTED_RELEASE_READ');
  }
};
