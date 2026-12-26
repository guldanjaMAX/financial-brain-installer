// An update must not read a file twice. Each case first saves its progress the
// way the published 0.4.80 does and then goes on with this build.
import test from 'node:test';
import assert from 'node:assert/strict';
import { driveIncrementalCommand } from '../operations/drive-incremental.mjs';
import { batchStream, splitOversized } from '../ingest/run.mjs';
import { drivePolicyFingerprint } from '../brain.mjs';
import { exclusionReason } from '../connectors/google-drive.mjs';

const start = Date.parse('2026-12-01T12:00:00Z');
const database = { instance:'1'.repeat(32), nonce:'2'.repeat(32), generation:1 };
const unreadable = {
  poor: { code:'quality_refused', reason:'The text is not readable.' },
  sheet: { code:'extraction_refused', reason:'The file could not be read.' },
  film: { code:'non_text_media', reason:'A film holds no text.' },
};

function drive(excludeFileIds) {
  let clock = start, pages = 0;
  const config = { rootFolderIds:['root1'], excludeFileIds };
  const state = { version:1, sync_token:'initial', done:{}, skipped:{}, credential_scanner_fingerprint:'scanner',
    drive_first_load:[{ id:'root1', shallow:false, checked:1 }] };
  const h = { state, reads:[], sent:[], results:[], changes:['letter', 'private', ...Object.keys(unreadable)] };
  const provider = { FOLDER_MIME:'folder', isPermanentFileFailure:() => false, exclusionReason, folderPathFor:() => '',
    driveVersion:file => file.version, changeScope:async () => ({ inScope:true, folders:{}, rootIds:['root1'] }),
    listChangePage:async () => ({ changes:h.changes.map(fileId => ({ fileId })), nextToken:'t' + (++pages), terminal:true }),
    getFileMetadata:async (_token, id) => id === 'root1' ? { id, mimeType:'folder', parents:[] }
      : { id, name:id + '.pdf', mimeType:'application/pdf', parents:['root1'], version:'one' },
    toEnvelope:async (_token, file) => {
      h.reads.push(file.id);
      if (unreadable[file.id]) return { version:file.version, skip:{ id:file.id, path:file.name, ...unreadable[file.id] } };
      return { version:file.version, envelope:{ source_type:'drive', source_id:file.id, content:'Text of an invented file.', metadata:{} } };
    } };
  const args = { drive:provider, state, sourceName:'drive', policy:config, policyFingerprint:drivePolicyFingerprint(config),
    now:() => clock, save:() => {}, scannerOn:true, scannerFingerprint:'scanner', write:() => {}, display:String,
    sanitize:value => value, refusalOf:() => null, batchStream, splitOversized, receipt:async () => {}, acknowledgeOcr:async () => {},
    readDriveFamily:async () => true, rememberAccepted:(saved, plan) => { saved.done[plan.stateKey] = plan.hash; }, rememberFamily:() => {},
    readCurrentParts:async ({ envelopes, proof }) => ({ parts:(envelopes || proof.parts).map(({ source_id }) => ({ source_id })), database }),
    sendBatches:async ({ groups, onResult }) => {
      for (const item of groups.flat()) { h.sent.push(item.envelope.source_id); onResult(item, { status:'created' }); }
      return { created:groups.flat().length };
    } };
  // 0.4.80 binds every saved decision to the whole settings key.
  h.published = () => driveIncrementalCommand({ ...args, flags:{}, deadlineAt:clock + 60_000 });
  h.updated = day => { clock = start + day * 86_400_000; return driveIncrementalCommand({ ...args, flags:{}, deadlineAt:clock + 60_000,
    policyFingerprintForIds:ids => drivePolicyFingerprint({ ...config, excludeFileIds:ids }) }); };
  return h;
}

for (const [name, list] of [['no skip list', []], ['a list of files to leave out', ['private']]]) {
  test('Drive with ' + name + ': the update reads no file again, also none that could not be read', async () => {
    const h = drive(list);
    for (let i = 0; i < 4; i++) await h.published();
    const reads = [...h.reads], sent = [...h.sent];
    assert.ok(reads.includes('letter') && reads.includes('poor') && reads.includes('sheet'));
    assert.equal(reads.includes('private'), list.length === 0);
    h.changes = [];
    for (const day of [1, 2, 3]) await h.updated(day);
    assert.deepEqual(h.reads, reads);
    assert.deepEqual(h.sent, sent);
    assert.equal(h.state.done['drive:letter'], 'one');
    // The same files listed again by Drive are still decided.
    h.changes = ['letter', ...Object.keys(unreadable)];
    await h.updated(4);
    assert.deepEqual(h.reads, reads);
    assert.deepEqual(h.sent, sent);
  });
}
