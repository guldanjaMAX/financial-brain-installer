'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=process.env.INSTALLER_REVIEW_ROOT||path.resolve(__dirname,'..');
test('masked key child shares the prepared proxy while retaining the fixed credential-free environment',()=>{
 const source=fs.readFileSync(path.join(root,'source/setup-exe/SetupAnthropicKey.cs'),'utf8');
 assert.ok(source.includes('start.EnvironmentVariables.Clear();'),'real child environment decision reached');
 assert.match(source,/foreach \(var pair in EngineSession\.NarrowEnvironment\(\)\)/);
 assert.match(source,/start.EnvironmentVariables\[pair.Key\] = pair.Value/);
 assert.ok(source.indexOf('EngineSession.NarrowEnvironment()')<source.indexOf('Process.Start(start)'));
 const engine=fs.readFileSync(path.join(root,'source/setup-exe/ConPtyEngine.cs'),'utf8');
 assert.match(engine,/GetEnvironmentVariable\("BRAIN_SETUP_PROXY"\) != "v1"/);
 assert.doesNotMatch(engine,/"NODE_OPTIONS"|"ANTHROPIC_API_KEY"|"OPENAI_API_KEY"/);
});
