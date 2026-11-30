/** Source adapters operate only through the bounded capture reader. They never start tools or providers. */
import type { SourceSnapshot, SourceTarget } from "./source-snapshot-types.js";
import { parse as toml } from "smol-toml";
import { parseDocument } from "yaml";
import { isAbsolute, join } from "node:path";
import { sourceRuntimeProtocol, type SourceRuntime } from "./runtimes.js";

export function sourceConfigHome(runtime: SourceRuntime, home: string, env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform = process.platform): string {
  switch (sourceRuntimeProtocol(runtime)) {
    case "claude-json": return env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    case "codex-json": return env.CODEX_HOME || join(home, ".codex");
    case "pi-settings": return env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
    case "opencode-settings": return join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
    case "goose-settings": return env.GOOSE_PATH_ROOT && isAbsolute(env.GOOSE_PATH_ROOT) ? join(env.GOOSE_PATH_ROOT, "config")
      : platform === "darwin" ? join(home, "Library", "Application Support", "Block", "goose") : join(env.XDG_CONFIG_HOME || join(home, ".config"), "goose");
    case "cursor-settings": return env.CURSOR_CONFIG_DIR || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "cursor") : join(home, ".cursor"));
    case "antigravity-settings": return join(home, ".gemini", "antigravity-cli");
  }
}

/** JSONC comments and trailing commas are syntax only; quoted values are copied byte for byte. */
function jsonc(text: string): string {
  let clean = "", quoted = false;
  for (let at = 0; at < text.length; at++) {
    const char = text[at]!;
    if (quoted) {
      clean += char;
      if (char === "\\") clean += text[++at] ?? "";
      else if (char === '"') quoted = false;
    } else if (char === '"') { quoted = true; clean += char; }
    else if (char === "/" && text[at + 1] === "/") {
      clean += " "; while (at + 1 < text.length && !/[\r\n]/.test(text[at + 1]!)) at++;
    } else if (char === "/" && text[at + 1] === "*") {
      const end = text.indexOf("*/", at + 2); if (end === -1) throw new Error("Unclosed configuration comment");
      clean += " "; at = end + 1;
    } else clean += char;
  }
  let result = ""; quoted = false;
  for (let at = 0; at < clean.length; at++) {
    const char = clean[at]!;
    if (quoted) {
      result += char;
      if (char === "\\") result += clean[++at] ?? "";
      else if (char === '"') quoted = false;
    } else if (char === '"') { quoted = true; result += char; }
    else if (char !== "," || !/^\s*[}\]]/.test(clean.slice(at + 1))) result += char;
  }
  return result;
}

export function parseSourceConfiguration(path: string, text: string, options: { jsonc?: boolean } = {}): Record<string, any> {
  let parsed: unknown;
  if (/\.toml$/i.test(path)) parsed = toml(text);
  else if (/\.ya?ml$/i.test(path)) {
    const document = parseDocument(text);
    if (document.errors.length) throw new Error("Invalid YAML configuration");
    parsed = document.toJS({ maxAliasCount: 0 });
  } else parsed = JSON.parse(options.jsonc || /\.jsonc$/i.test(path) ? jsonc(text) : text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Configuration must be an object");
  return parsed as Record<string, any>;
}

export type PortableSetupInput = {
  target: SourceTarget;
  home: string;
  configHome: string;
  environment: Readonly<Record<string, string | undefined>>;
  excludeNative?: readonly string[];
  result: Omit<SourceSnapshot, "digest" | "complete">;
  read(path: string, label: string): Promise<{ bytes?: Buffer; names?: string[] } | null>;
  /** Metadata only: child directory names, never application file contents. */
  directories(path: string): Promise<string[]>;
  config(path: string): Promise<Record<string, any>>;
  instruction(path: string, contents?: string): Promise<void>;
  tools(value: unknown, label: string): Promise<void>;
  context(path: string): Promise<boolean>;
  policyPresent(path: string): Promise<boolean>;
  privateMetadata(path: string, format?: "json" | "token"): Promise<void>;
  /** A fixed boolean classification from the private reader; no account identifiers or values leave it. */
  remoteConfiguration?(path: string): Promise<boolean>;
  selectableAgent?(name: string): void;
  block(code: string, message: string, path?: string): void;
};
