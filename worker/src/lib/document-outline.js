/**
 * What stands where in a long record.
 *
 * A record is read in pages, and a page is only a character offset. A reader of
 * a workbook with 250,000 characters could not find the second tab, and one
 * page of a long mail was taken for the whole of it. The first page therefore
 * says where each tab, slide, PDF page, attachment, earlier message and heading
 * starts. Every offset is the start of a line in the same text that the pages
 * are cut from, so it can be used as the next offset as it is.
 *
 * Names were written by other people. They are data: one short line each.
 *
 * No imports: the text and its chunks come from the caller, who has already
 * checked that this reader may see them.
 */

/** One page of the desktop connection. A shorter record needs no outline. */
export const OUTLINE_FROM_CHARS = 12_000;
/** Beside 12,000 characters of text a whole reply still has to fit its limit. */
const MAX_ENTRIES = 40, MIN_ENTRIES = 10, MAX_BYTES = 2500, MAX_NAME = 70;
/** Two chunks share up to 300 characters, and each starts with its title. */
const SEAM_CHARS = 700;

const clean = value => {
  const text = String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const letters = [...text];
  return letters.length > MAX_NAME ? letters.slice(0, MAX_NAME - 1).join('').trimEnd() + '…' : text;
};

const SECTION = /^(?:section|article|part|chapter|exhibit|schedule|appendix|annex|addendum|rider|endorsement)\s+(?:\d+(?:\.\d+)*|[ivxlc]+|[a-z])(?:\s*[.:)–—-]\s*|\s+|$)(.*)$/i;
const unquoted = line => (line || '').replace(/^(?:\s*>)*\s*/, '').trim();

/** "Sheet: Costs (Budget.xlsx)" is the tab Costs of the file that is being read. */
function tabName(label, title) {
  const file = title ? label.lastIndexOf(` (${title}`) : -1;
  return clean(file > 0 && label.endsWith(')') ? label.slice(0, file) : label.replace(/ \([^()]*\.(?:xlsx?|xlsm|xlsb|ods)\)$/i, ''));
}

/** The start of one part, or null for an ordinary line. `next` reads on. */
function partAt(line, next, title) {
  const text = unquoted(line);
  if (text.length < 3 || text.length > 300) return null;
  let m;
  // Written by our own readers (office-readers, pptx, pdf-result, ocr, formats).
  if ((m = /^Sheet: (.+)$/.exec(text))) return { tab: tabName(m[1], title) };
  if ((m = /^Table: (.+)$/.exec(text))) return { table: clean(m[1]) };
  if ((m = /^Slide (\d+)$/.exec(text))) return { slide: clean(`${m[1]} ${unquoted(next(1))}`) };
  if ((m = /^\[Page (\d+)\]$/.exec(text) || /^\[\[page (\d+)(?: \||:)/.exec(text))) return { page: m[1], depth: 3 };
  if ((m = /^\[PDF attachment \d+: "((?:\\.|[^"\\])+)"/.exec(text))) return { attachment: clean(m[1]) };
  // An earlier message inside a mail, as Gmail and as Outlook quote it.
  if (/^On .{6,}/.test(text)) {
    const whole = /wrote:$/.test(text) ? text : /wrote:$/.test(unquoted(next(1))) ? `${text} ${unquoted(next(1))}` : '';
    if ((m = /^On (.{6,280}?),? wrote:$/.exec(whole))) return { message: clean(m[1].replace(/<[^<>]*>/g, ' ')) };
  }
  if ((m = /^\*?From:\*? *(\S.*)$/.exec(text))) {
    const head = [1, 2, 3, 4, 5].map(n => unquoted(next(n)));
    const sent = head.map(item => /^\*?(?:Sent|Date):\*? *(\S.*)$/.exec(item)?.[1]).find(Boolean);
    if (sent && head.some(item => /^\*?(?:To|Subject):/.test(item))) return { message: clean(`${sent}, ${m[1].replace(/<[^<>]*>|\[mailto:[^\]]*\]/gi, ' ')}`) };
  }
  if ((m = /^(#{1,4})\s+(\S.*)$/.exec(text))) return { heading: clean(m[2].replace(/\*\*|__|`|[\s#]+$/g, '')), depth: m[1].length };
  // "PART 4. INSURANCE" is a heading. "Section 5 of the lease says" is not.
  if (/^\p{Lu}/u.test(text) && (m = SECTION.exec(text)) && text.length <= 110 && !/[,;]$/.test(text) && (!m[1] || /^[\p{Lu}\d“"(]/u.test(m[1]))) return { heading: clean(text), depth: 2 };
  return null;
}

/** About `count` entries spread over the whole record, the first one included. */
const spread = (list, count) => list.length <= count ? list
  : list.filter((_, i) => i === 0 || Math.floor(i * count / list.length) !== Math.floor((i - 1) * count / list.length));

/**
 * `chunks` are the texts that the caller joins with a blank line. Returns
 * `{outline, outline_more}` in reading order, or {} when nothing stands out.
 */
export function documentOutline(chunks) {
  const found = [], last = new Map();
  const title = /^\[(.+)\]$/.exec(chunks[0]?.split('\n', 1)[0] || '')?.[1];
  let start = 0;
  chunks.forEach((chunk, index) => {
    const lines = chunk.split('\n');
    let offset = start;
    lines.forEach((line, i) => {
      // The last line of a chunk can be cut in half. The next chunk repeats it.
      const part = i === lines.length - 1 && index < chunks.length - 1 ? null : partAt(line, n => lines[i + n], title);
      // The first lines of a mail are the mail itself, not an earlier message.
      if (part && !(part.message && index === 0 && offset < 1000 && /^\s*\*?From:/.test(line))) {
        const { depth = 1, ...named } = part, [[kind, name]] = Object.entries(named), key = kind + '\0' + name;
        // Our own marks and quoted messages have one place. A heading may return,
        // but the same one again and again is only the top line of each page.
        const seen = last.get(key), returns = kind === 'heading' && offset - seen > SEAM_CHARS && found.at(-1)?.name !== name;
        if (name && (seen === undefined || returns)) found.push({ offset, kind, name, depth });
        last.set(key, offset);
      }
      offset += line.length + 1;
    });
    start += chunk.length + 2;
  });
  // Tabs and attachments are asked for by name: they stay as long as they fit.
  // Of the others the deepest headings go first, but a few always stay.
  const named = found.filter(item => item.kind === 'tab' || item.kind === 'attachment');
  let rest = found.filter(item => !named.includes(item));
  for (let depth = 3; depth >= 1 && named.length + rest.length > MAX_ENTRIES; depth--) {
    const higher = rest.filter(item => item.depth <= depth);
    if (higher.length < MIN_ENTRIES) break;
    rest = higher;
  }
  let entries = [];
  for (let count = Math.max(MAX_ENTRIES, named.length); count >= 1; count = Math.floor(count * 0.8)) {
    const names = spread(named, count);
    entries = [...names, ...spread(rest, Math.max(0, count - names.length))].slice(0, count)
      .sort((a, b) => a.offset - b.offset).map(({ offset, kind, name }) => ({ offset, [kind]: name }));
    if (new TextEncoder().encode(JSON.stringify(entries)).length <= MAX_BYTES) break;
  }
  if (!entries.length) return {};
  return { outline: entries, ...(found.length > entries.length ? { outline_more: found.length - entries.length } : {}) };
}

const READ_ALL = 'Read every page before you say that something is not in this record.';

/** The sentence beside the first page of a long record. */
export const outlineNote = outline => outline
  ? `outline says where each part starts. To jump, call this tool again with that offset and the same revision. ${READ_ALL}`
  : `This long record has no tabs or headings to jump to. ${READ_ALL}`;

/** For the description of the tool that reads a record. */
export const OUTLINE_DESCRIPTION = 'The first page of a long record has an outline: where each sheet tab, slide, PDF page, attachment, earlier message and heading starts. To jump, call again with that offset and the same revision. ' +
  'A mail lists its saved attachments with their ids: fetch an id to read that file. ' + READ_ALL;

/* ------------------------------------------------------------ attachments of a mail */

/**
 * The files that came with a mail are records of their own, so a mail can only
 * name them. This finds them by their id, which starts with the id of the mail.
 */
export async function savedAttachments(env, docUid, body) {
  const outlook = docUid.startsWith('outlook:outlook:message:');
  if (!outlook && !/^Attachments: \S/m.test(body.slice(0, 6000))) return undefined;
  try {
    const { results } = await env.DB.prepare(
      `SELECT doc_uid,CASE WHEN json_valid(meta) THEN json_extract(meta,'$.attachment.filename') END AS name,
              CASE WHEN json_valid(meta) THEN json_extract(meta,'$.attachment.status') END AS status
         FROM documents WHERE ${outlook
           ? "source='outlook' AND source_id LIKE 'outlook:attachment:%' AND doc_uid IN (SELECT doc_uid FROM document_family_index WHERE declared_family_uid=?1)"
           : "doc_uid>?1 AND doc_uid<?2"} AND deleted_at IS NULL ORDER BY doc_uid LIMIT 21`,
    ).bind(...(outlook ? [docUid] : [`${docUid}#mime`, `${docUid}#mimf`])).all();
    const files = (results || []).slice(0, 20).map(row => ({ id: row.doc_uid, name: row.name ? clean(row.name) : 'withheld for safety',
      ...(row.status === 'extracted' ? {} : { text: row.status === 'incomplete' ? 'read in part' : 'not readable' }) }));
    return files.length ? files : undefined;
  } catch {
    return undefined; // The mail itself still names them.
  }
}
