import { fileURLToPath } from 'node:url';
import { assertSetupUpdateApplication } from '../../operations/installed-active-runtime.mjs';

const [, , , manifestPath] = process.argv;
assertSetupUpdateApplication({ manifestPath, environment: process.env }, fileURLToPath(import.meta.url));
