import {createHash} from 'node:crypto';

// A fresh D1 has a new provider ID even when the owner reuses the Brain name.
// Derive the default from that durable creation identity: no deleted Vectorize
// name reuse, no new nonce/checkpoint, and no rotation during an interrupted run.
export function freshVectorizeIndexName(slug, databaseId) {
  if (typeof databaseId !== 'string' || !databaseId) throw new Error('D1 creation identity required');
  const suffix = createHash('sha256').update(databaseId).digest('hex').slice(0,24);
  return `${`${slug || 'client'}-brain`.slice(0,38)}-${suffix}`;
}

// Installer checkpoints predate unique names. Accept the legacy exact name or
// the exact name tied to this saved database, never an arbitrary suffix match.
export function installerVectorizeIndexMatches(indexName, slug, databaseId) {
  return indexName === `${slug}-brain` ||
    typeof databaseId === 'string' && databaseId.length > 0 &&
    indexName === freshVectorizeIndexName(slug,databaseId);
}
