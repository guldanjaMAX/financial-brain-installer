import { lstatSync } from 'node:fs';

// Allow for cold process startup under load. Never infer a timeout from an
// exit status, a signal alone, localized diagnostics, or incomplete output.
export const LOCAL_CHECK_MS = 60_000;
export class LocalCheckTimeout extends Error {
  constructor() {
    super('A check on this computer timed out. Wait a minute, then try again.');
    this.code = 'ETIMEDOUT';
  }
}

// For repeatable path operations, pin the object before the first attempt.
// Never authorize replay on a replacement, a link or an unidentifiable target.
export function guardLocalRetry(path) {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  return () => {
    const after = lstatSync(path, { bigint: true });
    if (!before?.ino || before.dev !== after.dev || before.ino !== after.ino ||
        before.birthtimeNs !== after.birthtimeNs || before.isSymbolicLink() || after.isSymbolicLink() ||
        !(before.isDirectory() && after.isDirectory() ||
          before.isFile() && after.isFile() && before.nlink === 1n && after.nlink === 1n)) {
      throw new Error('The local check target changed.');
    }
  };
}

// Opt in only for observations and repeatable operations. Leave interpretation
// of a real child failure to the caller. Discard even apparently valid partial
// output on timeout, including native buffers that can contain private data.
export function runLocalCheck(run, command, args, options, { retry = true, beforeRetry } = {}) {
  for (let attempt = 0; ; attempt++) {
    let result;
    try { result = run(command, args, options); }
    catch (error) {
      if (error?.code !== 'ETIMEDOUT' && error?.errno !== 'ETIMEDOUT') throw error;
      result = { error, stdout: error.stdout, stderr: error.stderr };
    }
    if (result?.error?.code !== 'ETIMEDOUT' && result?.error?.errno !== 'ETIMEDOUT') return result;
    for (const bytes of [result.stdout, result.stderr]) if (Buffer.isBuffer(bytes)) bytes.fill(0);
    if (attempt || !retry) {
      return {status: null, signal: result.signal, error: new LocalCheckTimeout(), stdout: '', stderr: ''};
    }
    beforeRetry?.();
  }
}

// Replaying bootout, bootstrap or kickstart could change an already-updated
// job or start a second importer. Keep the existing reconciliation path.
export const launchctlRead = args => ['print', 'list', 'print-disabled'].includes(args[0]);
