import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source = name => readFileSync(new URL('../machine-prep/setup-exe/visual/source/setup-exe/'+name,import.meta.url),'utf8');
test('TEST engine forwards exact Finish diagnostics after its existing auth gate',()=>{
  const setup=source('SetupTest.cs');
  assert.ok(setup.startsWith('#if SETUP_TEST'),'entire forwarding class is compiler guarded');
  const from=setup.indexOf('internal static void AddEngineEnvironment(');
  const to=setup.indexOf('// Only TEST bank children',from);
  assert.ok(from>0&&to>from,'real engine environment decision reached');
  const method=setup.slice(from,to);
  const gate=method.indexOf('if (!ForwardedCredentials(out token,out key,out account)) return;');
  const forward=method.indexOf('values["BRAIN_SETUP_FINISH_DIAGNOSTICS"]="1";');
  assert.ok(gate>=0&&forward>gate,'diagnostics are enabled only after existing TEST auth');
  const engine=source('ConPtyEngine.cs');
  assert.match(engine,/#if SETUP_TEST\s+TestSetup\.AddEngineEnvironment\(values\);\s+#endif/);
  assert.equal((setup.match(/values\["BRAIN_SETUP_FINISH_DIAGNOSTICS"\]/g)||[]).length,1);
});
