import { writeSync } from 'node:fs';
import { Worker, isMainThread, workerData } from 'node:worker_threads';

const interval = 60_000;
const waiting = 'Still checking your Brain. Please keep this window open.';

// A main-thread interval and Worker.stdout both wait for the main event loop.
// Write only the fixed reminder to the CLI descriptor, even during spawnSync.
if (!isMainThread && workerData?.finalChecks instanceof SharedArrayBuffer) {
  const done = new Int32Array(workerData.finalChecks);
  while (Atomics.wait(done, 0, 0, interval) === 'timed-out' && !Atomics.load(done, 0)) {
    try { writeSync(1, waiting + '\n'); } catch { break; }
  }
}

function scheduleReminder(tick, ms) {
  const done = new Int32Array(new SharedArrayBuffer(4));
  let timer;
  const fallback = () => {
    if (Atomics.load(done, 0)) return;
    timer = setInterval(tick, ms);
    timer.unref();
  };
  try {
    const worker = new Worker(new URL(import.meta.url), {
      env: {}, execArgv: [], workerData: {finalChecks: done.buffer},
    });
    worker.on('error', fallback);
    worker.unref();
  } catch { fallback(); }
  return () => {
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
    clearInterval(timer);
  };
}

export function startFinalChecks({write = console.log, schedule = scheduleReminder} = {}) {
  let stopped = false;
  const print = line => {
    try { if (!stopped) write(line); } catch { /* Output cannot decide the update. */ }
  };
  print('Starting the final checks on your Brain. This can take several minutes.');
  const cancel = schedule(() => print(waiting), interval);
  return () => {
    if (stopped) return;
    stopped = true;
    cancel();
  };
}
