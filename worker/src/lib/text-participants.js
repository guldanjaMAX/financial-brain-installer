const unique = (values) => [...new Set(values || [])].filter(Boolean);
export const MEMBERS_NAMED = 6;
export const SAVED_TEXT_PAGE = 10;

export const namedMembers = (members, writers) =>
  unique([...writers.filter(name => members.includes(name)), ...members]).slice(0, MEMBERS_NAMED);

/**
 * Who a conversation is with. A stretch in which only the owner wrote has no
 * other writer, so its record would lose the other side. A connector that can
 * read a chat's own handles passes them as members: writers come first, then
 * the other members. Without members this names the writers, as before.
 */
export const peopleOf = (session, omitted = 0) => {
  const writers = unique(session.participants);
  const members = unique(session.members);
  if (!members.length) return { names: writers, all: writers.join(", "), short: writers.slice(0, 3).join(", ") };
  const named = namedMembers(members, writers);
  const shown = unique([...writers.filter((name) => named.includes(name) || !members.includes(name)), ...named]);
  const more = members.length - named.length + omitted;
  const all = `${shown.join(", ")}${more ? ` and ${more} more` : ""}`;
  return { names: unique([...writers, ...named]), all, short: all };
};
