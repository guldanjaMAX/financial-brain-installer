import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.BRAIN_JOIN_PRODUCT_ROOT
  ? pathToFileURL(resolve(process.env.BRAIN_JOIN_PRODUCT_ROOT) + '/') : new URL('../', import.meta.url);
const {cmdMigrate} = await import(new URL('brain.mjs',root));
const stamp = '2026-01-01T00:00:00.000Z';
const productSchema = 101;
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(),'installer-namespace-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const manifest = join(directory,'fixture.json'), db = new DatabaseSync(':memory:');
  t.after(()=>db.close());
  writeFileSync(manifest,JSON.stringify({client:{slug:'fixture'},brain:{ring:'test'},
    infrastructure:{cloudflare:{account_id:'fixture-account',d1_database_id:'fixture-database'}}}));
  const calls=[];
  const migrate = async (crash=0) => {
    let writes=0;
    return cmdMigrate(manifest,{silent:true,installerMigrations:true,now:()=>stamp,
      migrationIntentDirectory:join(directory,'intents'),resolveAccount:async()=>({id:'fixture-account'}),
      d1Query:async (_a,_b,sql,params=[]) => {
        calls.push(sql);
        if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return {results:db.prepare(sql).all(...params)};
        const result=db.prepare(sql).run(...params);
        if (/installer_auth_attempts|installer_0001_attempts/.test(sql) && ++writes===crash)
          throw new Error('synthetic committed interruption');
        return {results:[],meta:{changes:Number(result.changes)}};
      }});
  };
  return {db,calls,migrate};
}
test('new Setup writes the installer namespace alongside the complete product ledger',async t=>{
  const {db,calls,migrate}=fixture(t);
  assert.equal((await migrate()).applied,productSchema);
  assert.ok(calls.some(sql=>/schema_migrations ORDER BY version/.test(sql)),'real ledger decision reached');
  assert.deepEqual({...db.prepare('SELECT version,name,checksum FROM schema_migrations WHERE version<0').get()},
    {version:-1,name:'installer_0001_attempts',checksum:'7de7b01371711747'});
  assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations WHERE version>0').get().n,productSchema);
  assert.equal(db.prepare('SELECT name FROM schema_migrations WHERE version=73').get().name,'0073_commit_boundary');
  db.prepare(`INSERT INTO installer_auth_attempts(attempt_id,account_id,rp_id,invite_hash,created_at,expires_at)
    VALUES(?,?,?,?,?,?)`).run('a'.repeat(24),'b'.repeat(32),'fixture.invalid','c'.repeat(64),100,200);
  const before=db.prepare('SELECT * FROM schema_migrations ORDER BY version').all();
  const point=calls.length;
  assert.equal((await migrate()).applied,0);
  assert.ok(calls.length>point,'repeat reaches the actual ledger');
  assert.deepEqual(db.prepare('SELECT * FROM schema_migrations ORDER BY version').all(),before);
  assert.equal(db.prepare('SELECT count(*) n FROM installer_auth_attempts').get().n,1);
});
for(const crash of [1,2]) test('Setup resumes after namespace statement '+crash,async t=>{
  const {db,calls,migrate}=fixture(t);
  await assert.rejects(migrate(crash),/synthetic committed interruption/);
  assert.ok(calls.some(sql=>/installer_auth_attempts/.test(sql)),'namespace mutation reached before interruption');
  await migrate();
  assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations WHERE version=-1').get().n,1);
  assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations WHERE version>0').get().n,productSchema);
});
test('a pre-existing incompatible installer table cannot acquire the reviewed receipt',async t=>{
  const {db,calls,migrate}=fixture(t);
  // Seed the product using the real migrator first, then simulate an unknown
  // table at this optional namespace; no production migration is rewritten.
  await migrate();
  db.exec('DELETE FROM schema_migrations WHERE version=-1; DROP TABLE installer_auth_attempts; CREATE TABLE installer_auth_attempts(unrecognized TEXT)');
  const point=calls.length;
  await assert.rejects(migrate(),/installer.*schema|schema.*installer/i);
  assert.ok(calls.slice(point).some(sql=>/sqlite_master/.test(sql)),'table identity decision reached');
  assert.equal(db.prepare('SELECT count(*) n FROM schema_migrations WHERE version=-1').get().n,0);
});
