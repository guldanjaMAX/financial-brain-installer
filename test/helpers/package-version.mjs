import { readFileSync } from 'node:fs';

export const CURRENT_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const versions = [...readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8')
  .matchAll(/^## (\d+\.\d+\.\d+)\b/gm)].map(match => match[1]);
export const PREVIOUS_VERSION = versions[versions.indexOf(CURRENT_VERSION) + 1];
if (!/^\d+\.\d+\.\d+$/.test(CURRENT_VERSION) || !PREVIOUS_VERSION || PREVIOUS_VERSION === CURRENT_VERSION) {
  throw new Error('package version or previous changelog release is missing');
}
