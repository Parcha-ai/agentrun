// grep's glob, for every backend: LocalWorkspace's grep worker, and ArchilWorkspace where the disk's grep cannot take
// the glob as given. No imports, so the worker starts with nothing else to load.

/**
 * One step of a glob: a literal code unit, `?` (one code unit but "/"), `*` (a run of them), `**` (a run of any code
 * unit but a line terminator) or, for `**` followed by "/", `opt`: nothing, or the steps after it up to `end` (such a run,
 * then "/").
 */
type Step = { kind: "lit"; unit: number } | { kind: "one" } | { kind: "star" } | { kind: "any" } | { kind: "opt"; end: number };

/**
 * The longest glob a grep takes where the glob is tested on serve's own thread (ArchilWorkspace): a test costs the
 * path's length times the glob's, for each path the disk gives back.
 */
export const GLOB_MAX = 256;

const SLASH = 0x2f;
/** What a regex's `.` does not match: \n, \r, U+2028, U+2029. */
const lineEnd = (unit: number): boolean => unit === 0x0a || unit === 0x0d || unit === 0x2028 || unit === 0x2029;

function stepsOf(glob: string): Step[] {
  const steps: Step[] = [];
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        steps.push({ kind: "opt", end: steps.length + 3 }, { kind: "any" }, { kind: "lit", unit: SLASH });
      } else steps.push({ kind: "any" });
    } else if (glob[i] === "*") steps.push({ kind: "star" });
    else if (glob[i] === "?") steps.push({ kind: "one" });
    else steps.push({ kind: "lit", unit: glob.charCodeAt(i) });
  }
  return steps;
}

/**
 * A glob (`*`, `**`, `?`) as a test of a whole relative path, code unit by code unit: `*` is a run with no "/", `**` a
 * run with no line terminator, `**` then "/" nothing or such a run ending in "/", `?` one code unit but "/", anything
 * else itself (the `^…$` regex this module built before). It runs the glob as a set of states over the path in one
 * pass, so a test costs at most the path's length times the glob's length: the model writes the glob, and a
 * backtracking regex took seconds of the event loop on a 30-character name against a dozen `*`s.
 */
export function globMatcher(glob: string): (path: string) => boolean {
  const steps = stepsOf(glob);
  const done = steps.length;
  const stack: number[] = [];
  /** `from` and every state it reaches with no code unit read, marked in `into`. */
  const reach = (into: Uint8Array, from: number): void => {
    stack.push(from);
    while (stack.length > 0) {
      const at = stack.pop()!;
      if (into[at] === 1) continue;
      into[at] = 1;
      if (at === done) continue;
      const step = steps[at]!;
      if (step.kind === "star" || step.kind === "any") stack.push(at + 1);
      else if (step.kind === "opt") stack.push(at + 1, step.end);
    }
  };
  return (path) => {
    let now = new Uint8Array(done + 1);
    let next = new Uint8Array(done + 1);
    reach(now, 0);
    for (let i = 0; i < path.length; i++) {
      const unit = path.charCodeAt(i);
      next.fill(0);
      let alive = false;
      for (let at = 0; at < done; at++) {
        if (now[at] !== 1) continue;
        const step = steps[at]!;
        const to = step.kind === "lit" ? (unit === step.unit ? at + 1 : -1)
          : step.kind === "one" ? (unit !== SLASH ? at + 1 : -1)
          : step.kind === "star" ? (unit !== SLASH ? at : -1)
          : step.kind === "any" ? (lineEnd(unit) ? -1 : at)
          : -1;
        if (to !== -1) { reach(next, to); alive = true; }
      }
      if (!alive) return false;
      [now, next] = [next, now];
    }
    return now[done] === 1;
  };
}
