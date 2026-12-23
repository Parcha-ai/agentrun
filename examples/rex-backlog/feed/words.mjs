// The words of the timeline: times, counts, and agents' text made fit to show.

export const STAGES = {
  backlog: "Backlog",
  working: "Working",
  blocked: "Needs you",
  review: "In review",
  done: "Merged",
  cancelled: "Cancelled",
};

const LINK = /https?:\/\/[^\s<>]+[^\s<>.,;:!?)\]'"]/g;
const LONGEST_LINK = 34;

export function ago(at) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 5) return "now";
  if (seconds < 60) return `${seconds - (seconds % 5)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h`;
}

export const count = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export const dots = (...parts) => parts.filter(Boolean).join(" · ");

/** An agent's words without the Markdown a post does not draw: tables, stars and heading marks. */
export function withoutMarkdown(text = "") {
  return text
    .replace(/^\s*\|.*\|\s*$\n?/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/^#{1,6} +/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Shortens the links in a text. Returns the text, and the URL behind each short form. */
export function shortenLinks(text) {
  const links = new Map();
  const short = text.replace(LINK, (url) => {
    const bare = url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
    const shown = bare.length > LONGEST_LINK ? `${bare.slice(0, LONGEST_LINK - 1)}…` : bare;
    links.set(shown, url);
    return shown;
  });
  return { short, links };
}

/** Splits a line into { text, link }: its links with their URLs, and @names, #tickets and `code` marked. */
export function markUp(line, links = new Map()) {
  const known = [...links.keys()].map((link) => RegExp.escape(link));
  const marks = [...known, "`[^`]*`", "(?<![\\w.])[@#]\\w+"];
  return line
    .split(new RegExp(`(${marks.join("|")})`))
    .map((text, i) => ({ text: text.replaceAll("`", ""), marked: i % 2 === 1, link: links.get(text) }))
    .filter((part) => part.text);
}
