/**
 * What an assistant is told about the records themselves: which saved call was
 * the last one, whose file a record is, and what stands where in a long one.
 *
 * One list for both connections, the computer and the phone. A client may cut
 * a long description, so the rule stands right behind the first sentence,
 * which says what the tool is for.
 */
import { STORE_GUIDE } from './store-question.js';
import { savedCallInstruction } from './saved-call-note.js';
import { WHOSE_FILE_DESCRIPTION } from './file-owner.js';
import { OUTLINE_DESCRIPTION } from './document-outline.js';

const local = savedCallInstruction('brain_fetch'), phone = savedCallInstruction('fetch');
const oneRecord = `${OUTLINE_DESCRIPTION} metadata.${WHOSE_FILE_DESCRIPTION}`;
const RULES = new Map([
  ['brain_think', STORE_GUIDE + ' ' + local], ['brain_search', `${local} ${WHOSE_FILE_DESCRIPTION}`], ['brain_fetch', oneRecord],
  ['ask', STORE_GUIDE + ' ' + phone], ['search', `${phone} ${WHOSE_FILE_DESCRIPTION}`], ['fetch', oneRecord],
]);

/** The same tool with the rule its replies need. Every other tool stays as it is. */
export const withRecordRules = tool => RULES.has(tool.name)
  ? { ...tool, description: tool.description.replace('. ', () => `. ${RULES.get(tool.name)} `) } : tool;
