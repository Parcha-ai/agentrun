// A tool's answer too long for the model to read whole: its start shown, the whole filed in the run's work folder,
// through its Workspace, where the run's read tool pages through it with offset and limit. No shell is needed, so a run
// with no computer (a template's agent on a hosted server, say) reads all of it.
//
// pi's read pages by line, at most 50 KB a call, and shows only the first 50 KB of a line longer than that (its note
// then asks for bash). So the file keeps the answer's lines, never one line of JSON around it: JSON is laid out a value
// a line (within a bound, past which it is filed as written), and a line longer than FILED_LINE_MAX characters is broken
// into pieces of that length, said in the note. The start shown is the file's first lines, whole, so the note's offset is
// where the file goes on. Under a harness that hands its model at most so many bytes of one result, the start and its
// note are within them together: a cut after this one would take the note.
import { toldPath, type Workspace, workspaceErrorWords } from "./workspace/index.js";

/** The longest line a filed answer keeps: at three bytes of UTF-8 a character at most, well within the 50 KB pi's read
 *  shows of one line. */
export const FILED_LINE_MAX = 10_000;

/** Of a bound in bytes, what is kept for the note beside one line: its words, its numbers and the file's path. A line of
 *  the filed text is broken short enough to be shown in what is left. */
const NOTE_BYTES = 1_000;

/** The deepest indent a laid-out answer gets, in levels: a value nested deeper starts its own line at this indent. */
export const LAYOUT_DEPTH_MAX = 32;

/** The most a laid-out answer may grow to, in characters, for `text`: twice its length and 64 Ki more. Past it, the
 *  answer is filed as written (its lines broken at FILED_LINE_MAX), so no answer's layout costs more memory than that. */
export const layoutBound = (text: string) => 2 * text.length + 64 * 1024;

/** `line` in pieces of at most `max` characters, never cut inside a surrogate pair. */
function piecesOf(line: string, max: number): string[] {
  const pieces: string[] = [];
  for (let at = 0; at < line.length;) {
    let end = Math.min(at + max, line.length);
    // A high surrogate at the cut goes with its low one, to the next piece.
    if (end < line.length && /[\uD800-\uDBFF]/.test(line[end - 1]!)) end--;
    pieces.push(line.slice(at, end));
    at = end;
  }
  return pieces.length ? pieces : [line];
}

/** `text` as it is filed: JSON (an object or an array) laid out a value a line when that stays within layoutBound
 *  (`laid`), and each line past `lineMax` characters broken into pieces of that length (never inside a surrogate
 *  pair); `broken`, how many lines were. `lineMax` is FILED_LINE_MAX, or under `lineBytes`, when a line of that length
 *  would be more bytes than that, short enough that no line is (three bytes of UTF-8 a character at most). */
export function fileable(text: string, lineBytes?: number): { text: string; json: boolean; laid: boolean; broken: number; lineMax: number } {
  let laid: string | undefined;
  let json = false;
  if (/^\s*[[{]/.test(text)) {
    try {
      JSON.parse(text);
      json = true;
      laid = laidOut(text);
    } catch {
      // Not JSON after all: filed as it is.
    }
  }
  const filed = laid ?? text;
  const whole = filed.split("\n");
  // Read of the pieces themselves: a line's first piece may be short in bytes and a later one not.
  const tooLong = lineBytes !== undefined && whole.some((line) => piecesOf(line, FILED_LINE_MAX).some((piece) => Buffer.byteLength(piece) > lineBytes));
  const lineMax = tooLong ? Math.min(FILED_LINE_MAX, Math.floor(lineBytes / 3)) : FILED_LINE_MAX;
  let broken = 0;
  const lines = whole.flatMap((line) => {
    if (line.length <= lineMax) return [line];
    broken++;
    return piecesOf(line, lineMax);
  });
  return { text: broken ? lines.join("\n") : filed, json, laid: laid !== undefined, broken, lineMax };
}

/** Valid JSON `text` laid out a value a line, two spaces an indent, as JSON.stringify(value, null, 2) lays it out, but
 *  from the text's own tokens: a number is copied as written, never parsed, so an integer past 2^53 or a long decimal
 *  is filed exactly as the server sent it. The indent stops growing at LAYOUT_DEPTH_MAX levels, and undefined is the
 *  answer when the layout would pass layoutBound(text): deep or dense nesting is never padded without end. */
export function laidOut(text: string): string | undefined {
  const bound = layoutBound(text);
  let out = "";
  let depth = 0;
  const pad = () => "\n" + "  ".repeat(Math.min(depth, LAYOUT_DEPTH_MAX));
  for (let i = 0; i < text.length; i++) {
    if (out.length > bound) return undefined;
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === "{" || c === "[") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === (c === "{" ? "}" : "]")) {
        out += c + text[j];
        i = j;
      } else {
        depth++;
        out += c + pad();
      }
    } else if (c === "}" || c === "]") {
      depth--;
      out += pad() + c;
    } else if (c === ",") out += "," + pad();
    else if (c === ":") out += ": ";
    else if (!/\s/.test(c)) out += c;
  }
  return out.length > bound ? undefined : out;
}

/** The model's text for `text`, too long to be read whole: the filed text's first lines, whole, within `clip` characters,
 *  then a note naming the file (`<folder>/<stem>.txt`, or `.json` for JSON) and the read offset that goes on. A file that
 *  cannot be written still answers its start, saying why in the Workspace's words (never an error's message, which
 *  names paths), a Workspace that cannot be opened (`work` a thunk that rejects) too. `clip` is at least FILED_LINE_MAX,
 *  so the start holds at least one line. With `maxBytes`, the lines and the note together are at most that many bytes of
 *  UTF-8: the lines shown are those that fit beside the note, and a diff's index takes at most a fifth of the bound,
 *  never the room of the first line. */
export async function filedAnswer(work: Workspace | (() => Workspace | Promise<Workspace>), folder: string, stem: string, text: string, clip: number, maxBytes?: number): Promise<string> {
  const filed = fileable(text, maxBytes === undefined ? undefined : maxBytes - NOTE_BYTES);
  const lines = filed.text.split("\n");
  // Lines as read counts them ("Showing lines 1-560 of <total>"): one more than the newlines.
  const total = lines.length;
  const how = [
    ...(filed.laid ? ["its JSON laid out a value a line"] : []),
    ...(filed.broken ? [`${filed.broken} line${filed.broken > 1 ? "s" : ""} longer than ${filed.lineMax.toLocaleString("en-US")} characters broken into pieces of that length`] : []),
  ];
  const cut = (shown: number, chars: number) => `\n[cut at line ${shown} of ${total} (${chars} of ${filed.text.length} characters${how.length ? `; ${how.join("; ")}` : ""}); `;
  let path = `${folder}/${stem}.${filed.json ? "json" : "txt"}`;
  let unsaved: string | undefined;
  try {
    const into = await (typeof work === "function" ? work() : work);
    await into.write(path, filed.text);
    path = toldPath(into, path);
  } catch (error) {
    unsaved = `the whole answer could not be saved (${workspaceErrorWords(error) ?? (error as { code?: string })?.code ?? "write failed"})`;
  }
  const where = (offset: number) => unsaved ?? `the whole answer is in the run's files at ${path}: read it with offset=${offset} to go on`;
  // The bytes left for the lines and the index beside the note, its numbers at their longest.
  const room = maxBytes === undefined ? undefined : maxBytes - Buffer.byteLength(`${cut(total, filed.text.length)}${where(total + 1)}]`);
  let indexBytes: number | undefined;
  let kept = 0;
  if (room !== undefined && unsaved === undefined) {
    indexBytes = Math.max(0, Math.min(Math.floor(maxBytes! / 5), room - Buffer.byteLength(lines[0]!)));
    // The longest the index can be at that bound: what is kept for it before the lines are counted.
    const most = diffIndex(lines, 0, indexBytes);
    kept = most.endsWith("...") ? indexBytes : Buffer.byteLength(most);
  }
  let shown = 0;
  let chars = 0;
  let bytes = 0;
  while (shown < total && chars + lines[shown]!.length + 1 <= clip) {
    if (room !== undefined) {
      const more = Buffer.byteLength(lines[shown]!) + (shown ? 1 : 0);
      if (bytes + more > room - kept) break;
      bytes += more;
    }
    chars += lines[shown++]!.length + 1;
  }
  if (shown === 0 && room === undefined) shown = 1;
  const head = lines.slice(0, shown).join("\n");
  return `${head}${cut(shown, head.length)}${where(shown + 1)}${unsaved === undefined ? diffIndex(lines, shown, indexBytes) : ""}]`;
}

/** The most files a diff's index names, and the longest it runs. */
const INDEX_FILES = 300;
const INDEX_CHARS = 12_000;

/** For a unified diff (`diff --git a/... b/...` lines), where each file not wholly shown starts in the filed text and
 *  how many lines it runs, so a reader takes the files it needs by range (and passes a generated one by) rather than
 *  paging through all of it. The index says "; files past the cut, from the line each starts at (its lines):" and lists
 *  each file's path, start line and length, e.g. `a.ts 908 (120)`. With `maxBytes`, the whole index is at most that
 *  many bytes of UTF-8, and none where not even that it goes on fits. */
export function diffIndex(lines: readonly string[], shown: number, maxBytes?: number): string {
  const starts: { path: string; at: number }[] = [];
  lines.forEach((line, at) => {
    const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (match) starts.push({ path: match[2]!, at: at + 1 });
  });
  if (starts.length === 0) return "";
  const said = "; files past the cut, from the line each starts at (its lines): ";
  // What the rows may take, ", ..." kept for the one that says more are left.
  const room = maxBytes === undefined ? undefined : maxBytes - Buffer.byteLength(said) - Buffer.byteLength(", ...");
  if (room !== undefined && room < 0) return "";
  const rows: string[] = [];
  let chars = 0;
  let bytes = 0;
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1]!.at - 1 : lines.length;
    if (end <= shown) continue;
    const row = `${starts[i]!.path} ${starts[i]!.at} (${end - starts[i]!.at + 1})`;
    bytes += Buffer.byteLength(row) + (rows.length ? 2 : 0);
    if (rows.length >= INDEX_FILES || chars + row.length > INDEX_CHARS || (room !== undefined && bytes > room)) {
      rows.push("...");
      break;
    }
    rows.push(row);
    chars += row.length + 2;
  }
  return rows.length ? `${said}${rows.join(", ")}` : "";
}
