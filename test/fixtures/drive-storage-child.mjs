// A separate loader process lets the test lose all in-flight JavaScript,
// including the journal's finally block, while the Worker keeps its database.
import { readFileSync } from 'node:fs';
import { cmdIngestRemote } from '../../brain.mjs';
import { world } from './drive-fast-replay.mjs';

const [, , manifestPath, timestamp] = process.argv;
const now = () => Number(timestamp);
const w = world({ clock:{ now, wait:async () => {} } });
for (let i = 0; i < 300; i++) {
  const id = 'item' + i, at = now() - 300000 + i * 1000;
  const photo = i % 5 === 0;
  w.add(id, photo ? 'photo' : 'text', { at, size:photo ? 72 : 900 });
  w.change(id, at);
}
const pending = new Map();
let serial = 0;
process.on('message', ({ id, status, text }) => {
  pending.get(id)(new Response(text, { status }));
  pending.delete(id);
});
globalThis.fetch = async (url, init) => {
  const target = new URL(url);
  if (target.hostname.endsWith('.googleapis.com')) return w.google(url);
  if (target.origin !== 'https://brain.invalid' || init.method !== 'POST') throw new Error('Unexpected test route');
  const id = ++serial;
  return new Promise(resolve => {
    pending.set(id, resolve);
    process.send({ id, route:target.pathname, body:JSON.parse(init.body) });
  });
};
try {
  await cmdIngestRemote(JSON.parse(readFileSync(manifestPath)), manifestPath, { from:'drive' }, {
    driveNow:now, getAccessToken:async () => 'fixture',
    resolveBaseUrl:async () => 'https://brain.invalid', resolveAdminKey:() => 'fixture',
    verifyDriveIncrementalWorker:async () => {}, withSourceIngestLock:async (_, work) => work({ assertOwned() {} }),
    listStoredSourceFamilies:async ({ uids }) => new Set(uids), listOwnerRemovedFamilies:async () => new Set(),
    postSourceReceipt:async () => {}, write() {},
  });
} finally { process.disconnect(); }
