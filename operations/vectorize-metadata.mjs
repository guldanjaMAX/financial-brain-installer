// A create receipt only acknowledges a mutation. Only one list snapshot
// containing every required name and type can release the first writer.
export async function activateMetadataIndexes({
  indexes, list, request, recordExisting, measure = action => action(), onProgress, onListError, onTimeout,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => performance.now(), verifyAttempts = 300,
}) {
  const budget = 15 * 60 * 1000;
  const controller = new AbortController();
  const deadline = now() + budget;
  let missing = indexes, lastError, observed = false, expired = false;
  let timer, heartbeat;
  const timeout = Symbol("activation timeout");
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => { expired = true; reject(timeout); }, budget);
  });
  function check() {
    if (expired || now() >= deadline) throw timeout;
  }
  function report() {
    if (!expired) onProgress?.(observed ? indexes.length - missing.length : undefined);
  }
  function matches(row, { propertyName, indexType }) {
    return row?.propertyName === propertyName && String(row.indexType ?? row.type).toLowerCase() === indexType;
  }
  async function read(initial) {
    let rows;
    try {
      rows = await list(controller.signal);
      if (!Array.isArray(rows)) throw Error("missing metadata index list");
    } catch (error) {
      if (!onListError) throw error;
      onListError(error, initial);
      lastError = error?.message || String(error);
      check();
      report();
      return;
    }
    check();
    missing = indexes.filter(entry => !rows.some(row => matches(row, entry)));
    observed = true;
    lastError = undefined;
    report();
    return rows;
  }
  async function run() {
    const rows = await measure(() => read(true));
    // Only transient failures need another request. Never hold up the first pass.
    let pending = indexes;
    for (let attempt = 1; pending.length; attempt++) {
      if (attempt > 1) {
        check();
        await sleep(3000);
      }
      const retry = [];
      for (const entry of pending) {
        check();
        if (!missing.includes(entry)) {
          // Journaled provisioning must replay even the steps we can skip.
          await recordExisting?.(entry, rows.find(row => matches(row, entry)));
          continue;
        }
        const result = await request(entry, attempt, controller.signal);
        if (result === false) return false;
        if (result === "retry") retry.push(entry);
      }
      pending = retry;
    }
    for (let poll = 0; missing.length; poll++) {
      check();
      if (poll >= verifyAttempts) throw timeout;
      await sleep(3000);
      check();
      await measure(() => read(false));
    }
    return true;
  }
  try {
    // A slow list request must neither silence Setup nor overlap another poll.
    if (onProgress) heartbeat = setInterval(report, 12000);
    return await Promise.race([run(), limit]);
  } catch (error) {
    if (error !== timeout) throw error;
    return onTimeout(missing[0], lastError);
  } finally {
    expired = true;
    controller.abort();
    clearTimeout(timer);
    if (heartbeat !== undefined) clearInterval(heartbeat);
  }
}
