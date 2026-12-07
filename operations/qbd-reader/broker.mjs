import { spawn as spawnProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { qbdEnvironment, sameQbdIdentity, inspectQuickBooksDesktopHelper, verifyQuickBooksDesktopHelper } from '../quickbooks-desktop-signed.mjs';
import { readerError } from './qbxml.mjs';

const ready = 'READY {"readOnly":true,"preferencesObeyed":true,"unattendedRequired":true,"personalDataNotNeeded":true,"companyFileVerified":true}';
const expectedBusyCodes = new Set(['SKIP_SDK_SESSION_UNAVAILABLE_BUSY_OR_AUTHORIZATION',
  'QBD_READER_ALREADY_RUNNING', 'QBD_COMPANY_FILE_MISMATCH']);

export function approveReader(artifact, environment = process.env) {
  const approved = verifyQuickBooksDesktopHelper(artifact, { environment });
  if (!approved.ok) throw readerError('QBD_READER_NOT_APPROVED');
  return approved;
}

export async function openReaderSession({ companyFile, sourceId }, { approved, spool, deadlineAt, environment = process.env,
  spawn = spawnProcess, inspect = inspectQuickBooksDesktopHelper }) {
  if (Date.now() >= deadlineAt) throw readerError('QBD_DEADLINE');
  if (!sameQbdIdentity(approved, inspect(approved))) throw readerError('QBD_READER_NOT_APPROVED');
  const folder = await mkdtemp(join(spool, `${sourceId}-`));
  let proc;
  try {
    proc = spawn(approved.path, ['--company', companyFile, '--spool', folder], {
      stdio: ['pipe', 'pipe', 'ignore'], env: qbdEnvironment(environment), windowsHide: true, shell: false,
    });
  } catch {
    await rmdir(folder);
    throw readerError('QBD_READER_FAILED');
  }
  proc.stdin.on('error', () => {});
  const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const exited = once(proc, 'close').then(([code]) => code, () => null);
  // A stalled provider never advances the capture. EOF lets a responsive reader
  // unwind; the watchdog only terminates the reader subprocess after that grace.
  let timedOut = false, force;
  const deadline = setTimeout(() => {
    timedOut = true;
    proc.stdin.end();
    force = setTimeout(() => proc.kill(), 5_000);
  }, Math.min(120_000, Math.max(1, deadlineAt - Date.now())));
  const expect = async expected => {
    const { value } = await lines.next();
    if (value === expected && !timedOut) return;
    const code = /^ERR ([A-Z_]+) 0x[0-9A-F]{8}$/.exec(value ?? '')?.[1];
    throw readerError(timedOut ? 'QBD_DEADLINE' : expectedBusyCodes.has(code) ? code : 'QBD_READER_FAILED');
  };
  async function close() {
    if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end('END\n');
    const code = await exited;
    clearTimeout(deadline);
    clearTimeout(force);
    await rmdir(folder);
    if (timedOut || code !== 0) throw readerError(timedOut ? 'QBD_DEADLINE' : 'QBD_READER_FAILED');
  }
  try { await expect(ready); }
  catch (error) { await close().catch(() => {}); throw error; }
  let index = 0;
  return {
    async query(xml) {
      const stem = String(++index).padStart(5, '0');
      const request = join(folder, `rq-${stem}.xml`), response = join(folder, `rs-${stem}.xml`);
      try {
        await writeFile(request, xml, { encoding: 'utf8', flag: 'wx' });
        proc.stdin.write(`${request}\t${response}\n`);
        await expect('OK');
        return await readFile(response, 'utf8');
      } finally {
        await Promise.all([request, response].map(file => unlink(file).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        })));
      }
    },
    close,
  };
}
