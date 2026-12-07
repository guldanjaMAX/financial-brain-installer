#!/usr/bin/env node
/** Offline release admission; trusted CI variables carry operator evidence. */
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { installedCanaryBuildId,readCanaryPolicy,releaseCanaryGate } from '../operations/real-brain-canary.mjs';

export function runReleaseCanaryGate({directory=fileURLToPath(new URL('../',import.meta.url)),environment=process.env,write=console.log}={}) {
  try {
    const policy=readCanaryPolicy(directory);
    const targets=JSON.parse(environment.BRAIN_CANARY_TARGETS_JSON??'null');
    const receipts=JSON.parse(environment.BRAIN_CANARY_RECEIPTS_JSON??'[]');
    const result=releaseCanaryGate({buildId:installedCanaryBuildId(directory),policy,targets,receipts});
    for(const issue of result.issues) write(issue.reason_code);
    if(result.passed) write('REAL_BRAIN_CANARY_GATE_PASSED');
    return result.passed?0:1;
  } catch { write('REAL_BRAIN_CANARY_GATE_INVALID'); return 1; }
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) process.exitCode=runReleaseCanaryGate();
