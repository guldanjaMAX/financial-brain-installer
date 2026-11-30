const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { mkdtemp, writeFile, unlink, rmdir } = require('node:fs/promises');
const { tmpdir } = require('node:os');

const product = name => import(pathToFileURL(resolve(__dirname, '../../../../product-cli/operations', name)));

test('the kit can use the joined product passkey helper', async () => {
    const { beginInstallerPasskey, readInstallerPasskeyStatus } = await product('installer-passkey.mjs');
    assert.equal(typeof beginInstallerPasskey, 'function');
    assert.equal(typeof readInstallerPasskeyStatus, 'function');
});

test('the product exposes the joined bounded journey', async () => {
    const { runInstallerJourney } = await product('installer-journey.mjs');
    assert.equal(typeof runInstallerJourney, 'function');
});

for (const mode of ['clean', 'source-conflict']) {
    test('fixed public note binds its source before ingest: ' + mode, async t => {
        const root = await mkdtemp(resolve(tmpdir(), 'setup-smoke-fixture-'));
        const manifest = resolve(root, 'fixture-manifest.json');
        await writeFile(manifest, JSON.stringify({brain:{domain:'brain.example.invalid'}}));
        t.after(async () => { await unlink(manifest); await rmdir(root); });
        const { runPublicInstallSmoke } = await import(pathToFileURL(resolve(__dirname, '../../../../product-cli/brain.mjs')));
        const calls = [];
        const run = () => runPublicInstallSmoke(manifest, {
            resolveAdminKey: () => 'fixture-only',
            postReceipt: async receipt => {
                assert.equal(receipt.source, 'install-smoke');
                assert.equal(receipt.kind, 'upload');
                calls.push(receipt.status);
                if (mode === 'source-conflict') throw Error('fixture conflict');
            },
            request: async (target, init) => {
                assert.equal(new URL(target).hostname, 'brain.example.invalid');
                calls.push('ingest');
                const [doc] = JSON.parse(init.body).docs;
                return Response.json({results:[{source_id:doc.source_id, source_type:doc.source_type,
                    doc_uid:doc.source_type + ':' + doc.source_id, status:'created'}]});
            },
            drain: async () => { calls.push('drain'); return {remaining:0}; },
        });
        if (mode === 'source-conflict') {
            await assert.rejects(run, {code:'INSTALL_SMOKE_PRECHECK_FAILED'});
            assert.deepEqual(calls, ['indexing']);
        } else {
            const receipt = await run();
            assert.deepEqual(calls, ['indexing', 'ingest', 'ready', 'drain']);
            assert.equal(receipt.vector_remaining, 0);
        }
    });
}
