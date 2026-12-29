// What the timeline shows: the team's posts, and for every ticket the last thing its agent said.
import { withoutMarkdown } from "./words.mjs";

const isOpen = (post) => post.poll && !post.poll.closed_at;

/**
 * The posts under a tab, newest first, and above them the questions that wait for the person. Each is
 * { id, agent, who, model, ticket, at, text } with the `post` or the `card` it shows.
 */
export function postsOf(board, tab) {
  const { cards, posts } = board;
  const all = tab === "all";
  const items = [];

  for (const card of cards) {
    if (!card.run || card.question || !(all || card.column === tab)) continue;
    items.push({ ...signed(card), id: card.id, at: card.moved_at, text: wordsOf(card), card });
  }
  for (const post of posts) {
    if (!all && !(tab === "blocked" && isOpen(post))) continue;
    const card = cards.find((card) => card.id === post.by);
    const author = card ? signed(card) : { agent: post.by, who: OTHERS[post.by] };
    items.push({ ...author, id: post.id, at: post.poll?.closed_at ?? post.at, text: post.text, post });
  }
  if (all && board.lead.words) {
    const { words, said_at } = board.lead;
    items.push({ id: "lead", agent: "lead", who: OTHERS.lead, at: said_at, text: withoutMarkdown(words) });
  }

  const waits = (item) => Number(Boolean(item.post && isOpen(item.post)));
  return items.sort((a, b) => waits(b) - waits(a) || b.at - a.at);
}

const OTHERS = {
  lead: { name: "Main agent", handle: "main" },
  you: { name: "You", handle: "you" },
};

const signed = (card) => ({ agent: card.agent, who: card.who, model: card.model, ticket: card.id });

function wordsOf(card) {
  const words = withoutMarkdown(card.words);
  if (words) return words;
  return card.column === "working" ? `Taking #${card.id}: ${card.title}.` : card.says;
}
