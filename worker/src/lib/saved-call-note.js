/**
 * The paragraph about saved start times in front of a document answer.
 *
 * person-calls.js writes it: "Your newest saved call with Casey Rowe: ...".
 * It is a fact about the records and quotes none of them. It therefore carries
 * no [n] citation, and a check of the reading below it looks past it.
 */
const OPENING = /^(?:Your (?:\d+ )?(?:newest )?saved (?:call|text conversation)s?[ :]|The newest saved (?:call|text conversation)[ :]|I read "|I found no saved |I could not compare )/;

/** One plain line that only names saved calls and their days. */
function isSavedCallNote(note) {
  if (typeof note !== 'string' || note.length > 2500 || /[\r\n]/.test(note) || !OPENING.test(note)) return false;
  // Titles are quoted data. Outside them the line holds no figure or citation.
  return !/[$€£¥]|\[\d+\]|\bconfidence\s*:/i.test(note.replace(/"[^"]*"/g, ''));
}

/** The same answer without that paragraph, or null when the paragraph is not one. */
export function withoutSavedCallNote(body) {
  if (body?.saved_call_note === undefined) return body;
  const { saved_call_note: note, saved_calls: _calls, ...rest } = body;
  if (!isSavedCallNote(note) || typeof body.answer !== 'string' || !body.answer.startsWith(`${note}\n\n`)) return null;
  return { ...rest, answer: body.answer.slice(note.length + 2) };
}

/** The named calls with what an assistant needs to read them in full. */
export function savedCallsFor(body, tool) {
  const calls = body?.saved_calls;
  if (!Array.isArray(calls) || !calls.length) return undefined;
  return { read_in_full: `The excerpts here are not the whole record. Before you list decisions, action items or what somebody said, read it in full with ${tool} and its id, and continue page.next_offset to the end.`, calls };
}

/** The same request as one line, for a client that reads the text of a reply only. */
export const savedCallLine = named => named
  ? `${named.read_in_full} Id: ${named.calls.map(call => JSON.stringify(call.id)).join(', ')}.` : null;

/** True when the named call is the one of the day that the question names. */
export const savedCallSettlesDay = body => Boolean(body?.saved_calls?.length) && !/\bI found no saved /.test(body.saved_call_note);

/** For a tool description. Start times decide, not the words of a record. */
export const savedCallInstruction = tool => `For the last call, meeting or texts with somebody, the first paragraph names the newest saved one by its start time in the owner's local time. Keep it, read that record in full with ${tool} before you list decisions, and do not replace it by a newer record that only mentions the name.`;
