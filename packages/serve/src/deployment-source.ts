/** Source-side deployment preparation. This module performs bounded local discovery and snapshot capture only;
 * authentication, destination selection and upload belong to the CLI. No source model task is started. */
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, delimiter } from "node:path";
import { selectedNative } from "./native/connection.js";
import { discoverSources } from "./native/source-discovery.js";
import { isNativeRuntime, sourceRuntimeProtocol, SOURCE_RUNTIME_FACTS } from "./native/runtimes.js";
import { exportSourceSnapshot, SourceSnapshotError } from "./native/source-snapshot.js";
import { isSourceRuntime, type SourceRuntime, type SourceTarget, type SourceSnapshot, type SourceSnapshotOptions, type SourceNativeExclusion } from "./native/source-snapshot-types.js";
import { withCodexPolicyCapture } from "./native/source-codex-policy.js";
import type { NativeSelector } from "./native/types.js";
import { runnerSecrets } from "./runner/redact.js";
import { sourceConfigHome } from "./native/source-portable.js";
export { sourceSkillId } from "./native/source-snapshot-types.js";
export { discoverSources } from "./native/source-discovery.js";

export type DeploymentSourceOptions = {
  project: string;
  runtime: SourceRuntime;
  selector?: NativeSelector;
  environment?: NodeJS.ProcessEnv;
  secretValues?: readonly string[];
  signal?: AbortSignal;
  excludeNative?: readonly SourceNativeExclusion[];
  excludeTools?: readonly string[];
  excludeSkills?: readonly string[];
};

async function setupTarget(runtime: SourceRuntime, project: string, selector: NativeSelector, environment: NodeJS.ProcessEnv): Promise<SourceTarget> {
  const named = SOURCE_RUNTIME_FACTS[runtime].namedSelector;
  if (selector.kind !== "project" && selector.kind !== named || selector.kind === "project" && selector.name !== undefined)
    throw new SourceSnapshotError("source_unavailable", "Select this harness's project setup or one of its discovered named agents.");
  return (await discoverSources({ project, runtime, selector, env: environment })).targets[0]!;
}

export async function deploymentSource(options: DeploymentSourceOptions): Promise<{ target: SourceTarget; snapshot: SourceSnapshot }> {
  if (process.platform !== "linux" && process.platform !== "darwin") throw new SourceSnapshotError("unsupported_platform", "Agent setup deployment requires Linux or macOS (with Python 3).");
  if (!isSourceRuntime(options.runtime) || typeof options.project !== "string" || !options.project.trim())
    throw new SourceSnapshotError("source_unavailable", "Select a project and a supported source harness.");
  const environment = { ...(options.environment ?? process.env) }, selector = options.selector ?? { kind: "project" as const };
  const home = environment.HOME || homedir(), project = resolve(options.project);
  const facts = SOURCE_RUNTIME_FACTS[options.runtime], explicit = facts.homeEnvironment ? environment[facts.homeEnvironment] : undefined;
  const configHome = sourceConfigHome(options.runtime, home, environment);
  const extra = [configHome, ...(explicit && isAbsolute(explicit) ? [explicit] : [])];
  const cursorData = sourceRuntimeProtocol(options.runtime) === "cursor-settings" ? environment.CURSOR_DATA_DIR : undefined;
  if (cursorData) extra.push(cursorData);
  if (sourceRuntimeProtocol(options.runtime) === "opencode-settings") extra.push(join(environment.XDG_DATA_HOME || join(home, ".local", "share"), "opencode"), ...(environment.OPENCODE_CONFIG ? [dirname(resolve(project, environment.OPENCODE_CONFIG))] : []));
  if (sourceRuntimeProtocol(options.runtime) === "goose-settings") for (const path of environment.GOOSE_ADDITIONAL_CONFIG_FILES?.split(delimiter).filter(Boolean) ?? []) extra.push(dirname(resolve(project, path)));
  const paths = [project, home];
  for (const path of new Set(extra)) try { if ((await stat(path)).isDirectory()) paths.push(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (paths.some(path => !isAbsolute(path))) throw new SourceSnapshotError("source_unavailable", "Source project and profile folders must have absolute paths.");
  const roots = [];
  for (const path of paths) {
    const canonical = await realpath(path), info = await stat(canonical, { bigint: true });
    if (!info.isDirectory()) throw new SourceSnapshotError("source_unavailable", "A selected source project or profile is not a directory.");
    roots.push({ path: canonical, device: info.dev.toString(), inode: info.ino.toString() });
  }
  const sourceProject = roots[0]!.path, sourceHome = roots[1]!.path;
  environment.HOME = sourceHome;
  if (cursorData) environment.CURSOR_DATA_DIR = await realpath(cursorData);
  if (explicit && facts.homeEnvironment && (["claude-json", "codex-json", "pi-settings", "cursor-settings"].includes(sourceRuntimeProtocol(options.runtime))
    || isAbsolute(explicit) && ["opencode-settings", "goose-settings"].includes(sourceRuntimeProtocol(options.runtime)))) environment[facts.homeEnvironment] = await realpath(explicit);
  let captureHome = sourceConfigHome(options.runtime, sourceHome, environment);
  try { captureHome = await realpath(captureHome); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (facts.homeEnvironment && ["claude-json", "codex-json", "pi-settings", "cursor-settings"].includes(sourceRuntimeProtocol(options.runtime)))
    environment[facts.homeEnvironment] = captureHome;
  const target: SourceTarget = isNativeRuntime(options.runtime)
    ? await selectedNative({ project: sourceProject, runtime: options.runtime, selector }, environment)
    : await setupTarget(options.runtime, sourceProject, selector, environment);
  const capture: SourceSnapshotOptions = { scope: "setup", target, home: sourceHome, environment,
    excludeNative: options.excludeNative, excludeTools: options.excludeTools, excludeSkills: options.excludeSkills,
    authorizedRoots: [...new Set(roots.map(root => root.path))], expectedRoots: [...new Map(roots.map(root => [root.path, root])).values()],
    [facts.homeOption]: captureHome,
    secretValues: runnerSecrets(environment, options.secretValues), signal: options.signal, limits: { timeoutMs: 120_000 } };
  const snapshot = await withCodexPolicyCapture(capture, () => exportSourceSnapshot(capture));
  // A deployment grant has setup authority only, even when the local discovery knows how to launch its source.
  return { target: { ...target, model: snapshot.configuration.model, skills: snapshot.skills.map(skill => skill.name),
    mcp_servers: snapshot.configuration.tools.map(tool => tool.name), capabilities: { ...target.capabilities, launch: false, approval: "unavailable" } }, snapshot };
}
