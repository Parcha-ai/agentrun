// A timeline's change number carries a mark its server draws at start, so its literal value differs between runs of a test.
// With the clock held at `now`, these give the number of changes since the server started instead, as `now` in microseconds
// plus that count: the same on every run, so a page can still be compared byte for byte.
export const change = (cursor, now) => now * 1000 + Math.floor(cursor / 4096) - Math.floor((now * 1000) / 4096);

/** `text` with each change number in it, a page's `next_after` or a frame's id, as `change` gives it. */
export const withChanges = (text, now) =>
  text.replace(/("next_after":|^id: )(\d+)/gm, (_, name, cursor) => name + change(Number(cursor), now));
