import { sha256Hex } from './auth-store.js';
import { MonthlyPackError, monthlyPackSelection, normalizeMonthlyPack } from './monthly-report-pack.js';

const selectionKey = input => sha256Hex(JSON.stringify(monthlyPackSelection(input)));

async function decodePack(row) {
  if (!row) return null;
  const pack = JSON.parse(row.pack_json);
  if (await sha256Hex(row.pack_json) !== row.digest) throw new MonthlyPackError('report_pack_readback_failed');
  return { ...pack, digest: row.digest };
}

export async function readMonthlyPack(env, input, { revision } = {}) {
  const key = await selectionKey(input);
  const row = revision === undefined ? await env.DB.prepare(`SELECT r.digest,r.pack_json
    FROM qbd_monthly_report_current c JOIN qbd_monthly_report_revisions r ON r.digest=c.digest
    JOIN sources s ON s.name=r.source AND s.kind='upload' WHERE c.scope_key=?1`).bind(key).first()
    : await env.DB.prepare(`SELECT r.digest,r.pack_json FROM qbd_monthly_report_revisions r
      JOIN sources s ON s.name=r.source AND s.kind='upload' WHERE r.scope_key=?1 AND r.revision=?2`).bind(key, revision).first();
  return decodePack(row);
}

export async function readMonthlyPackByDigest(env, digest) {
  const row = await env.DB.prepare(`SELECT r.digest,r.pack_json FROM qbd_monthly_report_revisions r
    JOIN sources s ON s.name=r.source AND s.kind='upload' WHERE r.digest=?1`).bind(digest).first();
  return decodePack(row);
}

export async function readMonthlyAnswerPacks(env, { companyId, month, basis, source }) {
  const { results } = await env.DB.prepare(`SELECT r.digest,r.pack_json
    FROM qbd_monthly_report_revisions r JOIN qbd_monthly_report_current c ON c.digest=r.digest
    JOIN sources s ON s.name=r.source AND s.kind='upload'
    WHERE r.company_id=?1 AND json_extract(r.pack_json,'$.month')=?2 AND json_extract(r.pack_json,'$.basis')=?3
      AND json_extract(r.pack_json,'$.filters')='All' AND (?4 IS NULL OR r.source=?4)
    ORDER BY r.digest LIMIT 2`).bind(companyId, month, basis, source ?? null).all();
  return Promise.all(results.map(decodePack));
}

function receipt(pack, status) {
  return { status, revision: pack.revision, digest: pack.digest, missing: pack.missing, notApplicable: pack.notApplicable,
    reports: pack.reports.map(({ kind, rows, originals, referenceOnly }) => ({ kind, referenceOnly, rows: rows.length,
      originals: originals.map(({ name, contentHash, locations }) => ({ name, contentHash, locations })) })) };
}

function revisionFollows(previous, next) {
  if (!previous) return next.revision === 1;
  if (previous.revision + 1 !== next.revision) return false;
  return previous.reports.every(report => {
    const candidate = next.reports.find(row => row.kind === report.kind);
    if (!candidate || (!report.referenceOnly && candidate.referenceOnly)) return false;
    if (candidate.originals[0].exportedAt < report.originals[0].exportedAt) return false;
    if (candidate.originals[0].exportedAt > report.originals[0].exportedAt) return true;
    return JSON.stringify(candidate.rows) === JSON.stringify(report.rows);
  });
}

export async function storeMonthlyPack(env, input, options) {
  const pack = await normalizeMonthlyPack(input, options);
  const { digest, ...body } = pack;
  const { company, revision } = body;
  const key = await selectionKey(pack);
  const existing = await readMonthlyPack(env, pack, { revision });
  if (existing?.digest === digest) return receipt(existing, 'replayed');
  const previous = await readMonthlyPack(env, pack);
  if (existing || !revisionFollows(previous, pack)) throw new MonthlyPackError('report_revision_conflict');

  // The comparison with the current pointer is in the write statement so a
  // competing writer cannot activate a pack validated against an older head.
  const write = await env.DB.prepare(`INSERT INTO qbd_monthly_report_revisions
    (source,company_id,company_name,scope_key,revision,digest,pack_json)
    SELECT s.name,?2,?3,?4,?5,?6,?7 FROM sources s WHERE s.name=?1 AND s.kind='upload'
      AND COALESCE((SELECT digest FROM qbd_monthly_report_current WHERE scope_key=?4),'')=?8
      AND NOT EXISTS (SELECT 1 FROM qbd_monthly_report_revisions WHERE
        (source=?1 AND (company_id<>?2 OR company_name<>?3)) OR (company_id=?2 AND source<>?1))
      AND COALESCE((SELECT event FROM source_events WHERE source_name=s.name AND event IN ('retired','registered','forget')
        ORDER BY id DESC LIMIT 1),'registered')<>'retired'
    ON CONFLICT(scope_key,revision) DO NOTHING`).bind(company.source, company.id, company.name, key,
    revision, digest, JSON.stringify(body), previous?.digest ?? '').run();
  const saved = await readMonthlyPack(env, pack, { revision });
  if (saved?.digest !== digest) throw new MonthlyPackError('report_source_or_revision_conflict');
  return receipt(saved, Number(write.meta?.changes) === 0 ? 'replayed' : 'accepted');
}
