import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';
import * as bankCurrent from '../src/lib/bank-current.js';
import * as bankWords from '../src/lib/bank-words.js';

// Render the same presentation modules the owner app uses, with a fixed clock.
export function bankSettingsHarness(now) {
  class Clock extends Date { static now() { return Date.parse(now); } }
  const React = { Fragment: 'fragment', createElement: (tag, props, ...children) =>
    typeof tag === 'function' ? tag({ ...props, children }) : { tag, props, children } };
  const load = (path, loader, dependencies = {}) => {
    const source = readFileSync(new URL(`../../frontend/src/${path}`, import.meta.url), 'utf8');
    const module = { exports: {} };
    runInNewContext(transformSync(source, { loader, format: 'cjs', jsx: 'transform' }).code, {
      module, exports: module.exports, React, Date: Clock,
      require(name) {
        assert.ok(Object.hasOwn(dependencies, name), `Unhandled presentation dependency ${name}`);
        return dependencies[name];
      },
    });
    return module.exports;
  };
  const outcome = load('lib/bank-outcome.ts', 'ts', { '../../../worker/src/lib/bank-current.js': bankCurrent, '../../../worker/src/lib/bank-words.js': bankWords });
  const row = load('components/BankConnectionRow.tsx', 'tsx', {
    '../lib/bank-outcome': outcome, './ui': { Confirm: 'confirm', Row: 'row' },
  });
  const { BankConnectionsSection } = load('components/Banks.tsx', 'tsx', {
    react: React, '../lib/api': {}, '../lib/bank-outcome': outcome, './BankConnectionRow': row,
  });
  return { BankConnectionsSection, bankRowOutcome: outcome.bankRowOutcome };
}
