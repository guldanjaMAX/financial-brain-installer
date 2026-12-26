import './helpers/credential-helper-guard.cjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { dispatchUpdateCli, reportAnticipatedCliFailure } from '../brain.mjs';
import { createPrivateOffer, canonicalPrivateJson } from '../operations/private-update-offer.mjs';
import { installPrivateUpdatePackage } from '../operations/private-update-package.mjs';
import { CURRENT_VERSION } from './helpers/package-version.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
function archive() {
  const blocks = [];
  for (const [path, text] of Object.entries({ 'package.json': JSON.stringify({ name: 'brain-installer', version: CURRENT_VERSION }), 'brain.mjs': '// synthetic candidate\n' })) {
    const bytes = Buffer.from(text), header = Buffer.alloc(512);
    header.write('package/' + path);
    const octal = (offset, length, value) => header.write(value.toString(8).padStart(length - 1, '0') + '\0', offset, length, 'ascii');
    octal(100, 8, 0o644); octal(108, 8, 0); octal(116, 8, 0); octal(124, 12, bytes.length); octal(136, 12, 0);
    header.fill(32, 148, 156); header[156] = 48; header.write('ustar\0', 257); header.write('00', 263);
    header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    const padded = Buffer.alloc(Math.ceil(bytes.length / 512) * 512); bytes.copy(padded); blocks.push(header, padded);
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

for (const fault of ['checksum', 'npm-cache']) test(`private package ${fault} gives one owner action after the real decision`, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'package-owner-guidance-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = join(root, 'manifest.json'), packagePath = join(root, 'candidate.tgz'), offerPath = join(root, 'offer.json');
  const manifest = { brain: { version: '0.4.46' }, infrastructure: { cloudflare: {
    storage: 'd1', account_id: '1'.repeat(32), d1_database_id: '11111111-2222-4333-8444-555555555555',
  } } };
  const bytes = archive(), now = Date.parse('2026-12-11T12:00:00Z'), pair = generateKeyPairSync('ed25519');
  const unsigned = createPrivateOffer({ manifest, toVersion: CURRENT_VERSION, packageBytes: bytes,
    packageUrl: 'https://packages.example.invalid/candidate.tgz', reason: 'Synthetic update.' }, { now, nonce: '2'.repeat(64) });
  const offer = { ...unsigned, signature: sign(null, Buffer.from(canonicalPrivateJson(unsigned)), pair.privateKey).toString('base64url') };
  writeFileSync(manifestPath, JSON.stringify(manifest)); writeFileSync(packagePath, fault === 'checksum' ? Buffer.alloc(bytes.length, 42) : bytes); writeFileSync(offerPath, JSON.stringify(offer));
  const runtime = join(root, 'node_modules', 'brain-installer'); mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: 'brain-installer', version: '0.4.46' }));
  writeFileSync(join(runtime, 'brain.mjs'), '// synthetic prior CLI\n');
  const original = digest(readFileSync(join(runtime, 'brain.mjs')));
  let officialReads = 0, npmCalls = 0, installs = 0, error, npmObserved;
  try {
    await dispatchUpdateCli([manifestPath, '--private-package', packagePath, '--private-offer-file', offerPath], { privateOfferOptions: {
      now, publicKey: pair.publicKey, fetch: async () => { officialReads++; return Response.json(offer); },
      installPackage: request => { installs++; return installPrivateUpdatePackage(request, {
        runtimeRoot: runtime, environment: { HOME: root, BRAIN_NO_WRANGLER_LOGIN: '1' },
        lifecycleLockOptions: { home: root, machineLockRoot: join(root, 'machine-locks') },
        scheduleOptions: { platform: 'linux' }, npmCli: join(root, 'synthetic-npm-cli.mjs'),
        spawn: (_command, args, options) => {
          npmCalls++; npmObserved = { args, options };
          return { status: 243, stderr: 'synthetic EACCES' };
        },
      }); },
    } });
  } catch (caught) { error = caught; }
  assert.equal(officialReads, 1, 'the authenticated offer/package decision was reached');
  assert.equal(installs, fault === 'checksum' ? 0 : 1);
  assert.equal(npmCalls, fault === 'checksum' ? 0 : 1, 'the install arm reached the real staged npm boundary');
  if (fault === 'npm-cache') {
    assert.ok(npmObserved.args.includes('--offline'));
    assert.equal(npmObserved.options.stdio, 'pipe', 'raw npm repair commands must not precede the owner action');
    assert.equal(npmObserved.options.encoding, 'utf8');
    assert.ok(npmObserved.options.maxBuffer > 0 && npmObserved.options.maxBuffer <= 1024 * 1024);
  }
  assert.equal(error?.code, fault === 'checksum' ? 'PRIVATE_OFFER_PACKAGE' : 'PRIVATE_OFFER_INSTALL');
  assert.equal(digest(readFileSync(join(runtime, 'brain.mjs'))), original, 'the prior CLI is intact');
  const output = [];
  assert.equal(reportAnticipatedCliFailure(error, { write: line => output.push(line), support: { command: 'update' } }), true);
  assert.deepEqual(output.slice(1), ['Code for support: UPGRADE_FAILED.'], 'one owner sentence, then only its code');
  assert.match(output[0], /ask me to download|say "Help with my Brain"/i);
  assert.doesNotMatch(output[0], /Terminal|sudo|npm |stack|bug in the installer|PRIVATE_OFFER_/i);
});
