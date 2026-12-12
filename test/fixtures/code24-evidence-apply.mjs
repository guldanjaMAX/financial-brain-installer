import { fileURLToPath } from 'node:url';
import { assertSetupUpdateApplication } from '../../operations/installed-active-runtime.mjs';

const [, , , manifestPath] = process.argv;
try {
  assertSetupUpdateApplication({ manifestPath, environment: process.env }, fileURLToPath(import.meta.url));
} catch (error) {
  if (error.code !== 'APPROVED_RELEASE_INCOMPLETE') throw error;
  process.exitCode = 1;
}
