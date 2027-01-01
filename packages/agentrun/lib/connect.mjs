// Run the observation worker shipped with this CLI, including its detached daemon.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, existsSync, lstatSync, realpathSync } from "node:fs";
import { access, lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { constants as os, homedir, userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { proxied, throughProxy } from "./https-proxy.mjs";
import { cacheOf, onPath } from "./pin.mjs";
import { privateFile, readJson } from "./cli.mjs";
import { configFileOf } from "./login.mjs";
import { CLOUD_URL } from "./target.mjs";

const exec = promisify(execFile);
const pythonVersion = "3.12.16";
const pythonRelease = "20261201";
// SHA-256 of the install_only_stripped archives in astral-sh/python-build-standalone.
const digests = {
  "x86_64-apple-darwin": "67787e702e1deee0e5b718668371b122ae3df669298890c47a5a1b03874b1607",
  "aarch64-apple-darwin": "36a3944fac60849b70a557f7b3ae6bbe71ffd8776a903b836e9517067de83f65",
  "x86_64-unknown-linux-gnu": "9c494efad4224aa6f6ed2e0083ff26abd2a743c6698451fd99758974b453a617",
  "aarch64-unknown-linux-gnu": "75e8448caee1ad84d8ed3b923e7f48046da746b5f944acc9ff0834b5d27d4f67",
  "x86_64-unknown-linux-musl": "ad900e9a764790468b375d17864924907ff7d35cfeea9d43369f41cacfeddb2d",
  "aarch64-unknown-linux-musl": "c796c6effc4a8dee6bd724b4558fda79515d555799a819a6f586a862c2bc2273",
};

async function executable(path) {
  try { await access(path, constants.X_OK); return true; }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

class DownloadError extends Error {}

async function downloadPython({ env, digest, url, signal, get }) {
  const restore = throughProxy(env);
  try {
    const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(300_000)]);
    const response = await get(url, { signal: downloadSignal });
    if (!response.ok || !response.body) throw new DownloadError(`HTTP ${response.status}`);
    const hash = createHash("sha256");
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > 48 * 1024 * 1024) throw new DownloadError("archive exceeds 48 MiB");
      hash.update(chunk);
      chunks.push(chunk);
    }
    if (hash.digest("hex") !== digest) throw new DownloadError("SHA-256 mismatch");
    return Buffer.concat(chunks);
  } catch (error) {
    // Only include our own details. A transport error can include the proxy's login.
    const detail = error instanceof DownloadError ? ` (${error.message})` : "";
    const route = proxied(url) ? "through the proxy" : "directly";
    throw new Error(`Could not download connector Python from ${new URL(url).hostname} ${route}${detail} — install Python 3.12 or newer on PATH to avoid the download.`);
  } finally {
    restore();
  }
}

export async function installConnectorPython({ env = process.env, root, digest, url, signal, get = fetch }) {
  if (!isAbsolute(root)) throw new Error("The connector runtime cache needs an absolute path.");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
    throw new Error("Use a private, user-owned directory for the connector runtime cache.");
  }
  const installed = join(root, digest);
  const python = join(installed, "bin/python3");
  if (await executable(python)) return python;

  const work = await mkdtemp(join(root, ".install-"));
  try {
    const contents = await downloadPython({ env, digest, url, signal, get });
    const archive = join(work, "runtime.tar.gz");
    await writeFile(archive, contents, { mode: 0o600 });
    const tar = onPath("tar", { PATH: "/usr/bin:/bin" });
    if (!tar) throw new Error("The connector needs the system tar utility to unpack Python.");
    await exec(tar, ["-xzf", archive, "-C", work], { signal, env: { PATH: "/usr/bin:/bin" } });
    if (!await executable(join(work, "python/bin/python3"))) throw new Error("The connector archive contains no runnable Python.");
    signal.throwIfAborted();
    try { await rename(join(work, "python"), installed); }
    catch (error) {
      // Concurrent installs each verify their own private archive. Only a complete directory wins.
      if (!["EEXIST", "ENOTEMPTY"].includes(error.code) || !await executable(python)) throw error;
    }
    return python;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function connectorPython(env, signal) {
  if (!["darwin", "linux"].includes(process.platform)) {
    throw new Error("The source connector needs macOS or Linux. On Windows, run agentrun connect inside WSL.");
  }
  // A restricted host may have only its own Python. Probe the standard-library modules the
  // worker needs and resolve shims to the interpreter the detached worker should keep.
  for (const name of ["python3", "python3.12", "python3.13", "python3.14", "python3.15"]) {
    const candidate = onPath(name, env);
    if (!candidate) continue;
    try {
      const { stdout } = await exec(candidate, ["-I", "-S", "-c",
        "import ensurepip, fcntl, sqlite3, ssl, sys, venv\nif sys.version_info < (3, 12): sys.exit(1)\nprint(sys.executable)"],
      { env, signal, timeout: 5000 });
      if (isAbsolute(stdout.trim())) return stdout.trim();
    } catch { signal.throwIfAborted(); }
  }
  const arch = { x64: "x86_64", arm64: "aarch64" }[process.arch];
  const libc = process.report.getReport().header.glibcVersionRuntime ? "gnu" : "musl";
  const triple = `${arch}-${process.platform === "darwin" ? "apple-darwin" : `unknown-linux-${libc}`}`;
  const digest = digests[triple];
  if (!digest) throw new Error(`Use Python 3.12 or newer on this machine (${process.platform}-${process.arch}).`);
  const root = join(cacheOf(env), "connector-python");
  const url = `https://github.com/astral-sh/python-build-standalone/releases/download/${pythonRelease}/cpython-${pythonVersion}%2B${pythonRelease}-${triple}-install_only_stripped.tar.gz`;
  if (!existsSync(join(root, digest, "bin/python3"))) {
    process.stderr.write(`agentrun connect: downloading Python ${pythonVersion} for the connector (once).\n`);
  }
  return installConnectorPython({ env, root, digest, url, signal });
}

const actions = new Set(["discover", "status", "daemon", "startup", "disconnect"]);

function option(args, name) {
  for (let i = args.length - 1; i >= 0; i--) {
    if (args[i] === name) return args[i + 1];
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
  }
}

function originOfBase(value) {
  if (!value) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function targetOfBase(value) {
  if (!originOfBase(value)) return undefined;
  return value.replace(/\/(?:api\/)?v2\/?$/, "").replace(/\/$/, "");
}

export function stateDirOf(args, env) {
  const home = env.HOME || homedir();
  const given = option(args, "--state-dir");
  if (given === undefined) return join(home, ".agentrun");
  if (given === "~") return home;
  if (given.startsWith("~/")) return join(home, given.slice(2));
  if (given.startsWith("~")) {
    const slash = given.indexOf("/");
    const user = slash === -1 ? given.slice(1) : given.slice(1, slash);
    const rest = slash === -1 ? "" : given.slice(slash + 1);
    try {
      const me = userInfo();
      if (user === me.username && me.homedir) return rest ? join(me.homedir, rest) : me.homedir;
    } catch {
      return undefined;
    }
    return undefined;
  }
  return resolve(given);
}

function enrolledOriginOf(args, env) {
  const dir = stateDirOf(args, env);
  if (dir === undefined) return undefined;
  try {
    if (realpathSync(dir) !== resolve(dir)) return undefined;
    const info = lstatSync(dir);
    if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077) !== 0) {
      return undefined;
    }
    const text = privateFile(join(dir, "config.json"));
    if (text === undefined) return undefined;
    const data = JSON.parse(text);
    if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
    if (typeof data.connector_id !== "string" || !data.connector_id) return undefined;
    if (typeof data.origin !== "string" || !data.origin) return undefined;
    return data.origin;
  } catch {
    return undefined;
  }
}

export function observerCommand(argv, env) {
  const args = [...argv];
  const action = actions.has(args[0]) ? args.shift() : "connect";
  const childEnv = { ...env };
  const explicitKey = option(args, "--credential-env");
  // The observer daemon outlives this command. Only the explicit enrollment
  // variable may reach the Python entry, which consumes it before starting workers.
  for (const name of ["AGENTRUN_API_KEY", "AGENTRUN_TOKEN", "AGENTRUN_CONNECT_ENROLLMENT"]) {
    if (name !== explicitKey || !["connect", "disconnect"].includes(action)) delete childEnv[name];
  }
  if (action !== "connect" && action !== "disconnect") return { args: [action, ...args], env: childEnv };
  const file = configFileOf(env);
  const saved = readJson(file, privateFile(file)) ?? {};
  const explicitOrigin = option(args, "--origin");
  const selected = explicitOrigin ?? (action === "connect"
    ? targetOfBase(env.AGENTRUN_BASE_URL || saved.base_url || env.AGENTRUN_CLOUD_URL || CLOUD_URL)
    : enrolledOriginOf(args, env));
  if (action === "connect" && selected && explicitOrigin === undefined) args.push("--origin", selected);
  const hasCredential = args.some(arg => ["--credential-env", "--credential-file", "--device-auth"].includes(arg.split("=")[0]));
  if (selected && !hasCredential) {
    // Never forward a token from one CLI login to another origin.
    const normalized = originOfBase(selected);
    const key = normalized && (normalized === originOfBase(env.AGENTRUN_BASE_URL) && env.AGENTRUN_API_KEY ||
      normalized === originOfBase(saved.base_url) && saved.api_key);
    if (key && (option(args, "--workspace-id") || process.stdin.isTTY || action === "disconnect")) {
      if (action === "disconnect" && explicitOrigin === undefined) args.push("--origin", selected);
      childEnv.AGENTRUN_CONNECT_ENROLLMENT = key;
      args.push("--credential-env", "AGENTRUN_CONNECT_ENROLLMENT");
    }
  }
  return { args: [action, ...args], env: childEnv };
}

export async function runConnect(argv, env = process.env) {
  if (argv.length === 1 && ["--help", "-h"].includes(argv[0])) {
    console.log("Usage: agentrun connect [--origin URL] [--workspace-id ID] [--select ID | --subscribe-project ID | --subscribe-harness claude|codex|pi|opencode|goose|cursor|antigravity|copilot]\n" +
      "Choose sessions interactively or subscribe to future sessions in a project or harness.\n" +
      "  --share-session-details also shares the selected sessions' conversation, tool arguments and results with this workspace.\n" +
      "  --allow-remote-commands also allows this workspace to run remote replies and setup capture on selected harnesses.\n" +
      "    Remote turns run their tools unattended, read-only by default and with no MCP server: Claude in plan mode, pi and\n" +
      "    Copilot with only their file-reading tools, Codex in its read-only sandbox without web search, Goose with no tools.\n" +
      "    opencode, Cursor and Antigravity are refused.\n" +
      "  --remote-tools own-config runs remote turns on every harness with your own CLI permission settings instead.\n" +
      "  --pass-env NAME shares one local variable with every selected remote CLI and its tools. Repeat for more names.\n" +
      "  agentrun connect discover | status | disconnect\n" +
      "  agentrun connect daemon start | stop\n" +
      "  --state-dir DIR selects a private connection directory. --credential-file FILE supplies an origin-bound key.");
    return 0;
  }
  const command = observerCommand(argv, env);
  const controller = new AbortController();
  let child;
  let interrupted;
  const handlers = ["SIGINT", "SIGTERM", "SIGHUP"].map((name) => {
    const handler = () => {
      interrupted ??= name;
      if (child) child.kill(name);
      else controller.abort();
    };
    process.on(name, handler);
    return [name, handler];
  });
  try {
    const python = await connectorPython(env, controller.signal);
    controller.signal.throwIfAborted();
    const packed = new URL("../connector/", import.meta.url);
    const fromArchive = existsSync(new URL("requirements.txt", packed));
    const source = fromArchive ? new URL("agentrun_connector/", packed) : new URL("../../../connector/src/agentrun_connector/", import.meta.url);
    const requirements = fromArchive ? new URL("requirements.txt", packed) : new URL("../../../scripts/python-release/connector-smoke-requirements.txt", import.meta.url);
    const bootstrap = fileURLToPath(new URL("./connect-bootstrap.py", import.meta.url));
    child = spawn(python, ["-I", "-B", bootstrap, join(cacheOf(env), "observer"),
      fileURLToPath(source), fileURLToPath(requirements), ...command.args], { env: command.env, stdio: "inherit" });
    const { code, signal } = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    return interrupted ? 128 + os.signals[interrupted] : code ?? (128 + os.signals[signal]);
  } catch (error) {
    if (interrupted) return 128 + os.signals[interrupted];
    throw error;
  } finally {
    for (const [name, handler] of handlers) process.off(name, handler);
  }
}
