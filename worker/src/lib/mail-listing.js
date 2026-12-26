/**
 * The saved mail of every connected mailbox, in the order it came in.
 *
 * One statement answers all of it: which mail is the newest, how many came in
 * on a day, which of them cannot be read yet and when each mailbox was last
 * loaded. D1 runs one statement at a time, so a second look would have to wait
 * for the first, and a slow one would push the mail itself out of the answer.
 */
import { customApiVisibilitySql, readWithCustomApiVisibility } from './custom-api-visibility.js';
import { scopeIsUnrestricted } from './grants.js';
import { NEWEST_MAIL_WINDOW } from './mail-question.js';
import { currentMemorySql } from './memory-supersession.js';
import { activeChunkSql } from './retained-ingest.js';
import { SOURCE_ARRIVAL_COLUMNS, goodLoadSql, mailLoad, sourceArrivals } from './source-arrivals.js';
import { MAIL_CHANNEL, documentAccessSql, mailArrivalSql, narrowingFilterSql, retrievalCandidateProjection, scopeSql } from './store-d1.js';

export const MAIL_KINDS = Object.freeze(['gmail', 'imap', 'microsoft']);
// Only the mailbox itself can say when a message came in. The date a sender
// wrote into a message, or the day a file was saved, cannot.
export const MAIL_CLOCKS = Object.freeze(['gmail_internal', 'imap_internaldate', 'provider', 'microsoft:provider_timestamp']);
// Counting one period stops here, and the answer then says "at least". The
// newest mail needs far fewer rows, however large the mailbox is.
const MAIL_COUNT_LIMIT = 50_000;
const NEWEST_LOOKBACK = 2_000;
// A load that never reported back is running for this long at most.
const OPEN_LOAD_MS = 2 * 86_400_000;

const quoted = values => values.map(value => `'${value.replaceAll("'", "''")}'`).join(',');
// The same names that connectors/imap.mjs reads as sent, drafts, bin and junk,
// and Microsoft's own words for those folders.
const NOT_DELIVERED = quoted(['sent', 'sent items', 'sent mail', 'sent messages', 'sentitems', 'enviados', 'elementos enviados', 'gesendet', 'gesendete elemente',
  'envoyés', 'messages envoyés', 'posta inviata', 'verzonden', 'outbox', 'drafts', 'draft', 'borradores', 'entwürfe', 'brouillons', 'bozze', 'concepten',
  'trash', 'deleted', 'deleted items', 'deleteditems', 'deleted messages', 'papelera', 'papierkorb', 'corbeille', 'cestino', 'prullenbak',
  'junk', 'junk email', 'junkemail', 'junk e-mail', 'spam', 'bulk', 'bulk mail', 'correo no deseado', 'unerwünscht', 'indésirables', 'posta indesiderata', 'ongewenst']);

const messageId = `CASE WHEN d.source_id = json_extract(d.meta,'$.part_of') || '#part' ||
    json_extract(d.meta,'$.part') || 'of' || json_extract(d.meta,'$.part_count')
  THEN json_extract(d.meta,'$.part_of') ELSE d.source_id END`;
// Mail that an older version saved without labels may well be in the inbox.
const gmailLabel = "(json_type(d.meta,'$.labels') IS NULL OR EXISTS (SELECT 1 FROM json_each(d.meta,'$.labels') WHERE value='INBOX'))";
const imapFolder = "lower(coalesce(json_extract(d.meta,'$.folder'),''))";
const outlookFolder = "lower(coalesce(json_extract(d.meta,'$.folder_id'),''))";
const path = `replace(replace(${imapFolder},'.','/'),'\\','/')`;
const lastName = `replace(${path},rtrim(${path},replace(${path},'/','')),'')`;
const inInbox = { gmail:gmailLabel, imap:`${imapFolder}='inbox'`, microsoft:`${outlookFolder} IN ('','inbox')` };

// Mail that was delivered to the owner: never a sent copy, a draft, or mail
// that is in the bin, in spam or gone from the mailbox. Check this before the
// limit and again on the authorized read, even if the text is unchanged.
const received = {
  gmail: inbox => `json_extract(d.meta,'$.extracted_as')='gmail' AND (json_type(d.meta,'$.labels') IS NULL OR
      (json_type(d.meta,'$.labels')='array' AND NOT EXISTS (
        SELECT 1 FROM json_each(d.meta,'$.labels') WHERE value IN ('SENT','DRAFT','SPAM','TRASH'))
        ${inbox ? 'AND ' + inInbox.gmail : ''}))
    AND NOT EXISTS (SELECT 1 FROM refresh_history_items gone WHERE gone.source=d.source AND gone.item_id=${messageId}
      AND gone.state='blocked' AND gone.obligation='GMAIL_CLOUD_CURRENT_STATE_PENDING')`,
  imap: inbox => `json_extract(d.meta,'$.extracted_as')='imap' AND ${lastName} NOT IN (${NOT_DELIVERED})
    ${inbox ? 'AND ' + inInbox.imap : ''}`,
  microsoft: inbox => `d.source_id LIKE 'outlook:message:%' AND ${outlookFolder} NOT IN (${NOT_DELIVERED})
    ${inbox ? 'AND ' + inInbox.microsoft : ''}
    AND NOT EXISTS (SELECT 1 FROM documents gone WHERE gone.doc_uid=d.source||':status:'||d.source_id AND gone.deleted_at IS NULL
      AND CASE WHEN json_valid(gone.meta) THEN json_extract(gone.meta,'$.microsoft_status') END IN ('removed_from_view','cancelled'))`,
};
const byKind = (kind, rule) => `CASE ${MAIL_KINDS.map(name => `WHEN ${kind}='${name}' THEN (${rule[name]})`).join(' ')} END`;
const rules = inbox => Object.fromEntries(MAIL_KINDS.map(kind => [kind, received[kind](inbox)]));

/** The same test for one row that is read again, whose mailbox is known. */
export function receivedMailSql(kind, inbox = false) {
  if (!MAIL_KINDS.includes(kind)) return '0';
  return `d.content_hash NOT LIKE 'pending:%' AND CASE WHEN json_valid(d.meta)
    THEN ${received[kind](inbox)} AND coalesce(json_extract(d.meta,'$.gmail_attachment_body_pending'),0)=0 END`;
}

// Match only a From line in the first header block. A quoted reply, body or
// forwarded message cannot supply a sender. Recheck after screening as well.
// Outlook mail can start with a short note about its attachments.
const NAME_MARKS = [...'"<>@.,-_()+\'’&:;/|'];
const opening = `CASE WHEN instr(named.text,'['||d.title||']'||char(10,10))=1
  THEN substr(named.text,length(d.title)+5,4096) ELSE substr(named.text,1,4096) END`;
const rawFrom = `(
  SELECT lower(substr(line,1,instr(line||char(10),char(10))-1)) FROM (
    SELECT substr(headers,at+6,512) AS line FROM (
      SELECT headers,instr(char(10)||headers,char(10)||'From: ') AS at FROM (
        SELECT substr(head,1,instr(head||char(10,10),char(10,10))-1) AS headers FROM (
          SELECT CASE WHEN note BETWEEN 1 AND 200 AND head NOT LIKE 'Outlook folder: %' AND head NOT LIKE 'Subject: %'
            THEN substr(head,note+2) ELSE head END AS head FROM (
            SELECT head, CASE WHEN src.kind='microsoft' THEN instr(head,char(10,10)||'Outlook folder: ') ELSE 0 END AS note FROM (
              SELECT replace(${opening},char(13),'') AS head))))) WHERE at>0))`;
const fromLine = NAME_MARKS.reduce((sql, mark) => `replace(${sql},${quoted([mark])},' ')`, rawFrom);
// A punctuation change can name a different mailbox. Match the address
// itself, never a display name or a bag of words, on both reads.
const exactAddress = sender => /^[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}$/.test(sender) ? sender.toLowerCase() : null;
export function matchesMailSender(status, from) {
  if (!status.sender?.length) return true;
  const address = exactAddress(status.ask?.sender);
  if (address) {
    const line = (from || '').replace(/^ +| +$/g, '').toLowerCase();
    return line === address || line.endsWith('<' + address + '>');
  }
  const words = nameWords(from);
  return status.sender.every(word => words.includes(word));
}
/** The words of a name, split the same way in the question and in the header. */
export const nameWords = text => String(text || '').toLowerCase().split(/[^\p{L}\p{M}\d]+/u).filter(Boolean);
// SQLite lowers plain letters only: "Élodie" keeps its capital.
const spellings = word => /^[a-z\d]/.test(word) ? [word] : [word, word[0].toUpperCase() + word.slice(1)];

/**
 * { rows, status } for a question that mailQuestion() understood. Rows are in
 * order of arrival, newest first. Mail that is saved but cannot be read yet is
 * never a row: it is counted, and `waiting` holds only the time it came in,
 * because nobody has checked yet what else may be shown of it. That goes for
 * its sender too: a question about one person gets the unread mail of
 * everybody, never a hint that some of it is from that person.
 */
export async function storedMail(env, { filters, access, scope, request }) {
  const { from: _from, to: _to, ...rest } = filters;
  const kinds = request.provider ? [request.provider] : MAIL_KINDS;
  const range = request.range;
  const mailFilters = { ...rest, [MAIL_CHANNEL]:kinds, ...(range ? {
    from:new Date(range.start).toISOString(), to:new Date(range.end - 1).toISOString() } : {}) };
  const newest = !range && !request.sender;
  const limit = newest ? NEWEST_LOOKBACK : MAIL_COUNT_LIMIT;
  const words = nameWords(request.sender);
  const params = [];
  const bind = value => '?' + params.push(value);
  const clause = part => { params.push(...part.params); return part.clause; };
  const filter = clause(narrowingFilterSql(mailFilters, 'd', params.length + 1));
  const zone = clause(scopeSql(scope, 'd', params.length + 1));
  const grant = clause(documentAccessSql(access, 'd', 'd', params.length + 1));
  const kindList = quoted(kinds);
  // A person is found through the word index, everything else by date.
  const address = exactAddress(request.sender);
  const match = words.length && `AND chunks_fts MATCH ${bind(words.map(word => `"${word}"`).join(' AND '))}`;
  const person = address ? `${match} AND (trim(${rawFrom})=${bind(address)}
    OR substr(trim(${rawFrom}),-${address.length + 2})=${bind('<' + address + '>')})`
    : words.length && match + words.map(word =>
      ` AND (${spellings(word).map(name => `instr(' '||${fromLine}||' ',${bind(' ' + name + ' ')})>0`).join(' OR ')})`).join('');
  // Mail from one person or from one day cannot say how far the mailbox itself
  // is loaded. The newest saved items can, whoever they are from. Those may all
  // be files, so the mail that the answer shows counts too.
  const narrowed = Boolean(words.length || range);
  // A reader of single shared documents sees only those, never which mailboxes
  // exist or when they were loaded.
  const shared = access?.kind === 'grant';
  const boxFilter = shared ? '' : clause(narrowingFilterSql({ ...(rest.source ? { source:rest.source } : {}), [MAIL_CHANNEL]:kinds }, 'box', params.length + 1));
  const boxZone = shared ? '' : clause(scopeSql(scope, 'box', params.length + 1));
  const visible = pointer => `${filter}${zone}${grant}${currentMemorySql('d')}${customApiVisibilitySql('d', pointer)}`;
  const mail = `CASE WHEN json_valid(d.meta) THEN ${byKind('src.kind', rules(request.inbox))} END`;
  const listed = (pointer, from, where, limit) => `
      SELECT d.doc_uid, d.source, ${messageId} AS message_id, coalesce(json_extract(d.meta,'$.part'),1) AS part,
        CASE WHEN d.date_reliable=1 AND d.date_source IN (${quoted(MAIL_CLOCKS)})
          AND typeof(d.document_date)='integer' AND d.document_date BETWEEN 1 AND 8640000000000000
          THEN ${mailArrivalSql} END AS receipt,
        coalesce(${byKind('src.kind', inInbox)},0) AS inbox,
        coalesce(json_extract(d.meta,'$.gmail_attachment_body_pending'),0)=1 AS unsaved,
        CASE src.kind WHEN 'gmail' THEN json_type(d.meta,'$.labels') IS NULL WHEN 'microsoft' THEN ${outlookFolder}='' ELSE 0 END AS unfiled,
        d.content_hash NOT LIKE 'pending:%' AND EXISTS (SELECT 1 FROM chunks c
          WHERE c.doc_uid=d.doc_uid AND c.chunk_ix=0${activeChunkSql('c', 'd')}) AS stored
      FROM ${from} CROSS JOIN sources src ON src.name=d.source AND src.kind IN (${kindList})
      WHERE d.deleted_at IS NULL AND ${mail}${visible(pointer)} ${where}
      ORDER BY d.document_date DESC LIMIT ${limit}`;
  // A very long message is saved in several parts, but it came in once.
  const messages = name => `SELECT * FROM (SELECT *, stored AND NOT unsaved AS ready, row_number() OVER (
        PARTITION BY source, message_id ORDER BY receipt DESC, part, doc_uid) AS part_rank FROM ${name}) WHERE part_rank=1`;
  const page = await readWithCustomApiVisibility(env, pointer => env.DB.prepare(`
    /* newest stored gmail */
    WITH found AS MATERIALIZED (${words.length
      ? listed(pointer, 'chunks_fts CROSS JOIN chunks named ON named.id=chunks_fts.rowid AND named.chunk_ix=0 CROSS JOIN documents d ON d.doc_uid=named.doc_uid', person, limit)
      : listed(pointer, 'documents d', '', limit)}
    ), mail AS MATERIALIZED (${messages('found')}${words.length ? ' AND ready' : ''}${range ? ' AND receipt IS NOT NULL' : ''}
    )${words.length ? `, latest AS MATERIALIZED (${listed(pointer, 'documents d', '', NEWEST_LOOKBACK)}
    )` : ''}${narrowed && !shared ? `, recent AS MATERIALIZED (SELECT d.source, CASE WHEN d.deleted_at IS NULL AND d.date_reliable=1
        AND d.date_source IN (${quoted(MAIL_CLOCKS)}) THEN ${mailArrivalSql} END AS receipt
      FROM documents d WHERE d.document_date<=${Date.now()} ORDER BY d.document_date DESC LIMIT ${NEWEST_LOOKBACK}
    )` : ''}, unread AS MATERIALIZED (SELECT receipt, unsaved FROM (${messages(words.length ? 'latest' : 'found')}) WHERE NOT ready
    ), picked AS (
      SELECT doc_uid, receipt, inbox, unfiled, row_number() OVER (ORDER BY receipt DESC, doc_uid) AS arrival FROM mail WHERE ready
      ORDER BY ${newest ? 'arrival=1 DESC, inbox DESC,' : ''} receipt DESC, doc_uid LIMIT ${NEWEST_MAIL_WINDOW}
    ), facts AS (
      SELECT (SELECT count(*) FROM mail) AS total, (SELECT count(*) FROM mail WHERE unfiled) AS unfiled_total, (SELECT count(*) FROM found) AS found_rows,
        (SELECT json_group_array(json_array(receipt,unsaved)) FROM (
          SELECT receipt, unsaved FROM unread WHERE receipt IS NOT NULL ORDER BY receipt DESC LIMIT ${NEWEST_MAIL_WINDOW})) AS waiting,
        (SELECT count(receipt) FROM unread) AS waiting_total,
        EXISTS (SELECT 1 FROM found WHERE receipt IS NULL)${newest ? ` OR EXISTS (
          SELECT 1 FROM documents d CROSS JOIN sources src ON src.name=d.source AND src.kind IN (${kindList})
          WHERE d.document_date IS NULL AND d.deleted_at IS NULL AND ${mail}${visible(pointer)})` : ''} AS undated,
        ${shared ? 'NULL' : `(SELECT json_group_array(json_object('name',box.source,'kind',box.kind,'ingest',box.last_ingest_at,'cursor',box.cursor_updated_at,
          'run',json((SELECT json_array(run.finished_at,run.walk_complete) FROM sync_runs run WHERE run.source=box.source
            AND ${goodLoadSql('run', "round(unixepoch(box.last_ingest_at,'subsec')*1000)", 'box.kind')} ORDER BY run.finished_at DESC LIMIT 1)),
          'cloud',(SELECT refresh.last_success_at FROM refresh_sources refresh WHERE refresh.source=box.source),
          'waits',box.stale_reason IS 'GOOGLE_CONTENT_PENDING','reason',box.stale_reason,'every',box.expected_refresh_seconds,'saved',box.last_saved_at,'moved',box.last_moved_at,
          'oldest',(SELECT min(run.started_at) FROM sync_runs run WHERE run.source=box.source AND run.finished_at IS NULL),
          'open',(SELECT CASE WHEN run.finished_at IS NULL THEN run.started_at END FROM sync_runs run WHERE run.source=box.source
            ORDER BY run.started_at DESC LIMIT 1),
          'newest',(SELECT max(receipt) FROM (SELECT source,receipt FROM found${narrowed ? ' UNION ALL SELECT source,receipt FROM recent' : ''}) seen WHERE seen.source=box.source),
          'filling',EXISTS (SELECT 1 FROM refresh_history_loads load WHERE load.source=box.source AND load.baseline_done=0)
            OR coalesce((SELECT instr(event.detail,'; more_history=1') FROM source_events event
              WHERE event.source_name=box.source AND event.event='ingest' ORDER BY event.at DESC LIMIT 1),0)>0))
          FROM (SELECT s.*, s.name AS source,${SOURCE_ARRIVAL_COLUMNS} FROM sources s) box WHERE box.kind IN (${kindList})${boxFilter}${boxZone})`} AS mailboxes
    )
    SELECT facts.*, picked.receipt, picked.inbox, picked.unfiled,
      (SELECT count(*) FROM unread WHERE unread.receipt>picked.receipt) AS unread_after, ${retrievalCandidateProjection(true, true, { uri:'d.uri' })}
    FROM facts LEFT JOIN picked ON 1 LEFT JOIN documents d ON d.doc_uid=picked.doc_uid
    LEFT JOIN sources src ON src.name=d.source LEFT JOIN chunks c ON c.doc_uid=d.doc_uid AND c.chunk_ix=0
    ORDER BY picked.receipt DESC, d.doc_uid ASC`).bind(...params).all());
  const [facts] = page.results;
  if (!facts.total && !newest) {
    // Nothing from that day or that person. Show the newest one there is, from
    // the same person if there is any, and say that it is another one.
    const other = { ...request, range:null, sender:range ? request.sender : null, all:false, count:false, asked:null, limit:1 };
    const fallback = await storedMail(env, { filters:rest, access, scope, request:other });
    fallback.status.ask = request;
    fallback.status.missed ??= { sender:request.sender, range, waiting:facts.waiting_total };
    return fallback;
  }
  const rows = page.results.filter(row => row.doc_uid);
  // "My newest email" means the inbox when the labels say what is in it. A
  // newer one outside the inbox is still named.
  const inside = newest && !request.inbox ? rows.filter(row => row.inbox && row.receipt) : [];
  const first = inside.length ? inside : rows;
  const receipt = first[0]?.receipt ?? null;
  const tied = !range && receipt !== null && receipt === first[1]?.receipt;
  const outside = inside.length && rows[0].receipt > receipt ? rows[0] : null;
  const count = Math.min(first.length, Math.max(request.limit, tied ? 2 : 1), NEWEST_MAIL_WINDOW - (outside ? 1 : 0));
  const ordered = [...first];
  if (outside) ordered.splice(count, 0, outside);
  const unfiled = ordered.filter(row => row.unfiled).map(row => row.doc_uid);
  return {
    rows:ordered.map(({ total: _total, unfiled_total: _unfiledTotal, found_rows: _found, waiting: _waiting, waiting_total: _waitingTotal, undated: _undated,
      mailboxes: _mailboxes, receipt:time, inbox: _inbox, unfiled: _unfiled, unread_after: _after, ...row }) => ({ ...row, document_date:time, date_reliable:time !== null })),
    status:{
      ask:request, mailFilters, sender:words, mine:!shared && scopeIsUnrestricted(scope), dated:receipt !== null, count:count + (outside ? 1 : 0), outsideId:outside?.doc_uid,
      tied, moreTies:tied && receipt === first[2]?.receipt, missingDate:Boolean(facts.undated), missingLabels:(range ? facts.unfiled_total : unfiled.length) > 0, unfiled,
      total:facts.total, capped:facts.found_rows >= limit,
      waiting:JSON.parse(facts.waiting).map(([time, unsaved]) => ({ time, unsaved:Boolean(unsaved) })), waitingTotal:facts.waiting_total,
      waitingAfter:Object.fromEntries(rows.map(row => [row.receipt, row.unread_after])),
      mailboxes:facts.mailboxes && JSON.parse(facts.mailboxes).map(({ name, kind, ingest, cursor, run, cloud, waits, reason, every, saved, moved, oldest, open, newest:last, filling }) => {
        const now = Date.now();
        const { at:loaded, whole } = mailLoad({ run:run?.[0], whole:run?.[1], cloud, ingest, cursor }, now);
        // The search reply calls this mailbox stopped. Then nothing is being loaded here either.
        const { quiet } = sourceArrivals({ kind, last_ingest_at:loaded, last_saved_at:saved, last_moved_at:moved, expected_refresh_seconds:every,
          stale_reason:reason, indexing_started_at:oldest }, now);
        // A load that is still running, or broke off, already saved mail from
        // after the last good one. A good load can also have older mail left.
        return { name, kind, loaded, whole, ahead:loaded !== null && last > loaded,
          filling:!quiet && (Boolean(filling || waits) || !whole || now - (open || 0) < OPEN_LOAD_MS) };
      }),
    },
  };
}
