/**
 * Whose Drive file is it?
 *
 * "What tax forms am I missing" is not answered by a list that a client
 * shared. Google says who owns a file, who shared it and whether it stands in
 * a shared drive. Every Drive reader saves that with the file, and every
 * result says it in plain words, with the folder the file is in.
 *
 * The words say where a file is kept and never that it is about the owner: a
 * client's form can be saved in the owner's own Drive. Names and folders were
 * typed by other people. They are data, shown as one short line without markup.
 *
 * No imports: the update check and both connections read this module too.
 */

/** What a Drive reader asks Google for. A file in a shared drive has no owner. */
export const DRIVE_OWNER_FIELDS = 'driveId,ownedByMe,owners(displayName,emailAddress),sharingUser(displayName,emailAddress)';

const plain = (value, max = 60) => {
  if (typeof value !== 'string') return '';
  const text = value.replace(/https?:\/\/\S+/gi, 'a link').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"“”`*|<>[\]{}();]/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...text].slice(0, max).join('').trim();
};
const person = user => plain(user?.displayName) || plain(user?.emailAddress) || null;

/**
 * The metadata field beside a saved file. Empty when Google said nothing. All
 * keys are always written: metadata is merged, and null removes an older name.
 */
export function driveFileOwner(file) {
  const saved = (kind, owner = null, sharedBy = null) => ({ file_owner: { kind, owner, shared_by: sharedBy === owner ? null : sharedBy } });
  if (file?.ownedByMe === true) return saved('own');
  if (typeof file?.driveId === 'string' && file.driveId) return saved('shared_drive');
  return file?.ownedByMe === false ? saved('other', person(file.owners?.[0]), person(file.sharingUser)) : {};
}

const OWN = "in the owner's own Drive", OWN_LEFT = "the owner's own file";
const OTHERS = /^(?:shared by|file of) /;

const nameWords = value => plain(value).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/\p{L}+/gu) || [];
/**
 * An owner with two Google accounts shares files with himself. The name is all
 * Google gives, and anybody can choose it, so it is reported and not trusted.
 */
function hasOwnersName(name, owner) {
  const [short, long] = [nameWords(name), nameWords(owner)].sort((a, b) => a.length - b.length);
  return short.length > 1 && short.every(word => long.includes(word));
}
// The end of whose_file when the owner kept the copy of a file that left. The words come from kept-copies.js.
const SAVED = 'saved copy from [A-Z][a-z]+ \\d{1,2}, \\d{4}, no longer in (?:your Drive|the folders your Brain reads)';
const KEPT = new RegExp(`; (${SAVED})$`);

/** "Clients / Dana Quill / … / 2025", short enough for one line. */
function folderName(path) {
  const parts = String(path || '').split('/').map(part => plain(part, 40)).filter(Boolean);
  return (parts.length > 4 ? [...parts.slice(0, 2), '…', parts.at(-1)] : parts).join(' / ');
}

/**
 * Plain words for a stored Drive row, or null for any other record. They are
 * for the owner: a person who may read some records only does not get them.
 * `kept` says from when a saved copy is whose file has left the Drive.
 */
export function whoseFile(row, { owner: brainOwner, kept } = {}) {
  let meta = row?.authority_meta ?? row?.meta;
  if (typeof meta === 'string') try { meta = JSON.parse(meta); } catch { meta = null; }
  if ((meta?.platform ?? row?.platform) !== 'drive') return null;
  const saved = meta?.file_owner, owner = plain(saved?.owner), sharedBy = plain(saved?.shared_by);
  const who = saved?.kind === 'own' ? kept?.endsWith('your Drive') ? OWN_LEFT : OWN
    : saved?.kind === 'shared_drive' ? 'in a shared drive'
      : saved?.kind !== 'other' ? 'not saved whose file this is'
        : hasOwnersName(owner || sharedBy, brainOwner) ? "from another account with the owner's own name"
          : owner && sharedBy ? `file of ${owner}, shared by ${sharedBy}` : `shared by ${owner || sharedBy || 'somebody else'}`;
  const folder = folderName(meta?.folder || row?.top_folder);
  return who + (folder ? `; folder "${folder}"` : '') + (kept ? `; ${kept}` : '');
}

/* ------------------------------------------------------------ in front of an answer */

const ABOUT_OWNER = /\b(?:my|mine|i|im|me|our|ours|we)\b/i;
const NAMED = '"[^"\\n]{1,100}" \\((?:shared by|file of) [^()"\\n]{1,150}\\)';
const NOT_OWN = `(?:This|Part of this) comes from (?:a file that is|files that are) not your own: ${NAMED}(?:(?:, | and )${NAMED}){0,2}(?: and \\d{1,2} more)?\\.`;
const COPY = `"[^"\\n]{1,100}" is a ${SAVED}\\.`;
const COPIES = `${COPY}(?: ${COPY}){0,2}(?: \\d{1,2} more (?:file is a saved copy|files are saved copies) too\\.)?`;
const NOTE = new RegExp(`^(?:${NOT_OWN}(?: ${COPIES})?|${COPIES})$`);

/**
 * One plain line when an answer rests on somebody else's file,
 * or any answer on the saved copy of a file that has left the Drive. It is
 * written from what Google said, so the answering model does not have to
 * notice it.
 */
export const fileOwnerNote = (question, docs = []) => [notOwnNote(question, docs), keptNote(docs)].filter(Boolean).join(' ') || null;

function keptNote(docs) {
  const files = [...new Set(docs.flatMap(doc => {
    const [, words] = KEPT.exec(doc?.whose_file || '') || [];
    return words ? [`"${plain(doc.title, 100) || 'no title'}" is a ${words}.`] : [];
  }))];
  const more = files.length - 3;
  return files.slice(0, 3).join(' ') + (more > 0 ? ` ${more} more ${more > 1 ? 'files are saved copies' : 'file is a saved copy'} too.` : '');
}

function notOwnNote(question, docs) {
  const others = docs.filter(doc => OTHERS.test(doc?.whose_file || ''));
  if (!others.length || !ABOUT_OWNER.test(String(question || ''))) return null;
  const files = [...new Map(others.map(doc => [doc.ref || doc.title, `"${plain(doc.title, 100) || 'no title'}" (${doc.whose_file.replace(KEPT, '').split('; folder "')[0]})`])).values()];
  const shown = files.slice(0, 3), more = files.length - shown.length;
  const named = more || shown.length < 2 ? shown.join(', ') : `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}`;
  return `${others.length === docs.length ? 'This' : 'Part of this'} comes from ${files.length > 1 ? 'files that are' : 'a file that is'} not your own: ${named}${more ? ` and ${more} more` : ''}.`;
}

/** The same answer without that line, or null when the line is not one. */
export function withoutFileOwnerNote(body) {
  if (body?.file_owner_note === undefined) return body;
  const { file_owner_note: note, ...rest } = body;
  if (typeof note !== 'string' || !NOTE.test(note) || typeof body.answer !== 'string' || !body.answer.startsWith(`${note}\n\n`)) return null;
  return { ...rest, answer: body.answer.slice(note.length + 2) };
}

/* ------------------------------------------------------------ for the reading model */

const ABOUT_OTHERS = "A file shared by somebody else, or kept in a folder named after a client or another person, is about them unless its text names the owner or the owner's company.";

/** Beside results with a Drive file that is shared, that has a folder to judge by, or that has left the Drive. */
export function whoseFileRule(rows) {
  const files = (rows || []).map(row => row?.whose_file).filter(Boolean);
  return [files.some(whose => ![OWN, OWN_LEFT].includes(whose.replace(KEPT, ''))) &&
      `Say whose file it is (whose_file) before you use it for "my" or "I". ${ABOUT_OTHERS}`,
  files.some(whose => KEPT.test(whose)) && 'When whose_file calls a file a saved copy, say so with its date: the file itself is no longer there.']
    .filter(Boolean).join(' ') || undefined;
}

/** For a shortened reply, which prints a title and a date only: the title then says whose file it is. */
export const ownersInTitles = reading => Array.isArray(reading?.citations) ? { ...reading,
  citations: reading.citations.map(({ whose_file, ...citation }) => whose_file ? { ...citation, title: `${citation.title} · ${whose_file}` } : citation) } : reading;

/** For a tool description. The rule itself comes with every reply it is needed in. */
export const WHOSE_FILE_DESCRIPTION = 'whose_file says who a Drive file belongs to and its folder: say it before you use the file for "my" or "I".';

/** For the model that writes the answer. The Worker itself names who shared a file. */
export const WHOSE_FILE_INSTRUCTION = `"Whose file" in a document heading says who a file belongs to and the folder it is kept in. ${ABOUT_OTHERS} Say what such a file shows, but never call the file, its list or its figures "yours", and never take it as proof about the brain owner.`;
