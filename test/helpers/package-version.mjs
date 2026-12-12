import { readFileSync } from 'node:fs';

export const CURRENT_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const versionToken = /\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?/u;
const versions = [...readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8')
  .matchAll(new RegExp(`^## (${versionToken.source})(?=\\s|$)`, 'gm'))].map(match => match[1]);
const currentIndex = versions.indexOf(CURRENT_VERSION);
export const PREVIOUS_VERSION = versions[currentIndex + 1];
if (currentIndex < 0 || !PREVIOUS_VERSION || PREVIOUS_VERSION === CURRENT_VERSION) {
  throw new Error('package version or previous changelog release is missing');
}
