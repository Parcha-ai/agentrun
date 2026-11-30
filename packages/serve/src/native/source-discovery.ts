/** Shared source-machine discovery for portable setup import. It reports labels and configuration fingerprints,
 * never launches a model, loads an extension or opens authentication/session files. Capture remains the authority
 * for portability, secret checks and file custody. Native connection discovery keeps its narrower runtime contract. */
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, open, opendir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { discoverNative, NativeDiscoveryError, nativeMachineId, nativeMetadata } from "./discovery.js";
import { isNativeRuntime, sourceRuntimeProtocol, SOURCE_RUNTIMES, SOURCE_RUNTIME_FACTS, type SourceRuntime } from "./runtimes.js";
import { capturePiSetup } from "./source-pi.js";
import { captureOpenCodeSetup } from "./source-opencode.js";
import { captureGooseSetup } from "./source-goose.js";
import { captureCursorSetup, cursorSkillEligible } from "./source-cursor.js";
import { captureAntigravitySetup } from "./source-antigravity.js";
import { parseSourceConfiguration, sourceConfigHome, type PortableSetupInput } from "./source-portable.js";
import type { NativeSelector } from "./types.js";
import { basename } from "node:path";
import { parseDocument } from "yaml";
import type { SourceSnapshot, SourceTarget } from "./source-snapshot-types.js";

class SourceDiscoveryLimit extends Error {
  constructor() { super("Source discovery reached its 10,000-path limit. Narrow this harness's source folders, or select another harness with --runtime."); }
}

const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

async function discoverPortable(runtime: SourceRuntime, project: string, env: NodeJS.ProcessEnv, machine_id: string, selector: NativeSelector, choices: Set<string>): Promise<SourceTarget> {
  const home = env.HOME || homedir(), agentDir = sourceConfigHome(runtime, home, env);
  let binary: string | undefined;
  for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = resolve(directory, SOURCE_RUNTIME_FACTS[runtime].binary);
    try { await access(candidate, constants.X_OK); binary = candidate; break; } catch { /* next executable */ }
  }
  const checked = binary ? await nativeMetadata(binary, ["--version"], project, env) : undefined;
  const version = checked?.code === 0 ? checked.stdout.match(/(?:^|\s)(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)(?=$|\s|\()/)?.[1] ?? null : null;
  const target: SourceTarget = { runtime, project, selector, machine_id, version, model: null,
    fingerprint: "", configuration: [], skills: [], mcp_servers: [], state: "needs_verification", issues: [],
    capabilities: { launch: false, learning: true, workflows: false, approval: "unavailable", usage: false } };
  const metadata = new Map<string, string>(), tools = new Set<string>(), skills = new Set<string>();
  const result: Omit<SourceSnapshot, "digest" | "complete"> = { version: 1, scope: "setup", source: { runtime, machine_id, project, selector: target.selector },
    entries: [], blobs: {}, instructions: { text: "", layers: [] }, skills: [], configuration: { model: null, tools: [], permissions: {}, credentials: [] }, project: { git: null }, blockers: [] };
  const block = (code: string, message: string, path?: string) => { result.blockers.push({ code, message, ...(path ? { path } : {}) }); };
  let visited = 0;
  const read = async (path: string, _label: string): Promise<{ bytes?: Buffer; names?: string[] } | null> => {
    if (++visited > 10_000) throw new SourceDiscoveryLimit();
    try {
      const info = await stat(path);
      if (info.isDirectory()) {
        const names: string[] = [], directory = await opendir(path);
        try { for await (const entry of directory) { names.push(entry.name); if (names.length > 10_000) throw new Error("directory limit"); } }
        finally { await directory.close().catch(() => undefined); }
        return { names: names.sort() };
      }
      if (!info.isFile() || info.size > 1024 * 1024) throw new Error("file limit");
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const bytes = Buffer.alloc(1024 * 1024 + 1), { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        if (bytesRead > 1024 * 1024) throw new Error("file limit");
        const body = bytes.subarray(0, bytesRead);
        metadata.set(path, hash(body));
        return { bytes: body };
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") block("source_unavailable", `Cannot inspect source configuration: ${path}`);
      return null;
    }
  };
  const context = async (path: string): Promise<boolean> => {
    try { await stat(path); return true; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ENOTDIR") block("source_unavailable", `Cannot inspect source configuration: ${path}`);
      return false;
    }
  };
  const config = async (path: string) => {
    const value = await read(path, "configuration");
    if (!value?.bytes) return {};
    try { return parseSourceConfiguration(path, value.bytes.toString("utf8"), { jsonc: sourceRuntimeProtocol(runtime) === "opencode-settings" }); } catch { /* no contents in diagnostics */ }
    block("source_unavailable", `Invalid source configuration: ${path}`); return {};
  };
  const directories = async (path: string): Promise<string[]> => {
    const names: string[] = [];
    for (const name of (await read(path, "configuration"))?.names ?? []) try { if ((await stat(join(path, name))).isDirectory()) names.push(name); } catch { /* capture reports custody */ }
    return names;
  };
  const input: PortableSetupInput = { target, home, configHome: agentDir, environment: env, result, read, config, context, directories, block,
    instruction: async (path, contents) => { if (contents === undefined) await read(path, "instructions"); },
    tools: async value => { if (value && typeof value === "object") for (const name of Object.keys(value)) tools.add(name); },
    policyPresent: context, privateMetadata: async () => {}, selectableAgent: name => choices.add(name) };
  try {
    const roots = sourceRuntimeProtocol(runtime) === "pi-settings" ? await capturePiSetup({ ...input, agentDir })
      : await (sourceRuntimeProtocol(runtime) === "opencode-settings" ? captureOpenCodeSetup : sourceRuntimeProtocol(runtime) === "goose-settings" ? captureGooseSetup : sourceRuntimeProtocol(runtime) === "cursor-settings" ? captureCursorSetup : captureAntigravitySetup)(input);
    const seen = new Set<string>();
    const scan = async (path: string, depth = 0, origin = path): Promise<void> => {
      if (sourceRuntimeProtocol(runtime) === "antigravity-settings" && depth > 1) return;
      if (sourceRuntimeProtocol(runtime) === "cursor-settings" && !cursorSkillEligible(path, depth)) return;
      if (depth > 32 || !await context(path)) return;
      const canonical = await realpath(path);
      if (seen.has(canonical)) return; seen.add(canonical);
      if (!(await stat(canonical)).isDirectory()) return;
      const data = await read(canonical, "skills");
      if (!data?.names) return;
      if (data.names.includes("SKILL.md")) {
        const body = (await read(join(canonical, "SKILL.md"), "skills"))?.bytes?.toString("utf8");
        const frontmatter = body?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
        let name: string | undefined;
        try { const value = frontmatter && parseDocument(frontmatter).toJS({ maxAliasCount: 0 }); name = sourceRuntimeProtocol(runtime) === "cursor-settings" ? basename(path) : typeof value?.name === "string" ? value.name : sourceRuntimeProtocol(runtime) === "antigravity-settings" ? basename(path) : undefined; } catch { /* capture reports invalid front matter */ }
        if (name) skills.add(name);
        if (!["cursor-settings", "opencode-settings", "goose-settings"].includes(sourceRuntimeProtocol(runtime))) return;
      }
      for (const name of data.names) if (sourceRuntimeProtocol(runtime) === "goose-settings" ? ![".git", ".hg", ".svn"].includes(name)
        : sourceRuntimeProtocol(runtime) === "opencode-settings" ? /\/(?:\.claude|\.agents)\/skills$/.test(origin) || !name.startsWith(".") : !name.startsWith(".") && name !== "node_modules") await scan(join(canonical, name), depth + 1, origin);
    };
    for (const path of roots) await scan(path);
  } catch (error) {
    if (!(error instanceof SourceDiscoveryLimit)) throw error;
    block("source_limit", error.message);
  }
  if (!binary) block("source_unavailable", `Install ${runtime} on this machine and add it to PATH.`);
  target.configuration = [...metadata].sort(([a], [b]) => a.localeCompare(b)).map(([path, sha256]) => ({ path, sha256 }));
  target.model = result.configuration.model; target.skills = [...skills].sort(); target.mcp_servers = [...tools].sort();
  target.issues = result.blockers.map(item => item.message); target.state = target.issues.length ? "needs_attention" : "needs_verification";
  target.fingerprint = hash(JSON.stringify([target.runtime, version, target.selector, target.configuration]));
  return target;
}

export async function discoverSources(options: { project: string; runtime?: SourceRuntime; selector?: NativeSelector; env?: NodeJS.ProcessEnv }): Promise<{ machine_id: string; targets: SourceTarget[] }> {
  const env = options.env ?? process.env;
  let project: string;
  try { project = await realpath(resolve(options.project)); if (!(await stat(project)).isDirectory()) throw new NativeDiscoveryError(); }
  catch { throw new NativeDiscoveryError(); }
  const machine_id = await nativeMachineId(), targets: SourceTarget[] = [];
  for (const runtime of options.runtime ? [options.runtime] : SOURCE_RUNTIMES) {
    if (isNativeRuntime(runtime)) targets.push(...(await discoverNative({ project, runtime, env })).targets);
    else {
      const choices = new Set<string>();
      targets.push(await discoverPortable(runtime, project, env, machine_id, options.selector ?? { kind: "project" }, choices));
      if (!options.selector) for (const name of choices) targets.push(await discoverPortable(runtime, project, env, machine_id, { kind: "agent", name }, new Set()));
    }
  }
  return { machine_id, targets };
}
