import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transformSync } from 'esbuild';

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
  const api = {};
  const inventory = load('lib/bank-inventory.ts', 'ts', { './api': api });
  const outcome = load('lib/bank-outcome.ts', 'ts', { './bank-inventory': inventory });
  const row = load('components/BankConnectionRow.tsx', 'tsx', {
    '../lib/bank-inventory': inventory, '../lib/bank-outcome': outcome, './ui': { Confirm: 'confirm' },
  });
  const { BankConnectionsSection } = load('components/Banks.tsx', 'tsx', {
    react: React, '../lib/api': api, '../lib/bank-inventory': inventory, '../lib/bank-outcome': outcome, './BankConnectionRow': row,
  });
  return { BankConnectionsSection, bankRowOutcome: outcome.bankRowOutcome };
}
