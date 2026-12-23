/** A made-up owner with ten stores, loaded through the real store pull.
 * Today is Tuesday, December 22, 2026, in Phoenix. Nothing here is a real store. */
import { createProductFixture } from '../product-contract-fixture.mjs';
import { runCustomApiWorker } from '../../src/lib/custom-api.js';

export const TODAY = Date.parse('2026-12-22T16:00:00Z');
export const LOADED = '2026-12-21T13:22:00.000Z'; // Monday 6:22 AM in Phoenix
export const TOKEN = ['fixture', 'stores', 'sentinel', '42'].join('-');

export const storeConfig = () => ({
  enabled: true, display_name: 'store dashboard', source: 'store-dashboard',
  base_url: 'https://dashboard.invalid/api/', token_secret: 'CUSTOM_API_TOKEN_STORE_DASHBOARD', cadence_seconds: 86400,
  endpoints: [{ name: 'sales', path: '/sales', row_key: ['store', 'period', 'revenue_stream'], documents: [
    { name: 'monthly', group_by: ['period'], title_template: '{{period}} sales across all stores',
      body_template: '{{period}}: net sales {{sum.net_sales}} across {{row_count}} store and stream rows.\n\n{{rows_table}}',
      aggregates: { net_sales: 'sum', transactions: 'sum', units: 'sum', toys_sold: 'sum' }, formats: { net_sales: 'currency' },
      fields: ['store', 'revenue_stream', 'net_sales', 'transactions', 'units', 'toys_sold'] },
    { name: 'store-history', group_by: ['store'], title_template: '{{store}} sales by month',
      body_template: '{{store}} monthly sales history through {{fetched_date}}.\n\n{{rows_table}}',
      aggregates: { net_sales: 'sum', transactions: 'sum', units: 'sum', toys_sold: 'sum' }, formats: { net_sales: 'currency' },
      fields: ['period', 'net_sales', 'transactions', 'units', 'toys_sold'] },
  ] }],
});

const months = (from, to) => {
  const out = [];
  for (let at = from; at <= to; at = at.endsWith('12-01') ? `${+at.slice(0, 4) + 1}-01-01` : `${at.slice(0, 5)}${String(+at.slice(5, 7) + 1).padStart(2, '0')}-01`) out.push(at);
  return out;
};
const row = (store, period, supplies, services = 100, extra = {}) => [
  { store, period, revenue_stream: 'supplies', net_sales: supplies, transactions: 10, units: 20, toys_sold: 3, ...extra },
  { store, period, revenue_stream: 'services', net_sales: services, transactions: 1, units: 1, toys_sold: 0, ...extra },
];

/** Every total below can be added up by hand: supplies + 100 of services. */
export function storeRows() {
  const rows = [];
  const every = (store, from, to, amount, skip = []) => {
    for (const month of months(from, to)) if (!skip.includes(month)) rows.push(...row(store, month, amount));
  };
  every('Maple Hill', '2025-01-01', '2026-12-01', 1000);
  every('Maple Hill - North Mall', '2026-08-01', '2026-12-01', 3000);
  every('Cedar Point', '2025-01-01', '2026-12-01', 500, ['2026-10-01']); // one hole
  every('Lake City', '2025-01-01', '2026-11-01', 700); // nothing for December yet
  every('Oak Ridge', '2025-01-01', '2026-03-01', 900); // stopped
  every('Q9', '2026-01-01', '2026-12-01', 200);
  for (const name of ['Birch Lane', 'Elm Court', 'Fern Valley', 'Grove Park']) every(name, '2025-06-01', '2026-12-01', 400);
  // Two months that are easy to tell apart.
  for (const item of rows) {
    if (item.store === 'Maple Hill' && item.revenue_stream === 'supplies') {
      if (item.period === '2026-10-01') item.net_sales = 1150.25;
      if (item.period === '2026-11-01') item.net_sales = 1400.75;
    }
  }
  return rows;
}

export async function pullStores(fixture, rows, at = LOADED) {
  for (let step = 0; step < 400; step += 1) {
    const result = await runCustomApiWorker(fixture.env, { now: () => new Date(at),
      fetchImpl: async () => new Response(JSON.stringify({ data: rows }), { headers: { 'content-type': 'application/json' } }) });
    if (result.status === 'completed') return result;
  }
  throw new Error('the made-up pull never finished');
}

export async function storeFixture(t, { rows = storeRows(), config = storeConfig(), pull = true, at = LOADED, zone = 'America/Phoenix' } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: TODAY });
  const fixture = await createProductFixture({ env: { BRAIN_TIMEZONE: zone, CUSTOM_API_TOKEN_STORE_DASHBOARD: TOKEN, CUSTOM_API_CONFIG: JSON.stringify(config) } });
  t.after(() => fixture.close());
  if (pull) await pullStores(fixture, rows, at);
  const key = { 'X-Admin-Key': 'fixture-admin-key' };
  fixture.think = async (q, more = {}) => (await fixture.post('/api/rag/think', { q, ...more }, key)).json();
  fixture.search = async (q, more = {}) => (await fixture.post('/api/rag/unified', { q, ...more }, key)).json();
  return fixture;
}
