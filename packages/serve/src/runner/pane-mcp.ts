// EXPERIMENTAL (AGENTRUN_EXPERIMENTAL_CODEX_TUI=1): the agentrun MCP server a pane's Codex session is given
// (codex-attach.ts sessionConfig `[mcp_servers.agentrun]`), so the agent publishes its work without ever holding a GitHub
// token, and reaches the web from the server. Its tools:
//   - web_search {objective, queries?, query?, n?, after?}: the run's own web_search (web-search.ts searchFor, the search
//     providers the server's plane picks, on the claim's keys); Codex's own search never runs in a pane (a code-mode
//     model's goes to a provider endpoint the run's model proxy does not serve), so this is the pane's one search;
//   - web_fetch {url, offset?, max_chars?, objective?}: one public page read by the server, the run's own web_fetch
//     (web-fetch.ts fetchFor, its public-host guard and providers, on the claim's keys), past the sandbox's egress allow
//     list;
//   both are offered wherever the pane is given them (PaneMcpOptions.web), with or without a repository;
//   - push_branch {branch?}: the workspace's HEAD pushed to refs/heads/<branch> of the run's repository (agent-repo.ts
//     pushBranch: copied out of the workspace, through the session's sandbox while one holds it, pushed from the copy
//     with a token for that one repository, never to the default branch);
//   - open_pull_request {title, body, base?}: EXPERIMENTAL, a pull request from the branch this claim last pushed, into
//     `base` (absent: the repository's default branch), through GitHub's REST API (agent-repo.ts openPullRequest).
//   - desk_write {path, content}: EXPERIMENTAL, a file of the workspace disk's desk/ or the agent's own folder written
//     whole by the server (workspace/desk-write.ts), where the pane is on a workspace disk: everything under /ws is
//     read-only to the pane's commands, so this is how it writes there;
//   - read, write, edit (and bash, when asked): the agent's sandbox's files and shell, for a CLI whose own file tools would
//     run on the runner (Claude Code's, agy's): pi's own tool definitions (their schema, words and limits, as a pi pane's
//     and a headless pi run's), each operation run in the sandbox through the pane's tool bridge (pane-bridge.ts). A path
//     under the CLI's own working directory on the runner, when that is not /workspace, is read as the same path under
//     /workspace. Never journaled here: they are the CLI's own tools, in its own conversation files.
// It listens on this machine's loopback alone (app-server, its one client, is the runner's own child), on a port the
// system chose, and answers only a request that carries its bearer token: random, this claim's, handed to Codex in an
// environment variable (PANE_MCP_TOKEN_ENV, never in its config file) and held by the run's redactor. Each call is
// journaled on the run as a tool call (KINDS.callStart, then KINDS.callEnd), its input and output redacted.
// The repository's two tools are offered only where the run names a repository. A push and a pull request run one at a
// time, in the order Codex sent them; a search or a page is read beside them, never queued behind a push.
// The agent's own MCP servers (its revision's `mcp:` grants, opened for the claim as a headless run's are: mcp-run.ts
// mcpWhereHeld) are served here too, each at /mcp/<server> under its own name and tools, behind the same token
// (PaneMcpOptions.servers): their credentials stay in the claim's gateway on the runner, and each call passes the run's
// one gate (PaneMcpOptions.gate, the web tools' too) before it goes, journaled as the pane's own are.
// Stateless Streamable HTTP through the official SDK (one McpServer per request), as computer-mcp.ts serves.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WEB_FETCH_DESCRIPTION, WEB_FETCH_PARAMETERS, WEB_SEARCH_DESCRIPTION, WEB_SEARCH_PARAMETERS } from "@parcha/agentrun-web";
import { openPullRequest, pushBranch, type PushOptions } from "./agent-repo.js";
import { KINDS } from "./journal-kinds.js";

/** The server's name: Codex's `[mcp_servers.agentrun]`, and the prefix of each tool's name in the run's journal. */
export const PANE_MCP_NAME = "agentrun";
/** The environment variable Codex reads the bearer token from (its `bearer_token_env_var`). */
export const PANE_MCP_TOKEN_ENV = "AGENTRUN_PANE_MCP_TOKEN";
/** Where the server listens: this machine's loopback. */
const LOOPBACK = "127.0.0.1";
/** The most bytes of one request's body. */
const BODY_MAX = 1024 * 1024;

/** The tools' input schemas, as a client's tools/list reads them. */
export const PANE_MCP_TOOLS = {
  web_search: { description: WEB_SEARCH_DESCRIPTION, input: WEB_SEARCH_PARAMETERS as unknown as Record<string, unknown> },
  web_fetch: { description: WEB_FETCH_DESCRIPTION, input: WEB_FETCH_PARAMETERS as unknown as Record<string, unknown> },
  push_branch: {
    description: "Push this workspace's current commit (HEAD) to a branch of the agent's GitHub repository, as the server: you hold no GitHub token, so this is how work leaves the workspace. Commit first. The branch is the current branch's own name unless `branch` is given; the repository's default branch is never pushed to, and a branch that moved on GitHub is never pushed over (fetch and rebase or merge first).",
    input: {
      type: "object",
      properties: { branch: { type: "string", description: "The branch to push to, its short name (fix-build). Absent: the current branch's own name." } },
      additionalProperties: false,
    },
  },
  open_pull_request: {
    description: "EXPERIMENTAL. Open a pull request on the agent's GitHub repository from the branch push_branch last pushed in this session, into `base` (absent: the repository's default branch). Answers the pull request's number and URL; an open one for that branch is answered as it is.",
    input: {
      type: "object",
      properties: {
        title: { type: "string", description: "The pull request's title." },
        body: { type: "string", description: "Its description, in Markdown." },
        base: { type: "string", description: "The branch it merges into. Absent: the repository's default branch." },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
  },
  desk_write: {
    description: "EXPERIMENTAL. Write a file in the workspace's shared folders, through the server: desk/<file> (the workspace's notes and instructions; every agent reads desk/AGENTS.md) or your agent's own folder, agents/<agent>/<file> (its AGENTS.md, its notes). Everything under /ws is read-only to your commands, so this is how you write there. The file is written whole, replacing what was there, and every pane reads it at /ws/<path> within a few seconds. Write your own /workspace directly, never through this; another agent's folder is never written.",
    input: {
      type: "object",
      properties: {
        path: { type: "string", description: "The file's path on the workspace disk, as desk/notes.md or as you read it, /ws/desk/notes.md." },
        content: { type: "string", description: "The whole file's text (UTF-8), at most 128 KiB." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
} as const;

/** The sandbox's folder, the agent's workspace mounted there (pi-pane-extension.ts CWD). */
const BOX_CWD = "/workspace";
/** The sandbox's tools (PaneMcpOptions.sandbox), pi's definitions by pi's names; bash only when asked. */
export const SANDBOX_TOOLS = ["read", "write", "edit"] as const;
type SandboxTool = (typeof SANDBOX_TOOLS)[number] | "bash";

/** The web tools, each the server's own: offered together (PaneMcpOptions.web). */
const WEB_TOOLS = ["web_search", "web_fetch"] as const;
type WebTool = (typeof WEB_TOOLS)[number];

/** One tool of an agent's MCP server served on the pane (PaneMcpOptions.servers): its own name on that server, as listed. */
export interface PaneServerTool {
  readonly name: string;
  readonly description: string;
  readonly input: Record<string, unknown>;
  /** Safe to run again (a read): runs beside the others, never queued. */
  readonly replaySafe: boolean;
  /** Its name in the run's catalog, as the run's gate and quotas know it (PaneMcpOptions.gate). */
  readonly catalog: string;
  /** The call, its gate passed, under `callId` (the one the journal records). */
  call(args: Record<string, unknown>, signal: AbortSignal, callId: string): Promise<{ ok: boolean; text: string }>;
}

/** An agent's MCP server served on the pane, under its own name. */
export interface PaneServer {
  readonly name: string;
  readonly tools: readonly PaneServerTool[];
}

export interface PaneMcpOptions {
  /** The run's repository, its workspace and GitHub: what each push reads (agent-repo.ts PushOptions, its branch aside). */
  readonly repo?: Omit<PushOptions, "branch">;
  /** Each push runs inside it, told where to read the workspace: the session's live sandbox, whose mount holds the folder
   *  (pane-loop.ts), so its git is read through it rather than over a disk its mount holds. It keeps that sandbox from
   *  being let go until the push ends. Told undefined, or absent: `repo`'s. */
  readonly pushFrom?: <T>(push: (from: Pick<PushOptions, "workspace" | "where"> | undefined) => Promise<T>) => Promise<T>;
  /** The web, reached by the server: a search (web_search's arguments) and one page read (web_fetch's), each answering
   *  the text the model reads and whether it was done. Each is told its call's id as journaled (`callId`), which its paid
   *  requests are booked under on the run's ledger (pane-loop.ts bookedWeb). Absent: neither tool is offered. */
  readonly web?: { readonly [tool in WebTool]: (args: Record<string, unknown>, signal: AbortSignal, callId: string) => Promise<{ ok: boolean; text: string }> };
  /** Asked before each web call, each push_branch and open_pull_request, and each call of an agent's server runs, once its start is journaled, by the name the
   *  run's gate knows the tool by (web_search, web_fetch, or the server tool's `catalog`): undefined runs it; words
   *  refuse it, in those words, nothing sent (the run's tool settings read now, a deny saved since among them, and its
   *  tool quotas: pane-loop.ts). Absent: every call runs. */
  readonly gate?: (tool: string, input: Record<string, unknown>, callId: string) => Promise<string | undefined>;
  /** The agent's own MCP servers, each served at /mcp/<name> (never one named PANE_MCP_NAME: that one is skipped). */
  readonly servers?: readonly PaneServer[];
  /** The sandbox's files (and shell, `bash`), through the pane's tool bridge: its environment (pane-bridge.ts env), and
   *  the CLI's own working directory on the runner when it is not /workspace. Absent: none of these tools is offered. */
  readonly sandbox?: { readonly env: Readonly<Record<string, string>>; readonly bash?: boolean; readonly cwd?: string };
  /** desk_write (workspace/desk-write.ts deskWriter): the pane's agent's writer on its workspace disk. Absent (a pane on
   *  its agent's own disk): the tool is not offered. */
  readonly desk?: (path: string, content: string, signal: AbortSignal) => Promise<{ ok: boolean; text: string; refused?: true }>;
  /** GitHub's REST API (a test's own); absent, api.github.com. */
  readonly api?: string;
  /** One journal entry on the run, written before the call goes on. */
  readonly journal: (kind: string, data: unknown) => Promise<unknown>;
  /** The session's work (activity-clock.ts): held from each journaled call's start to its end, so a pane reads working
   *  while one runs (a web call, a call of the agent's server), and its sandbox is kept. */
  readonly work?: { start(): void; end(at: number): void };
  /** The run's one redactor: each input and output journaled passes through it. */
  readonly redact: (text: string) => string;
  /** The bearer token handed to the run's redactor before it is handed to Codex. */
  readonly hold?: (secrets: readonly string[]) => void;
  readonly log?: (line: string) => void;
  /** For tests: the clock the journal dates its entries by. */
  readonly now?: () => number;
}

/** The server, started: its URL (for Codex's config), its bearer token (for Codex's environment), the tools it offers
 *  (a pi session's policy admits them by name), and its close. */
export type PaneMcp = { readonly url: string; readonly token: string; readonly tools: readonly (keyof typeof PANE_MCP_TOOLS | SandboxTool)[]; readonly servers: readonly PaneMcpServer[]; close(): Promise<void> };
/** An agent's MCP server as the pane serves it: its name, its URL (the same token), and its tools' names on it. */
export type PaneMcpServer = { readonly name: string; readonly url: string; readonly tools: readonly string[] };

/** `part` decoded, or as given where it is no URI component (a stray `%`): then it names no server. */
const decodedOr = (part: string): string => {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
};

type PiDefinition = {
  readonly name: string;
  readonly description: string;
  readonly parameters: unknown;
  execute(id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: undefined, ctx: unknown): Promise<{ content: readonly ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] }>;
};

/** pi's definition of `tool`, its operations in the sandbox through the bridge (`env`), bound to one call's `signal`. */
async function sandboxDefinition(tool: SandboxTool, env: NodeJS.ProcessEnv, signal: AbortSignal | undefined): Promise<PiDefinition> {
  // Loaded at the first use: a server that runs no such pane loads neither.
  const pi = await import("@earendil-works/pi-coding-agent");
  const { sandboxBash, sandboxOperations } = await import("./pi-pane-extension.js");
  const made = {
    read: () => pi.createReadToolDefinition(BOX_CWD, { operations: sandboxOperations(signal, "r", env) }),
    write: () => pi.createWriteToolDefinition(BOX_CWD, { operations: sandboxOperations(signal, "rw", env) }),
    edit: () => pi.createEditToolDefinition(BOX_CWD, { operations: sandboxOperations(signal, "rw", env) }),
    bash: () => pi.createBashToolDefinition(BOX_CWD, { operations: sandboxBash(BOX_CWD, env), exposeSessionEnvironment: false }),
  }[tool]();
  return made as unknown as PiDefinition;
}

/** `input` with a path under `cwd` (the CLI's own folder on the runner) made the same path under /workspace. */
function inBox(input: Record<string, unknown>, cwd: string | undefined): Record<string, unknown> {
  if (!cwd || cwd === BOX_CWD || typeof input.path !== "string") return input;
  const path = input.path;
  if (path === cwd) return { ...input, path: BOX_CWD };
  if (path.startsWith(`${cwd}/`)) return { ...input, path: `${BOX_CWD}${path.slice(cwd.length)}` };
  return input;
}

/** `value` with every string in it redacted. */
function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((one) => redactDeep(one, redact));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, redactDeep(one, redact)]));
  return value;
}

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();

export async function startPaneMcp(opts: PaneMcpOptions): Promise<PaneMcp> {
  const token = randomBytes(32).toString("base64url");
  opts.hold?.([token]);
  const expected = digest(`Bearer ${token}`);
  const now = opts.now ?? Date.now;
  let calls = 0;
  // The branch this claim's last push made, and the default branch the push read: what a pull request opens from.
  let pushed: { branch: string; base: string } | undefined;
  // One call at a time: a push and a pull request run in the order Codex sent them.
  let queue: Promise<unknown> = Promise.resolve();

  type Answer = { ok: boolean; text: string; refused?: true };
  const call = (tool: keyof typeof PANE_MCP_TOOLS, input: Record<string, unknown>, signal: AbortSignal, run: (callId: string) => Promise<Answer>) => {
    // A read is safe to run again and waits for nothing; a push or a pull request waits for the one before it.
    const read = WEB_TOOLS.includes(tool as WebTool);
    return journaled(PANE_MCP_NAME, tool, input, signal, read, true, run);
  };
  /** One call of `server`'s `tool`, journaled; one that is not `read` waits for the queue's last when `queued`. */
  const journaled = (server: string, tool: string, input: Record<string, unknown>, signal: AbortSignal, read: boolean, queued: boolean, run: (callId: string) => Promise<Answer>) => {
    const next = (read || !queued ? Promise.resolve() : queue).then(async () => {
      const callId = `${server}-${tool}-${now()}-${++calls}`;
      await opts.journal(KINDS.callStart, { callId, tool: `${server}.${tool}`, input: redactDeep(input, opts.redact), replaySafe: read, at: now() });
      let answer: Answer;
      opts.work?.start();
      try {
        answer = await run(callId);
      } catch (error) {
        answer = { ok: false, text: signal.aborted ? "The call was stopped." : `The call failed: ${(error as Error)?.message ?? error}` };
      } finally {
        opts.work?.end(now());
      }
      const text = opts.redact(answer.text);
      await opts.journal(KINDS.callEnd, { callId, status: answer.ok ? "done" : answer.refused ? "refused" : "failed", output: text, at: now() });
      opts.log?.(`${server}.${tool}: ${answer.ok ? "done" : "not done"}: ${text.slice(0, 300)}`);
      return { content: [{ type: "text" as const, text }], ...(answer.ok ? {} : { isError: true as const }) };
    });
    if (!read && queued) queue = next.catch(() => undefined);
    return next;
  };

  // The MCP SDK, loaded by a pane's start alone: a run's own process, which loads this module with the pane loop, never
  // loads it (run-child-start.test.mjs).
  const { createMcpHandler, fromJsonSchema, McpServer } = await import("@modelcontextprotocol/server");

  // The agent's servers, by name: each its own handler, its tools as the pin lists them.
  const servers = new Map<string, ReturnType<typeof createMcpHandler>>();
  for (const one of opts.servers ?? []) {
    if (one.name === PANE_MCP_NAME || servers.has(one.name) || !one.tools.length) {
      opts.log?.(`the agent's MCP server ${one.name} is not served on the pane: ${one.name === PANE_MCP_NAME ? "its name is the pane's own server's" : servers.has(one.name) ? "a server of that name is served already" : "it has no tool"}`);
      continue;
    }
    servers.set(one.name, createMcpHandler(() => {
      const server = new McpServer({ name: one.name, version: "1.0.0" });
      for (const tool of one.tools) {
        server.registerTool(tool.name, { description: tool.description, inputSchema: fromJsonSchema(tool.input as never) }, (args: unknown, ctx) => {
          const given = (args ?? {}) as Record<string, unknown>;
          return journaled(one.name, tool.name, given, ctx.mcpReq.signal, tool.replaySafe, false, async (callId) => {
            const refused = await opts.gate?.(tool.catalog, given, callId);
            if (refused !== undefined) return { ok: false, refused: true, text: refused };
            return tool.call(given, ctx.mcpReq.signal, callId);
          }) as never;
        });
      }
      return server;
    }));
  }

  // The sandbox tools' names, words and schemas, read once (pi's definitions, with no operation bound).
  const sandboxNames: SandboxTool[] = opts.sandbox ? [...SANDBOX_TOOLS, ...(opts.sandbox.bash ? (["bash"] as const) : [])] : [];
  const sandboxShown = new Map<SandboxTool, PiDefinition>();
  for (const tool of sandboxNames) sandboxShown.set(tool, await sandboxDefinition(tool, process.env, undefined));

  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: PANE_MCP_NAME, version: "1.0.0" });
    const web = opts.web;
    for (const tool of web ? WEB_TOOLS : []) {
      server.registerTool(tool, { description: PANE_MCP_TOOLS[tool].description, inputSchema: fromJsonSchema(PANE_MCP_TOOLS[tool].input as never) }, (args: unknown, ctx) => {
        const given = (args ?? {}) as Record<string, unknown>;
        return call(tool, given, ctx.mcpReq.signal, async (callId) => {
          const refused = await opts.gate?.(tool, given, callId);
          if (refused !== undefined) return { ok: false, refused: true, text: refused };
          return web![tool](given, ctx.mcpReq.signal, callId);
        }) as never;
      });
    }
    const sandbox = opts.sandbox;
    for (const [tool, shown] of sandbox ? sandboxShown : []) {
      server.registerTool(tool, { description: shown.description, inputSchema: fromJsonSchema(shown.parameters as never) }, async (args: unknown, ctx) => {
        const given = inBox((args ?? {}) as Record<string, unknown>, sandbox!.cwd);
        const env = { ...process.env, ...sandbox!.env };
        try {
          const definition = await sandboxDefinition(tool, env, ctx.mcpReq.signal);
          const result = await definition.execute(`${PANE_MCP_NAME}-${tool}-${++calls}`, given, ctx.mcpReq.signal, undefined, { cwd: BOX_CWD });
          return { content: result.content.map((part) => (part.type === "image" ? { type: "image" as const, data: part.data, mimeType: part.mimeType } : { type: "text" as const, text: part.text })) } as never;
        } catch (error) {
          return { content: [{ type: "text" as const, text: ctx.mcpReq.signal.aborted ? "The call was stopped." : (error as Error)?.message ?? String(error) }], isError: true } as never;
        }
      });
    }
    const desk = opts.desk;
    if (desk) {
      server.registerTool("desk_write", { description: PANE_MCP_TOOLS.desk_write.description, inputSchema: fromJsonSchema(PANE_MCP_TOOLS.desk_write.input as never) }, (args: unknown, ctx) => {
        const given = (args ?? {}) as { path?: unknown; content?: unknown };
        return call("desk_write", given as Record<string, unknown>, ctx.mcpReq.signal, async () => {
          if (typeof given.path !== "string" || given.path.trim() === "" || typeof given.content !== "string") return { ok: false, refused: true, text: "Nothing was written: path and content are strings (path not empty)." };
          return desk(given.path, given.content, ctx.mcpReq.signal);
        }) as never;
      });
    }
    const repo = opts.repo;
    if (!repo) return server;
    server.registerTool("push_branch", { description: PANE_MCP_TOOLS.push_branch.description, inputSchema: fromJsonSchema(PANE_MCP_TOOLS.push_branch.input as never) }, (args: unknown, ctx) => {
      const given = (args ?? {}) as { branch?: unknown };
      return call("push_branch", given as Record<string, unknown>, ctx.mcpReq.signal, async (callId) => {
        // The run's gate first, as a web call's: a deny on push_branch (or its quota spent) pushes nothing.
        const refused = await opts.gate?.("push_branch", given as Record<string, unknown>, callId);
        if (refused !== undefined) return { ok: false, refused: true, text: refused };
        if (given.branch !== undefined && typeof given.branch !== "string") return { ok: false, refused: true, text: "Nothing was pushed: branch is a branch's name, a string." };
        const branch = given.branch;
        const push = (from?: Pick<PushOptions, "workspace" | "where">) => pushBranch({ ...repo, ...from, signal: ctx.mcpReq.signal, ...(branch !== undefined ? { branch } : {}) });
        const answer = await (opts.pushFrom ? opts.pushFrom(push) : push());
        if (answer.ok) pushed = { branch: answer.branch, base: answer.base };
        return answer;
      }) as never;
    });
    server.registerTool("open_pull_request", { description: PANE_MCP_TOOLS.open_pull_request.description, inputSchema: fromJsonSchema(PANE_MCP_TOOLS.open_pull_request.input as never) }, (args: unknown, ctx) => {
      const given = (args ?? {}) as { title?: unknown; body?: unknown; base?: unknown };
      return call("open_pull_request", given as Record<string, unknown>, ctx.mcpReq.signal, async (callId) => {
        const refused = await opts.gate?.("open_pull_request", given as Record<string, unknown>, callId);
        if (refused !== undefined) return { ok: false, refused: true, text: refused };
        if (typeof given.title !== "string" || given.title.trim() === "" || typeof given.body !== "string" || (given.base !== undefined && (typeof given.base !== "string" || given.base === ""))) return { ok: false, refused: true, text: "No pull request was opened: title and body are strings (title not empty), and base, when given, a branch's name." };
        if (!pushed) return { ok: false, refused: true, text: "No pull request was opened: push_branch has pushed no branch in this session. Commit on a branch of its own, call push_branch, then open the pull request." };
        // EXPERIMENTAL: GitHub's REST API, logged plainly as such.
        opts.log?.(`${PANE_MCP_NAME}.open_pull_request (EXPERIMENTAL): ${repo.repo} ${pushed.branch} into ${given.base ?? pushed.base}`);
        return openPullRequest({ repo: repo.repo, ...(repo.mint ? { mint: repo.mint } : {}), ...(repo.revoke ? { revoke: repo.revoke } : {}), ...(repo.hold ? { hold: repo.hold } : {}), ...(opts.api ? { api: opts.api } : {}), signal: ctx.mcpReq.signal }, { branch: pushed.branch, base: (given.base as string | undefined) ?? pushed.base, title: given.title, body: given.body });
      }) as never;
    });
    return server;
  });

  const http: Server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "").split("?")[0] ?? "";
      const named = path.startsWith("/mcp/") ? servers.get(decodedOr(path.slice("/mcp/".length))) : undefined;
      if (path !== "/mcp" && !named) return void res.writeHead(404).end();
      // The bearer token, compared in constant time (each side hashed to one length first).
      const given = req.headers.authorization;
      if (typeof given !== "string" || !timingSafeEqual(digest(given), expected)) {
        req.resume();
        return void res.writeHead(401, { "www-authenticate": 'Bearer realm="agentrun"', "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      }
      const body = await bodyOf(req);
      if (body === undefined) return void res.writeHead(413).end();
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(key, value);
      const port = (http.address() as AddressInfo).port;
      const response = await (named ?? handler).fetch(new Request(`http://${LOOPBACK}:${port}${path}`, { method: req.method ?? "GET", headers, ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: new Uint8Array(body) }) }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const chunk of response.body) res.write(chunk);
      res.end();
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => (http.once("error", reject), http.listen(0, LOOPBACK, () => resolve())));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://${LOOPBACK}:${port}/mcp`,
    token,
    servers: [...servers.keys()].map((name) => ({ name, url: `http://${LOOPBACK}:${port}/mcp/${encodeURIComponent(name)}`, tools: opts.servers!.find((one) => one.name === name)!.tools.map((tool) => tool.name) })),
    tools: [...(opts.web ? WEB_TOOLS : []), ...sandboxNames, ...(opts.desk ? (["desk_write"] as const) : []), ...(opts.repo ? (["push_branch", "open_pull_request"] as const) : [])],
    close: () => new Promise<void>((resolve) => (http.close(() => resolve()), http.closeAllConnections())),
  };
}

async function bodyOf(req: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > BODY_MAX) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}
