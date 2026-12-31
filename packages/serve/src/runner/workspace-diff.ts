// Claude Code's get_workspace_diff. Only the run's own shell sees the checkout. No client text goes into this command.
import { setImmediate } from "node:timers/promises";
import { privateKeyEnd } from "../redact/match.js";
import { within } from "../workspace/computer-reconnect.js";
import type { FileNamesOptions } from "./file-names.js";

const FILES = 200;
const LINES = 2_000;
const BYTES = 512 << 10;
const TIME_MS = 10_000;
/** What the command exits with where there is no checkout. */
const NO_CHECKOUT = 3;
// Room for Git's headers and context. Even after a very large patch, keep counting later files.
const PATCH_BYTES = 2 << 20;
/** The shortest line of a held value of several lines that is looked for by itself. */
const HELD_LINE_MIN = 16;
/** What a terminal would act on instead of drawing: every control character but the tab, and the signs that turn the
 *  writing direction. */
const STEERS = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g;
/** Each of them as a sign to see: a carriage return as ␍, one with no picture as U+FFFD. */
const seen = (line: string): string => line.replace(STEERS, (sign) => (sign < " " ? String.fromCharCode(0x2400 + sign.charCodeAt(0)) : "\ufffd"));

/** The run may work at the root or in the server's repo/ checkout (pr-checkout.ts). Read names NUL-delimited,
 *  then one numstat and patch per file. Literal pathspecs keep a name from selecting another file. A no-index
 *  comparison exits 1 for a difference. Never refresh the index, fetch missing objects or run configured programs. */
const COMMAND = `
set -eo pipefail
export LC_ALL=C GIT_OPTIONAL_LOCKS=0 GIT_NO_LAZY_FETCH=1 GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1
unset GIT_EXTERNAL_DIFF GIT_DIFF_OPTS GIT_CONFIG_PARAMETERS
if [ ! -e .git ]; then [ ! -L repo ] && [ -d repo ] && cd repo || exit ${NO_CHECKOUT}; fi
[ -e .git ] || exit ${NO_CHECKOUT}
# Counted on after the settings the run's own shell policy gives git this way (bash-read-only.ts policyEnv): they stay.
filters=\${GIT_CONFIG_COUNT:-0}
g() {
  git --no-pager -c core.attributesFile=/dev/null -c core.hooksPath=/dev/null -c core.fsmonitor=false -c protocol.allow=never \\
    -c diff.autoRefreshIndex=false -c core.quotePath=true -c diff.submodule=short -c diff.context=3 "$@"
}
[ "$(g rev-parse --is-inside-work-tree)" = true ] || exit 1
# --no-textconv does not disable clean filters on working tree files. By environment: a key there may hold any character.
while IFS= read -r -d '' key; do export "GIT_CONFIG_KEY_$filters=$key" "GIT_CONFIG_VALUE_$filters="; filters=$((filters+1)); done < <(g config -z --name-only --get-regexp '^filter\\..*\\.(clean|process|required)$')
export GIT_CONFIG_COUNT=$filters
head=$(g rev-parse --verify -q HEAD) || head=
tip=$head
if [ -z "$tip" ]; then tip=$(g hash-object -t tree --stdin </dev/null); fi
printf '%s\\0' "$head"
delta() { g diff --no-ext-diff --no-textconv --no-color --ignore-submodules=dirty -M "$@"; }
names() {
  delta --name-status -z "$@" -- . ':(exclude).agentrun'
}
piece() {
  if [ "$status" = '?' ]; then
    # Nothing to compare: another checkout in this one, listed as its folder, or a file that is gone by now.
    [ -f "$path" ] || [ -L "$path" ] || return 0
    delta --no-index --numstat $patch -- /dev/null "./$path" || [ "$?" = 1 ]
  elif [ -n "$old" ]; then
    GIT_LITERAL_PATHSPECS=1 delta --numstat $patch "$@" -- "$old" "$path"
  else
    GIT_LITERAL_PATHSPECS=1 delta --no-renames --numstat $patch "$@" -- "$path"
  fi
}
show() {
  count=0
  left=${PATCH_BYTES}
  while IFS= read -r -d '' status; do
    IFS= read -r -d '' path
    old=
    case "$status" in R*) old=$path; IFS= read -r -d '' path;; esac
    count=$((count+1))
    if [ "$count" -gt ${FILES} ]; then continue; fi
    patch=-p
    if [ "$left" -le 0 ]; then patch=; fi
    # Drain the pipe to preserve git's exit status. Never send a partial patch as a whole one.
    raw=$(piece "$@" | { head -c ${BYTES * 2}; cat >/dev/null; } | tr '\\000' '?')
    if [ "$status" = '?' ] && [ -z "$raw" ]; then count=$((count-1)); continue; fi
    size=\${#raw}
    left=$((left-size))
    if [ "$size" -ge ${BYTES * 2 - 1} ] || [ -z "$patch" ]; then raw=\${raw%%$'\\n'*}; fi
    printf '%s\\0%s\\0%s\\0%s\\0' "$status" "$path" "$old" "$raw"
  done
  printf '\\0%s\\0' "$count"
}
{
  names "$tip"
  g ls-files -z --others --exclude-standard -- . ':(exclude).agentrun' |
    while IFS= read -r -d '' name; do printf '?\\0%s\\0' "$name"; done
} | {
  show "$tip"
  if [ "$count" = 0 ] && [ -n "$head" ]; then
    for ref in repo/head pr/head; do
      base=$(g rev-parse --verify -q "refs/$ref^{commit}") || continue
      [ "$base" != "$head" ] || break
      printf '%s\\0%s\\0' "$ref" "$base"
      names "$base" "$head" | show "$base" "$head"
      break
    done
  fi
}
`;

export interface Hunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

type Redact = FileNamesOptions["redact"];

/** Check both versions with context and without the diff markers, across all hunks, before cutting any lines.
 *  If a redaction spans lines we cannot put the result back on individual lines safely. The hunks may show only part of
 *  a private key or of a held value of several lines (`heldLines`): that is not shown either. Nor is a file over LINES
 *  in which anything is covered, whose every line would be read again. A key the run holds no copy of, changed in its
 *  middle alone, is shown there: nothing in those lines says what they are. */
function hunksOf(raw: string, redact: Redact, heldLines: readonly string[]) {
  const hunks: Hunk[] = [];
  for (const line of raw.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (header) {
      const oldLines = Number(header[2] ?? 1);
      const newLines = Number(header[4] ?? 1);
      hunks.push({ oldStart: Number(header[1]) + Number(!oldLines), oldLines, newStart: Number(header[3]) + Number(!newLines), newLines, lines: [] });
    } else if (hunks.length && /^[ +\-]/.test(line)) {
      hunks.at(-1)!.lines.push(line);
    }
  }
  const lines = hunks.flatMap((hunk) => hunk.lines);
  for (const side of ["-", "+"]) {
    const text = lines.filter((line) => line[0] === " " || line[0] === side).map((line) => line.slice(1)).join("\n");
    for (const match of text.matchAll(/-----BEGIN/g)) if (privateKeyEnd(text, match.index) >= 0) return undefined;
    if (/-----END [^\n-]*PRIVATE KEY/.test(text) || heldLines.some((line) => text.includes(line))) return undefined;
    const cut = redact(text);
    if (cut !== text && (lines.length > LINES || cut !== text.split("\n").map((line) => redact(line)).join("\n"))) return undefined;
  }
  let left = LINES;
  for (const hunk of hunks) {
    hunk.lines = hunk.lines.slice(0, left).map((line) => line[0] + seen(redact(line.slice(1))));
    left -= hunk.lines.length;
  }
  return { hunks: hunks.filter((hunk) => hunk.lines.length), capped: lines.length > LINES };
}

async function parseDiff(output: string, redact: Redact, held: readonly string[], signal: AbortSignal) {
  const heldLines = held.flatMap((value) => (value.includes("\n") ? value.split(/\r?\n/).filter((line) => line.length >= HELD_LINE_MIN) : []));
  const fields = output.split("\0");
  const head = fields.shift()!;
  const headCommits = head ? [head] : [];
  let source: { kind: "working-tree" } | { kind: "branch"; baseBranch: string; baseRef: string } = { kind: "working-tree" };
  if (fields[0] === "" && fields[1] === "0" && fields[2]) {
    const [, , baseBranch, baseRef] = fields.splice(0, 4);
    source = { kind: "branch", baseBranch, baseRef };
    headCommits.push(baseRef);
  }
  const stats = { filesCount: 0, linesAdded: 0, linesRemoved: 0 };
  const perFileStats = [];
  const hunks: { path: string; hunks: Hunk[] }[] = [];
  const lineCapped: string[] = [];
  const skippedLarge: string[] = [];
  const restricted: string[] = [];
  let left = BYTES;
  let since = performance.now();
  while (fields[0]) {
    // Let an interrupt and the deadline through during a long read of many files.
    if (performance.now() - since > 20) {
      await setImmediate();
      if (signal.aborted) return undefined;
      since = performance.now();
    }
    const [kind, name, old, raw] = fields.splice(0, 4);
    const path = old ? old + " => " + name : name;
    if (/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069\ufffd]/.test(path) || redact(path) !== path) continue;
    const numbers = /^(\d+|-)\t(\d+|-)\t/.exec(raw);
    if (!numbers) return undefined;
    const added = Number(numbers[1]) || 0;
    const removed = Number(numbers[2]) || 0;
    const isBinary = numbers[1] === "-";
    const isUntracked = kind === "?";
    const status = old ? "renamed" : kind === "D" ? "removed" : kind === "A" || isUntracked ? "added" : "modified";
    perFileStats.push({ path, added, removed, isBinary, isUntracked, status, ...(old ? { previousPath: old, newPath: name } : {}), uncommittedStatus: source.kind === "branch" ? "none" : status });
    stats.filesCount++;
    stats.linesAdded += added;
    stats.linesRemoved += removed;
    if (isBinary || (!added && !removed)) continue;
    if (!raw.includes("\n")) {
      skippedLarge.push(path);
      continue;
    }
    const pieces = hunksOf(raw, redact, heldLines);
    if (!pieces) {
      restricted.push(path);
      continue;
    }
    const lines = pieces.hunks.flatMap((piece) => piece.lines);
    const bytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
    if (!lines.length || bytes > left) {
      skippedLarge.push(path);
      continue;
    }
    if (pieces.capped) lineCapped.push(path);
    left -= bytes;
    hunks.push({ path, hunks: pieces.hunks });
  }
  if (fields.length !== 3 || !/^\d+$/.test(fields[1])) return undefined;
  const changed = Number(fields[1]);
  const omitted = { files: changed - stats.filesCount, exact: true };
  // Up to FILES, a file left out for its name is counted in `omitted` alone.
  if (changed > FILES) stats.filesCount = changed;
  return { stats, perFileStats, omitted, hunks, lineCapped, skippedLarge, restricted, source, headCommits, rootId: "checkout" };
}

/** One fresh read per request, shared by clients asking at the same time. A stuck command cannot start a second.
 *  Undefined with no computer or no checkout there; it rejects when the read fails or takes too long. */
export function workspaceDiff({ hands, there, redact, held, diffMs = TIME_MS }: FileNamesOptions & { readonly diffMs?: number }) {
  const read = async (signal: AbortSignal) => {
    if (!(await there())) return { diff: undefined };
    signal.throwIfAborted();
    let output = "";
    let overflow = false;
    const ran = await hands.exec(COMMAND, {
      timeoutS: diffMs / 1000,
      onOutput: ({ stream, data }) => {
        if (stream !== "stdout" || signal.aborted) return;
        if (overflow || output.length + data.length > (8 << 20)) { overflow = true; return; }
        output += data;
      },
    }, signal);
    if (ran.exitCode === NO_CHECKOUT && !ran.timedOut) return { diff: undefined };
    const diff = overflow || signal.aborted || ran.timedOut || ran.exitCode !== 0 ? undefined : await parseDiff(output, redact, held?.() ?? [], signal);
    if (!diff) throw new Error("The run's changes could not be read.");
    return { diff };
  };
  type Diff = Awaited<ReturnType<typeof read>>["diff"];
  let active: Promise<Diff> | undefined;
  return () => {
    if (active) return active;
    const stop = new AbortController();
    const result = read(stop.signal).finally(() => { active = undefined; });
    const answer = within(result, [], diffMs).finally(() => stop.abort()).then((ended) => {
      if (!ended) throw new Error("The run's changes took too long to read.");
      return ended.diff;
    });
    return (active = answer);
  };
}
