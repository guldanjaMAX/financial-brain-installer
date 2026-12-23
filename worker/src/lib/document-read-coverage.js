// Revision identity is bound to the exact record, rather than exporting the
// corpus dedupe hash. Missing revision proof never earns complete coverage.
export async function documentEvidenceRevision(id, hash) {
  if (!id || !/^[a-f0-9]{64}$/.test(String(hash || ''))) return null;
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(`${id}\u0000${hash}`));
  return [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
}

/**
 * What nobody could read in a stored record, in words ("page 7 and parts of
 * page 2"), taken from the marks its own text carries. Null when there are none.
 */
export function unreadParts(chunks) {
  const lost=new Set(), gaps=new Set();
  let page=0;
  for (const {text} of chunks) {
    const marks=[...String(text || '').matchAll(/\[\[page (\d+)(: could not be read)?|\[\[\s*unreadable\s*\]\]/gi)];
    // A chunk opens with the end of the one before. If a page heading comes
    // round again in it, the marks above that heading were already counted.
    const heading=marks.findIndex(mark=>mark[1]);
    const repeated=heading>0 && marks[heading].index<700 && Number(marks[heading][1])<=page ? heading : 0;
    for (const mark of marks.slice(repeated)) {
      if (!mark[1]) gaps.add(page);
      else if (page=Number(mark[1]), mark[2]) lost.add(page);
    }
  }
  const pages=set=>{
    const runs=[];
    for (const n of [...set].sort((a,b)=>a-b)) runs.at(-1)?.[1]===n-1 ? runs.at(-1)[1]=n : runs.push([n,n]);
    const names=runs.flatMap(([from,to])=>to-from>1 ? [`${from} to ${to}`] : from===to ? [from] : [from,to]);
    if (names.length>8) return `${set.size} pages between ${runs[0][0]} and ${runs.at(-1)[1]}`;
    return `page${set.size>1?'s':''} ${[names.slice(0,-1).join(', '),names.at(-1)].filter(Boolean).join(' and ')}`;
  };
  const whole=gaps.delete(0);
  return [lost.size && pages(lost), whole && 'some of the text', gaps.size && `parts of ${pages(gaps)}`].filter(Boolean).join(' and ') || null;
}

export function storedReadCoverage({id,revision,chunks,total,bounded=false,servedFrom=0,servedThrough=null,totalChars=null}) {
  const unread=unreadParts(chunks);
  const indices=chunks.map(c=>c.chunk_ix);
  const contiguous=indices.length>0 && indices.every((ix,i)=>Number.isSafeInteger(ix)&&ix===i);
  const allStored=Boolean(revision) && contiguous && !bounded && Number(total)===chunks.length;
  const servedAll=servedFrom===0 && (totalChars===null || servedThrough===totalChars);
  return {document_id:id,revision,kind:allStored&&servedAll?'whole_stored_record':'excerpt',
    stored_text_complete:allStored&&servedAll,source_complete:false,
    source_coverage:'extraction_and_original_page_coverage_unverified',
    chunk_indices:indices,expected_stored_chunks:Number.isSafeInteger(Number(total))?Number(total):null,
    contiguous,omitted_stored_chunks:Math.max(0,Number(total)-chunks.length)||0,
    ...(unread?{unread_parts:unread}:{}),
    served_from:servedFrom,served_through:servedThrough,total_chars:totalChars,
    thread_complete:false};
}
