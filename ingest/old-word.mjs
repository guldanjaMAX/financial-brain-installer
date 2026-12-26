// Only the desktop folder and Drive readers call this adapter. In particular,
// registering .doc globally would also admit unselected mail attachments.
import { spawnSync } from 'node:child_process';
import { extname } from 'node:path';

export const OLD_WORD_LIMIT = 25;
export const OLD_WORD_BYTES = 8 * 1024 ** 2;
export const oldWordName = name => typeof name === 'string' && extname(name).toLowerCase() === '.doc';
export const canReadOldWord = ({platform = process.platform} = {}) => platform === 'darwin';
export const oldWordCount = n => n === 1 ? '1 old Word file (.doc) was not read.' : n + ' old Word files (.doc) were not read.';
export const OLD_WORD_UNSUPPORTED = 'This computer does not read old Word files (.doc). Save a copy as .docx.';
export const OLD_WORD_WAIT = 'This old Word file (.doc) will wait for the next check.';

const signature = Buffer.from('d0cf11e0a1b11ae1', 'hex');
const failed = () => ({text:null, code:'old_word_unreadable', error:'This old Word file (.doc) could not be read. Save a copy as .docx.'});

export function readOldWord(bytes, options = {}) {
  if (!canReadOldWord(options)) return {text:null, code:'unsupported_format', error:OLD_WORD_UNSUPPORTED};
  if (bytes.length > OLD_WORD_BYTES || bytes.length < 512 || !bytes.subarray(0,8).equals(signature)) return failed();
  try {
    // No filename, shell, temp copy, inherited secrets or format sniffing.
    // A timeout or overflow can return a prefix. Never store that prefix.
    const result = (options.run ?? spawnSync)('/usr/bin/textutil',
      ['-convert','txt','-format','doc','-encoding','UTF-8','-stdin','-stdout'],
      {input:bytes, env:{}, timeout:5000, killSignal:'SIGKILL', maxBuffer:2*1024**2});
    if (result.error || result.signal || result.status !== 0 || !result.stdout?.length) return failed();
    const text = new TextDecoder('utf-8',{fatal:true}).decode(result.stdout);
    return text.trim() ? {text, how:'Word (.doc)'} : failed();
  } catch {
    return failed();
  }
}

// Preserve the order of all other files in the walk. A file's modification
// time only sets its reading order, never its document date.
export function newestOldWordFirst(files) {
  const stamp = file => BigInt(file._localApproval?.identity?.mtimeNs ?? 0);
  const docs = files.filter(file => oldWordName(file.name))
    .sort((a,b) => Number(stamp(b)-stamp(a)) || a.rel.localeCompare(b.rel));
  let next = 0;
  return docs.length ? files.map(file => oldWordName(file.name) ? docs[next++] : file) : files;
}
