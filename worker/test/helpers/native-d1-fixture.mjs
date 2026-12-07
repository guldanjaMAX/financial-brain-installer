import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { build, buildSync } from 'esbuild';
import { serializeConfig, objectEntryWorker, getMiniflareObjectBindings } from 'miniflare';

const require = createRequire(import.meta.url);
const runtimeRoot = dirname(require.resolve('miniflare'));
const runtime = path => readFileSync(join(runtimeRoot, 'workers', path), 'utf8');
const quote = name => '"' + name.replaceAll('"', '""') + '"';

// Use Miniflare's shipped D1 service and workerd's native D1 API. workerd test
// needs no listener, browser, provider, or Node execute/executeBatch adapter.
// Only synthetic SQLite fixture records enter this disposable local database.
export function nativeD1Fixture(t, db, script, bindings = {}, { timeout = 120_000, plugins = [] } = {}) {
  const scratch = mkdtempSync(join(tmpdir(), 'money-native-d1-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const shadows = new Set(db.prepare('PRAGMA table_list').all().filter(row => row.type === 'shadow').map(row => row.name));
  const schema = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all().filter(row => !shadows.has(row.name));
  const seed = schema.filter(row => row.type === 'table').map(row => ({ sql: row.sql, binds: [] }));
  for (const table of schema.filter(row => row.type === 'table')) {
    for (const row of db.prepare(`SELECT * FROM ${quote(table.name)}`).all()) {
      const columns = Object.keys(row);
      seed.push({ sql: `INSERT INTO ${quote(table.name)} (${columns.map(quote).join(',')}) VALUES (${columns.map(() => '?').join(',')})`, binds: Object.values(row) });
    }
  }
  seed.push(...schema.filter(row => row.type !== 'table').map(row => ({ sql: row.sql, binds: [] })));
  const seedPath = join(scratch, 'seed.json');
  writeFileSync(seedPath, JSON.stringify(seed));
  const worker = `import seed from ${JSON.stringify(seedPath)};
    async function seedDatabase(env) {
      for(let i=0;i<seed.length;i+=75) await env.DB.batch([
        env.DB.prepare('PRAGMA defer_foreign_keys=ON'),
        ...seed.slice(i,i+75).map(({sql,binds})=>env.DB.prepare(sql).bind(...binds))
      ]);
    }
    ${script}`;
  const options = {
    stdin: { contents: worker, resolveDir: resolve('.'), sourcefile: 'native-d1-worker.js' },
    plugins, bundle: true, write: false, format: 'esm', platform: 'neutral', external: ['node:*'], logLevel: 'silent',
  };
  const execute = bundle => {
    const config = {
      services: [
        { name: 'probe', worker: {
          compatibilityDate: '2026-09-11', globalOutbound: { name: 'deny-network' },
          modules: [{ name: 'probe.js', esModule: bundle }],
          bindings: [
            { name: 'DB', wrapped: { moduleName: 'cloudflare-internal:d1-api', innerBindings: [{ name: 'fetcher', service: { name: 'd1-entry' } }] } },
            ...Object.entries(bindings).map(([name, text]) => ({ name, text })),
          ],
        } },
        { name: 'deny-network', worker: {
          compatibilityDate: '2026-09-11',
          modules: [{ name: 'deny.js', esModule: "export default { fetch() { throw new Error('endpoint contact forbidden'); } };" }],
        } },
        { name: 'd1-entry', worker: objectEntryWorker({ serviceName: 'd1:db', className: 'D1DatabaseObject' }, 'synthetic') },
        { name: 'd1:db', worker: {
          compatibilityDate: '2023-07-24', compatibilityFlags: ['nodejs_compat', 'experimental'],
          modules: [{ name: 'database.worker.js', esModule: runtime('d1/database.worker.js') }],
          durableObjectNamespaces: [{ className: 'D1DatabaseObject', uniqueKey: 'money-native-d1', enableSql: true }],
          durableObjectStorage: { localDisk: 'storage' }, bindings: getMiniflareObjectBindings(),
        } },
        { name: 'storage', disk: { path: scratch, writable: true } },
      ],
      extensions: [{ modules: [
        { name: 'miniflare:shared', esModule: runtime('shared/index.worker.js') },
        { name: 'miniflare:zod', esModule: runtime('shared/zod.worker.js') },
      ] }], sockets: [],
    };
    const path = join(scratch, 'probe.bin');
    writeFileSync(path, serializeConfig(config));
    const platform = process.platform === 'win32' ? 'windows' : process.platform;
    const architecture = process.platform === 'win32' || process.arch === 'x64' ? '64' : process.arch;
    const executable = require.resolve(`@cloudflare/workerd-${platform}-${architecture}/bin/workerd${process.platform === 'win32' ? '.exe' : ''}`);
    const run = spawnSync(executable, ['test', '--experimental', '--binary', path, 'probe'], {
      encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024,
      env: Object.fromEntries(['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'SystemRoot', 'NODE_OPTIONS']
        .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])
        .concat([['BRAIN_NO_WRANGLER_LOGIN', '1']])),
    });
    return { status: run.status, signal: run.signal, error: run.error?.code, output: (run.stdout || '') + (run.stderr || '') };
  };
  return plugins.length ? build(options).then(result => execute(result.outputFiles[0].text))
    : execute(buildSync(options).outputFiles[0].text);
}
