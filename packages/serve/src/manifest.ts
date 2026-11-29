// A package file's YAML front matter, read one way wherever it is read: the package reader (templates.ts), its eval
// cases (template-eval.ts) and `agentrun deploy`, which imports this module (`@parcha/agentrun-serve/manifest`) to find
// the files a folder's package holds before it sends them, and the package's size bounds, so the deploy refuses a package
// over them before it sends anything. It loads nothing but the YAML parser.
import { parseDocument } from "yaml";

/** A package's bounds, which the package reader (templates.ts) holds every package to: each file and all the files
 *  together outside evals/ (POST /agents' own body limit), and how many files it holds, evals/ among them. */
export const MAX_FILE_BYTES = 256 << 10;
export const MAX_PACKAGE_BYTES = 1 << 20;
export const MAX_PACKAGE_FILES = 256;
/** A file of a package's evals/ (a case's fake MCP server fixture, say), which no agent is given: its own bound, apart
 *  from the agent's files' limits above. The answer's schema is given to the agent, so under evals/ too it keeps those. */
export const MAX_EVAL_FILE_BYTES = 32 << 20;

/** The front matter: the text between a `---` line at the file's top and the next `---` line. */
const FRONT = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** A file's front matter, parsed (core schema, unique keys, no merge keys, no aliases), and the body after it; or why it
 *  does not read (`problem`, said after "its front matter"); undefined when the file has none. */
export function frontMatter(text: string): { data: unknown; body: string } | { problem: string } | undefined {
  const match = FRONT.exec(text);
  if (!match) return undefined;
  const doc = parseDocument(match[1]!, { schema: "core", merge: false, uniqueKeys: true, strict: true });
  if (doc.errors.length) return { problem: `is not YAML: ${doc.errors[0]!.message.split("\n")[0]}` };
  try {
    return { data: doc.toJS({ maxAliasCount: 0 }), body: text.slice(match[0].length) };
  } catch (error) {
    return { problem: `is refused: ${(error as Error).message}` };
  }
}

/** agent.md's manifest, its front matter when that reads as a mapping, else undefined (the package reader says why). */
export function manifestOf(text: string): Record<string, unknown> | undefined {
  const front = frontMatter(text);
  if (!front || "problem" in front) return undefined;
  const { data } = front;
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined;
}
