import {setupCreationStopped} from './setup-creation.mjs';

export const METADATA_INDEX_WAIT_MS = 10 * 60 * 1000;
const mustPropagate = error => setupCreationStopped(error) || error?.recoverySafeAfterProvisionRefusal === true;

// Wrangler enqueues each metadata mutation and reads metadataIndexes separately.
// https://github.com/cloudflare/workers-sdk/tree/main/packages/wrangler/src/vectorize
// https://developers.cloudflare.com/vectorize/reference/metadata-filtering/
// Request every missing property before waiting: a slow first property must not
// prevent the other five from even entering Cloudflare's activation queue.
// Only a complete, same-response inventory permits the first vector write.
export async function ensureVectorizeMetadataIndexes({indexes, list, request,
  now = () => performance.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log = line => process.stderr.write(line + '\n'), budgetMs = METADATA_INDEX_WAIT_MS,
}) {
  const inventory = rows => Array.isArray(rows) ? rows : [];
  const active = (rows, index) => inventory(rows).some(row => row?.propertyName === index.propertyName &&
    String(row.indexType || row.type).toLowerCase() === index.indexType);
  const readyCount = rows => indexes.filter(index => active(rows, index)).length;
  let initial = [];
  try { initial = await list(); }
  catch (error) { if (mustPropagate(error)) throw error; }
  for (const index of indexes) if (!active(initial, index)) await request(index);
  if (readyCount(initial) === indexes.length) return true;

  const start = now(), deadline = start + budgetMs;
  let nextProgress = start + 30000;
  for (;;) {
    let ready = 0;
    try { ready = readyCount(await list()); }
    catch (error) { if (mustPropagate(error)) throw error; }
    const observed = now();
    if (observed >= nextProgress) {
      log(`Cloudflare is still preparing search filters, ${ready} of ${indexes.length} ready, this can take a few minutes`);
      nextProgress = observed + 30000;
    }
    if (ready === indexes.length) return true;
    if (observed >= deadline) break;
    await sleep(Math.min(3000, deadline - observed));
  }
  throw Object.assign(new Error(
    'Cloudflare is still preparing search filters. Your saved progress is kept; choose Try again or rerun the same command to continue.'
  ), {code:'SETUP_METADATA_INDEX_WAIT', reason:'metadata-index-wait'});
}
