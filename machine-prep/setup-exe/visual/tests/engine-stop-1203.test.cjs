'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'../source/setup-exe');
const read=name=>fs.readFileSync(path.join(root,name),'utf8');
test('engine recovery reaches the diagnostic writer before the one-shot result closes',()=>{
  const host=read('VisualHost.cs'),setup=read('SetupTest.cs');
  assert.match(host,/TestSetup\.Active\.CompleteRecovery\(reason\)/);
  assert.match(setup,/internal void CompleteRecovery\(string reason\)/);
  assert.ok(setup.indexOf('EngineDiagnostics.Write(resultPath')<setup.indexOf('Complete(false, "", "recover:"'));
  assert.match(setup,/fields\["engineStop"\]=engineStop/);
  assert.match(setup,/TestEngineDiagnostics\.Validate\(Obj\(receipt\["engineStop"\]\)\)/);
});
test('actual exit mapping table has conservative Windows classes and closed reasons',()=>{
  const setup=read('SetupTest.cs');
  const table=setup.match(/internal static string ExitClass\(int\? code\)([\s\S]*?)internal void NoteExit/);
  assert.ok(table,'production classification decision exists');
  // Interpret only the literal case/return table, not a second implementation of the mapping.
  const groups=[...table[1].matchAll(/((?:\s*case 0x[0-9A-F]+u:)+)\s*return "([a-z-]+)";/g)];
  const classes=new Map(groups.flatMap(g=>[...g[1].matchAll(/0x([0-9A-F]+)u/g)].map(m=>[parseInt(m[1],16),g[2]])));
  assert.ok(classes.size>=10,'nonempty native switch table reached');
  for(const [code,expected] of [[0xC0000005,'crash'],[0xC0000409,'crash'],[0xC00000FD,'crash'],
    [0xC0000017,'oom'],[0xC000009A,'oom'],[0x8007000E,'oom'],[0xC000013A,'killed']])
    assert.equal(classes.get(code),'engine-exit-code-'+expected);
  assert.match(table[1],/!code\.HasValue\) return "engine-exit-code-unavailable"/);
  assert.match(table[1],/code\.Value == 0\) return "engine-exit-code-zero"/);
  assert.match(table[1],/default: return "engine-exit-code-nonzero"/);
  assert.equal(classes.has(137),false,'a generic exit is not proof of OOM');
  for(const value of classes.values())assert.match(value,/^[a-z][a-z-]{1,63}$/);
});
test('TEST engine captures terminal and exit before invoking the existing broker callback',()=>{
  const engine=read('ConPtyEngine.cs'),host=read('VisualHost.cs');
  assert.match(host,/TestDiagnostics = TestSetup\.Active == null \? null : TestSetup\.Active\.EngineDiagnostics/);
  assert.match(engine,/launch\.TestDiagnostics/);
  assert.match(engine,/diagnostics\.Append\(text, count\);/);
  assert.match(engine,/diagnostics\.NoteExit\(code\);[\s\S]*?onExit\(code\)/);
  assert.ok(engine.indexOf('diagnostics.NoteExit(code)')<engine.indexOf('var session = new EngineSession'));
});
test('window loss and process failure are independent observed host signals',()=>{
  const host=read('VisualHost.cs'),journey=read('SetupTestJourney.cs');
  assert.match(host,/core\.ProcessFailed \+= delegate \{ if \(CurrentView\(generation\) && TestSetup\.Active != null\)/);
  assert.ok(host.indexOf('EngineDiagnostics.NoteProcessFailed()')<host.indexOf('core.ProcessFailed += async delegate'),
    'signal is recorded before the recovery subscriber can close the result');
  assert.match(host,/if \(!CurrentView\(generation\)\) return;\s*#if SETUP_TEST[\s\S]*?NoteWindowLost\(\)/);
  assert.match(journey,/core\.ProcessFailed\+=delegate \{ setup\.EngineDiagnostics\.NoteProcessFailed\(\); \}/);
});
test('sidecar is bounded, redacted, fixed sibling and single-write; failure preserves recovery',()=>{
  const setup=read('SetupTest.cs');
  assert.match(setup,/const int MaxLines = 40, MaxLine = 256/);
  assert.match(setup,/new char\[MaxLine\]/);
  assert.match(setup,/if \(lines\.Count == MaxLines\) \{ lines\.Dequeue\(\); truncated = true; \}/);
  assert.match(setup,/resultPath \+ "\.engine-exit\.json"/);
  assert.match(setup,/FileMode\.CreateNew, FileAccess\.Write, FileShare\.None/);
  assert.match(setup,/catch \{ status = "engine-log-write-failed"; \}/);
  assert.match(setup,/return "\[engine output redacted\]"/);
  assert.match(setup,/ContainsSecret\(text\)/);
  assert.match(setup,/lock \(gate\)/);
});
