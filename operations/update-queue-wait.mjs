import { performance } from "node:perf_hooks";

const WAIT_MS = 4 * 60_000;
// Fresh Setup can have queued work before its projection has a bootstrap-v2 receipt.
const SETUP_WAIT_MS = 10 * 60_000;
const SAMPLE_MS = 60_000;
const sleepFor = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function duration(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const rounded = Math.ceil(minutes / 5) * 5;
  const hours = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return `${hours} hour${hours === 1 ? "" : "s"}${rest ? ` ${rest} minutes` : ""}`;
}

export function canWaitForUpdateQueue(receipt) {
  return receipt === null || (receipt.paused_for_upgrade !== true &&
    receipt.drain_mode_unknown !== true && !receipt.projection_recovery && !receipt.queue_read_from_database);
}

/** Sample the normal background drain. A lower bound or a stalled sample cannot give an ETA. */
export function createUpdateQueueWait({
  now = () => performance.now(),
  sleep = sleepFor,
  log = console.log,
  setupBeforeLoads = false,
} = {}) {
  let remaining = setupBeforeLoads === true ? SETUP_WAIT_MS : WAIT_MS;
  let announced = false;
  return async function waitForQueue(first, read, { scheduled = false } = {}) {
    let last = first;
    const started = now();
    let estimate = null;
    const indexTime = () => estimate === null
      ? "Indexing has no reliable time estimate yet."
      : `Indexing has about ${duration(estimate)} left at the current pace.`;
    const announce = () => {
      if (announced || scheduled) return;
      announced = true;
      log(`Your Brain is finishing its search queue. ${indexTime()} I'll wait here for it to clear.`);
    };
    for (let waited = 0; !scheduled && waited + SAMPLE_MS <= remaining;) {
      await sleep(SAMPLE_MS);
      let current;
      try { current = await read(); }
      catch (error) {
        if (error?.retryable !== true) throw error;
        current = null;
      }
      waited = Math.max(waited + SAMPLE_MS, now() - started);
      if (current && (!canWaitForUpdateQueue(current) || (current.pending === 0 && !current.pending_is_capped))) {
        if (canWaitForUpdateQueue(current) && !announced) {
          announced = true;
          log(`Your Brain finished indexing in about ${duration(waited)}. Continuing the update.`);
        }
        remaining = Math.max(0, remaining - waited);
        return { receipt: current };
      }
      estimate = first && current && !first.pending_is_capped && !current.pending_is_capped && first.pending > current.pending
        ? current.pending * waited / (first.pending - current.pending)
        : null;
      last = current;
      if (estimate !== null && estimate > remaining - waited) break;
      // A capped queue cannot give a reliable short estimate. Give an exact
      // stalled queue the rest of the window since cron progress comes in batches.
      if (current?.pending_is_capped) break;
      announce();
    }
    return { receipt: last, pendingMessage: indexTime() };
  };
}
