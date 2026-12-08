import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
test('reviewed bundle manifest follows the product root version without changing bundles',()=>{
  const read=name=>JSON.parse(readFileSync(new URL('../'+name,import.meta.url)));
  const pkg=read('package.json'), lock=read('package-lock.json'), manifest=read('privacy/reviewed-package-bundles.json');
  assert.ok(manifest.bundles.length===10,'all reviewed bundle decisions reached');
  assert.equal(manifest.root_package.name,pkg.name);
  assert.equal(manifest.root_package.version,pkg.version);
  assert.equal(manifest.root_package.version,lock.packages[''].version);
});
