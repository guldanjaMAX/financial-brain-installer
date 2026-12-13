#!/usr/bin/env node
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFinishedBrain, targetUpdateProgress } from '../brain.mjs';

// The numbered Setup base owns delivery, staging, recovery and selection.
// Its target child is read-only and writes a single bounded result to stdout.
export async function targetReadback([mode, manifest, phase, ...extra], {
  progress = targetUpdateProgress, finishedBrain = readFinishedBrain,
} = {}) {
  if (mode !== '--target-readback' || !isAbsolute(manifest ?? '') || extra.length ||
      !['initial', 'completed'].includes(phase)) throw new Error('APPROVED_RELEASE_ARGUMENTS');
  const journal = progress(manifest);
  const before = journal.setupCompletion();
  const eligible = before.completion === 'verified' ||
    (phase === 'initial' && before.completion === 'unverified' && before.attempt === null);
  const ready = eligible && (await finishedBrain(manifest)).finished === true;
  const after = journal.setupCompletion();
  return { completion: after.completion,
    finished: ready && before.attempt === after.attempt && before.completion === after.completion };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(await targetReadback(process.argv.slice(2)))); }
  catch {
    console.error('APPROVED_RELEASE_READBACK');
    process.exitCode = 1;
  }
}
