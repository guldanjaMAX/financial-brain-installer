// The ACCJOIN archive shape stresses the exact newest Gmail/Drive ordering.
export const archiveDocumentsSql = `WITH RECURSIVE ids(n) AS (
  VALUES(?) UNION ALL SELECT n+1 FROM ids WHERE n<?
)
INSERT INTO documents(doc_uid,source,source_id,title,document_date,ingested_at,content_hash)
SELECT 'archive-'||n, CASE WHEN n%2=0 THEN 'gmail' ELSE 'drive' END,
  'archive-'||n, 'Synthetic archive', CASE WHEN n%5=0 THEN NULL ELSE n-1 END, n, 'archive-'||n
FROM ids`;

export const fullScale = process.env.ACCSOLVE_FULL_SCALE === '1';
