import '../helpers/credential-helper-guard.cjs';
import { finishForwardFixture } from './finish-forward-1205.mjs';
const [root, schema, setupMade, stop, reopen] = process.argv.slice(2);
const cleanups = [];
const t = { after: fn => cleanups.push(fn), mock: { method(object, name, replacement) { object[name] = replacement; } } };
const f = finishForwardFixture(t, { root, schema: Number(schema), setupMade: setupMade === 'yes', reopen: reopen === 'yes' });
f.options.lifecycleLockWaitMs = 0;
f.options.updateProgressOptions.afterCheckpoint = async phase => {
  if (phase !== stop) return;
  process.send({ phase });
  await new Promise(() => { setInterval(() => {}, 1000); });
};
try {
  await f.run();
  process.send({ done: f.state().enabled && f.transaction() === null &&
    Object.values(f.assistants).every(v => v === f.recordedVersion()),
    amount: f.db.prepare("SELECT amount_minor FROM fin_transactions WHERE txn_uid='fixture-txn'").get().amount_minor,
    schema: f.db.prepare('SELECT MAX(version) n FROM schema_migrations').get().n,
    acceptance: f.reports.at(-1)?.passed === true, witness_unchanged: f.witnessUnchanged() });
} catch (error) {
  // Only a closed error code crosses the process boundary, never raw output.
  process.send({ failed: error.supportCode ?? error.code ?? 'update-failed' });
  process.exitCode = 1;
} finally {
  for (const cleanup of cleanups.reverse()) cleanup();
  process.disconnect();
}
