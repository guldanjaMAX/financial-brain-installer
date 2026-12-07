import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const [mode, companyFlag, file, spoolFlag, spool] = process.argv.slice(2);
if (companyFlag !== '--company' || !file.endsWith('synthetic.qbw') || spoolFlag !== '--spool') process.exit(2);
const auth = { readOnly: true, preferencesObeyed: true, unattendedRequired: true, personalDataNotNeeded: true };
if (mode !== 'old') auth.companyFileVerified = true;
console.log(`READY ${JSON.stringify(auth)}`);
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  if (line === 'END') break;
  const [request, response] = line.split('\t');
  if (request !== join(spool, 'rq-00001.xml') || response !== join(spool, 'rs-00001.xml')) process.exit(2);
  if (readFileSync(request, 'utf8') !== '<synthetic-read/>') process.exit(2);
  writeFileSync(response, '<synthetic-response/>', { flag: 'wx' });
  console.log('OK');
}
process.exitCode = mode === 'cleanup-failed' ? 1 : 0;
