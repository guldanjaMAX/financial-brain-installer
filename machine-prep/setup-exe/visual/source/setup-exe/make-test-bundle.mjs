#!/usr/bin/env node
// One renderer and CLI implementation for both source entrypoints.
import { makeTestBundle } from '../../../make-test-bundle.mjs';
makeTestBundle(process.argv.slice(2)).catch(e=>{console.error('FAIL '+(e.code||e.message));process.exitCode=2;});
