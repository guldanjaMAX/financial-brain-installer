// On the 22nd the running month holds 22 days. Set against a whole earlier
// month it tells the owner that sales fell when they may not have.
import test from 'node:test';
import assert from 'node:assert/strict';
import { moneyGuideFor } from '../src/lib/money-query-contract.js';

test('the monthly recipe says how to compare a month that is not over', () => {
  const examples = moneyGuideFor({ section: 'examples', now: Date.parse('2026-12-22T12:00:00Z') });
  const rule = examples.split('\n').find(line => line.startsWith('Monthly:'));
  assert.match(rule, /month that is not over .*same days of the earlier month/i);
  assert.match(rule, /earlier month in full/i, 'the whole earlier month is still given');
  assert.match(examples, /Today is 2026-12-22/, 'the reader can tell that the month is not over');
});
