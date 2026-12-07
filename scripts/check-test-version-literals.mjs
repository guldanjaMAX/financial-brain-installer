import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function findVersionLiterals(root, versions) {
  const found = [];
  const walk = path => {
    for (const row of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, row.name);
      if (row.isSymbolicLink()) throw new Error('test version inventory cannot follow a symlink');
      if (row.isDirectory()) walk(child);
      else if (row.isFile()) {
        const text = readFileSync(child, 'utf8');
        const normalized = text.replaceAll('\\.', '.');
        if (versions.some(version => normalized.includes(version))) found.push(relative(root, child).replaceAll('\\', '/'));
      }
    }
  };
  walk(join(root, 'test'));
  return found.sort();
}

export function checkTestVersionLiterals(root) {
  const current = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const releases = [...readFileSync(join(root, 'CHANGELOG.md'), 'utf8').matchAll(/^## (\d+\.\d+\.\d+)\b/gm)].map(m => m[1]);
  const previous = releases[releases.indexOf(current) + 1];
  if (!previous || releases[0] !== current) throw new Error('release version alignment must be checked first');
  return findVersionLiterals(root, [current, previous]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const found = checkTestVersionLiterals(fileURLToPath(new URL('../', import.meta.url)));
  console.log(`version literal ban: ${found.length} offending test files`);
  for (const path of found) console.error(path);
  process.exitCode = found.length ? 1 : 0;
}
