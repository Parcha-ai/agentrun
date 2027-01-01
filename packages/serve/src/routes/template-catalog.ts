import type { IncomingMessage, ServerResponse } from "node:http";
import { becameAgentic, editToolsUnnamed } from "../agent-edits.js";
import { type AgentEntry, editOn, makeRevision } from "../agents-store.js";
import { composioNoPublicUrl } from "../composio-triggers.js";
import { refuseDefaultSandbox } from "../default-sandbox.js";
import { templateInstallLink, templateLink, templatesLink } from "../console-links.js";
import { ApiError, type InputIssue } from "../errors.js";
import { attachment, typeOf } from "../file-types.js";
import { abortOnClose } from "../http-reply.js";
import { hereOf, type Marketplace } from "../marketplace.js";
import { MONID_KEY_ENV, pinMonid } from "../monid.js";
import { NOT_SET_UP } from "../runnable.js";
import { type AgenticBody, type NewRevision, type RevisionRow, type TriggerRow, UPLOAD_PREFIX } from "../store/index.js";
import type { MutationKey } from "../store/mutation-receipt.js";
import type { templateApply } from "../template-apply.js";
import type { importTemplate } from "../template-import.js";
import { unpinnedWarnings } from "../template-prepare.js";
import { type compiled, feedTriggerEmpty, type McpNeed, notSetUpYet, type Package, packageDetail, packageView, pickComputer, type ShellHere, type TemplateRegistry } from "../templates.js";
import { templateApplied } from "../trigger-secrets-shown.js";
import { checkDefinitionBody, isObject, type Json } from "../validate.js";
import { workspaceNow } from "../workspace-scope.js";

/** The part of prepareApply's result read by a dry run. */
interface PreparedPlan {
  pkg: Package;
  onto: AgentEntry | undefined;
  made: ReturnType<typeof compiled>;
  pick: ReturnType<typeof pickComputer>;
  digest: string;
  toolsUnnamed: boolean;
  missing: string[];
  unsaved: McpNeed[];
  mcpTools: { tool: string; toolkit: string; required: boolean; granted: boolean }[];
  emptyFeeds: ReadonlySet<number>;
  hostless: ReadonlyMap<number, { reason: string; message: string }>;
  hadByName: ReadonlyMap<string, TriggerRow>;
  remade: ReadonlySet<number>;
  removing: TriggerRow[];
  warned: InputIssue[];
}

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

interface TemplateCatalogDeps {
  bodyOf(req: IncomingMessage): Promise<Json>;
  byServerToken(req: IncomingMessage): boolean;
  keyedMake(req: IncomingMessage, path: string, body: Json, make: (receipt?: MutationKey) => Promise<Answer>, again: (id: string) => Promise<Answer | undefined>): Promise<Answer>;
  agentNamed(id: string): Promise<AgentEntry | null>;
  applyTemplate: ReturnType<typeof templateApply>["applyTemplate"];
  resumeApply: ReturnType<typeof templateApply>["resumeApply"];
  mayHoldSecrets(req: IncomingMessage): boolean;
  uploadBody(req: IncomingMessage): Promise<Json>;
  importPackage(body: Json, signal: AbortSignal): ReturnType<typeof importTemplate>;
  deletePackage(id: string, sha?: string): Promise<void>;
  readonly registry: Pick<TemplateRegistry, "get" | "list">;
  readonly marketplace: Pick<Marketplace, "list">;
  readonly harnesses: readonly string[];
  shellHere(wants?: { sandbox?: boolean }): Promise<ShellHere>;
  tiersHere(packages: readonly Package[]): Promise<(pkg: Package) => unknown>;
  prepareApply(template: Package, body: Json, options: { plan: true }): Promise<PreparedPlan>;
  hasMonidKey(): boolean;
  hasPublicUrl(): boolean;
  updateDefinition(entry: AgentEntry, definition: Json): Promise<Json>;
  agentWorkspace(id: string): Promise<string | null | undefined>;
  saveWarnings(revision: NewRevision, previous: RevisionRow | null, options: { toolsUnnamed: boolean; workspace: string | null; asker: "package" }): Promise<{ warnings: InputIssue[] }>;
  triggerUnavailable(kind: string, agentId?: string): Promise<ApiError | undefined>;
  twinsOf(onto: AgentEntry | undefined, pkgId: string, digest: string): Promise<string[]>;
  linkOrigin(req: IncomingMessage): string;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

export function templateCatalogRoutes({
  bodyOf, byServerToken, keyedMake, agentNamed, applyTemplate, resumeApply, mayHoldSecrets,
  uploadBody, importPackage, deletePackage,
  registry, marketplace, harnesses, shellHere, tiersHere, prepareApply, hasMonidKey, hasPublicUrl,
  updateDefinition, agentWorkspace, saveWarnings, triggerUnavailable,
  twinsOf, linkOrigin, send,
}: TemplateCatalogDeps) {
  /** Each package's computer list read against this server now, as a listing shows it (`computer_here`): what an apply
   *  here would pick (pickComputer), the shell asked for once for them all. */
  const computerHere = async (packages: readonly Package[]) => {
    const here = packages.some((one) => one.computer && !one.needs) ? await shellHere() : undefined;
    const sandbox = packages.some((one) => one.computer && one.needs) ? await shellHere({ sandbox: true }) : undefined;
    return (pkg: Package) => {
      const shell = pkg.needs ? sandbox : here;
      const pick = shell && pickComputer(pkg, shell);
      if (!pick) return null;
      if ("refused" in pick) return { entry: null, computer: null, shell: null, dropped: [], note: pick.refused };
      return { entry: pick.entry, computer: pick.computer, shell: pick.shell, dropped: pick.dropped, note: pick.note };
    };
  };

  function needTemplate(id: string) {
    const pkg = registry.get(id);
    if (!pkg) throw new ApiError("not_found", `no template ${id}: GET /v2/templates lists them`);
    return pkg;
  }

  /** POST /templates/{id}/apply {dry_run: true}: the apply's plan, from the same reads and checks as the apply
   *  (prepareApply), with nothing written: whether it makes an agent or revises the one agent_id names (and its current
   *  revision), the agents a fresh one would make a twin of, the keys and MCP servers this server lacks (where the apply
   *  would refuse with 409, the plan lists them), what becomes of each trigger (made, changed in place, removed, or
   *  skipped for a connection this server lacks), and the computer it picks. Any other refusal is the apply's own. */
  async function planTemplate(template: Package, body: Json) {
    const p = await prepareApply(template, body, { plan: true });
    // A monid grant is pinned to monid's listing when the agent is saved (saveable: monidPinOf), read with the monid key:
    // with none here the apply is refused, so the plan lists the key. A grant the agent's current pin carries reads
    // nothing (pinMonid with no key answers before any request).
    const definition = isObject(p.made.agent) && isObject(p.made.agent.definition) ? p.made.agent.definition : {};
    const tools = Array.isArray(definition.tools) ? definition.tools.filter((tool): tool is string => typeof tool === "string") : [];
    const was = p.onto?.revision?.kind === "agentic" ? p.onto.revision : undefined;
    const unread = !hasMonidKey() && (await pinMonid(tools, { key: undefined, ...(was ? { previous: { grants: (was.body as AgenticBody).tools ?? [], pin: was.monidPin ?? null } } : {}) }));
    const missing = unread && "refused" in unread && !p.missing.includes(MONID_KEY_ENV) ? [...p.missing, MONID_KEY_ENV] : p.missing;
    // An apply its save refuses (createAgentOf's, or an update's reviseAgentOf: saveRefusals, for want of a place, a
    // catalog grant its harness can't offer, a Monid grant that can't be pinned, a tool a cap rules out) is refused here,
    // in the same words: no plan of a create or a revise the apply would refuse. An update's revision is built as its
    // commit builds it (updateDefinition, then editOn over the agent's current revision, whose place and computer it
    // carries), and checked with its tools as named and the current revision's pins, as its save checks it. Only once the
    // plan lists nothing the apply refuses first: the keys and required MCP servers this server lacks (409, before
    // anything is built) and monid's key (its save's pin, before the place), which the plan lists, as the apply names
    // them first.
    // What the apply's save would warn of (saveWarnings: a model with no price under the package's cap, a tool this host
    // lacks a key for, ...), once the plan lists nothing the apply refuses first.
    let saveWarned: InputIssue[] = [];
    if (!missing.length && !p.unsaved.some((need) => need.required)) {
      let revision: NewRevision;
      let toolsUnnamed = p.toolsUnnamed;
      if (p.onto) {
        const body = { ...p.made.agent, definition: await updateDefinition(p.onto, p.made.agent.definition as Json) };
        const edit = checkDefinitionBody(body, { creating: false, harnesses });
        revision = editOn(p.onto, edit.definition, edit.skills, edit.note, true);
        toolsUnnamed = editToolsUnnamed(body, revision, p.toolsUnnamed && becameAgentic(p.onto, p.made.agent.definition as Json));
      } else {
        const { definition: made, skills } = checkDefinitionBody(p.made.agent, { harnesses });
        revision = makeRevision(made, skills ?? {}, undefined);
      }
      // A workflow package's workflow, its parameters filled, is checked there as its save checks it (saveRefusals'
      // workflowIssues): a parameter can make a workflow its save refuses (two nodes of one label), and the plan says so first.
      const workspace = p.onto ? (await agentWorkspace(p.onto.agent.id)) ?? null : workspaceNow() ?? null;
      ({ warnings: saveWarned } = await saveWarnings(revision, p.onto?.revision ?? null, { toolsUnnamed, workspace, asker: "package" }));
    }
    // A skip's `code` is the apply's warning's for it: not_set_up_here for one this server makes once it is set up (a
    // connection, a feed's URLs, a launch hook), not_an_option for one it never makes.
    const planned: { name: string; kind: string; action: "create" | "update" | "remove" | "skip"; code?: string; reason?: string }[] = [];
    for (const [i, trigger] of p.made.triggers.entries()) {
      const name = String(trigger.name).trim();
      const kind = isObject(trigger.source) ? String(trigger.source.kind) : "";
      // On an API-only server, skipped in the apply's own words (prepareApply).
      const hostSkip = p.hostless.get(i);
      if (hostSkip) {
        planned.push({ name, kind, action: "skip", code: hostSkip.reason, reason: hostSkip.message });
        continue;
      }
      if (p.emptyFeeds.has(i)) {
        planned.push({ name, kind, action: "skip", code: NOT_SET_UP, reason: feedTriggerEmpty(p.pkg.name, trigger, isObject(p.pkg.triggers[i]?.source) ? p.pkg.triggers[i]!.source.urls : undefined) });
        continue;
      }
      const was = p.hadByName.get(name);
      if (was && isObject(was.source) && was.source.kind === kind && !p.remade.has(i)) {
        planned.push({ name, kind, action: "update" });
        continue;
      }
      // Made (again), on unless the owner had turned the old one off: a connection this server lacks skips it, as the
      // apply's create does (notSetUpYet), or refuses the apply. A Composio trigger is skipped for want of a public URL
      // (any trigger, on or off), read here; its account and subscription are Composio's to answer, which a plan never asks.
      const refusal = kind === "composio" && !hasPublicUrl() ? composioNoPublicUrl() : trigger.enabled !== false && !(was && !was.enabled) ? await triggerUnavailable(kind, p.onto?.agent.id) : undefined;
      if (refusal && notSetUpYet(kind, refusal.code)) planned.push({ name, kind, action: "skip", code: NOT_SET_UP, reason: refusal.message });
      else if (refusal) throw refusal;
      else planned.push({ name, kind, action: "create", ...(was ? { reason: `The agent's ${name} trigger is removed and made again: its kind or its Composio server, event or config changed.` } : {}) });
    }
    for (const row of p.removing) planned.push({ name: row.name, kind: isObject(row.source) ? String(row.source.kind) : "", action: "remove" });
    const computer = p.pick && !("refused" in p.pick) ? p.pick.computer as { kind: string; provider?: string } : undefined;
    return {
      plan: {
        action: p.onto ? "revise" : "create",
        agent_id: p.onto?.agent.id ?? null,
        current_revision_id: p.onto?.revision?.id ?? null,
        twins: await twinsOf(p.onto, p.pkg.id, p.digest),
        missing_secrets: missing,
        unmatched_mcp: p.unsaved.map((need) => ({ source: need.source, toolkit: need.toolkit, required: need.required })),
        mcp_tools: p.mcpTools,
        triggers: planned,
        computer: computer ? { kind: computer.kind, provider: computer.provider ?? null } : null,
        // The apply's own warnings about the agent, in its order and words, all but those only its writes or GitHub's App
        // answer: each trigger's is in `triggers`, a twin's in `twins`, and a GitHub tool's permissions are read by the
        // apply alone.
        warnings: [...p.warned, ...unpinnedWarnings(p.made.unpinned), ...saveWarned],
      },
    };
  }

  async function listTemplates(res: ServerResponse) {
    // Each package's computer list read against this server now: what an apply here would pick (pickComputer).
    // Its subagents' tiers likewise: what an apply here would keep of the package's (packageTiers). The bundled ones
    // and those imported in the request's workspace (none's, unscoped): TemplateRegistry.
    const listed = registry.list();
    const [pickView, tiersView] = await Promise.all([computerHere(listed), tiersHere(listed)]);
    return send(res, 200, { templates: listed.map((pkg) => ({ ...packageView(pkg), computer_here: pickView(pkg), model_tiers_here: tiersView(pkg) })) });
  }

  async function listMarketplaceTemplates(res: ServerResponse) {
    // The marketplace's list as read (or kept), each entry with the package here that it is, when one is (and the
    // request's workspace sees it: TemplateRegistry.list is scoped to it).
    const read = await marketplace.list();
    const here = registry.list();
    return send(res, 200, { ...read, templates: read.templates.map((entry) => { const id = hereOf(entry, here); return id ? { ...entry, here: id } : entry; }) });
  }

  async function importRoute(req: IncomingMessage, res: ServerResponse) {
    // Read from GitHub, or uploaded whole ({files}), and checked; a dry run answers it (200), else it is stored and
    // served (201). The answer shows the package whole, its instructions and every skill file, for a person to read
    // before they apply it. An upload's body carries the package's bytes (base64 among them), up to the import's own
    // limit (TEMPLATE_UPLOAD_BODY).
    const body = await uploadBody(req);
    const done = abortOnClose(res);
    const imported = await importPackage(body, done.signal);
    const uploaded = imported.pkg.id.startsWith(UPLOAD_PREFIX);
    return send(res, imported.status, { ...packageDetail(imported.pkg, await computerHere([imported.pkg]), await tiersHere([imported.pkg])), publisher_trusted: imported.trusted, stored: imported.status === 201, replaced: imported.replaced, console_url: imported.status === 201 ? templateLink(linkOrigin(req), imported.pkg.id) : uploaded ? templatesLink(linkOrigin(req)) : templateInstallLink(linkOrigin(req), imported.pkg.origin?.source ?? imported.pkg.id) });
  }

  async function deleteRoute(res: ServerResponse, id: string, url: URL) {
    // A request deletes its own workspace's package alone (deleteTemplate): another's reads as a missing one. With
    // ?sha=, only the package of that sha256: another stored under the id since is 412 and stays.
    await deletePackage(id, url.searchParams.get("sha") ?? undefined);
    return void res.writeHead(204, { "cache-control": "no-store" }).end();
  }

  async function getTemplate(req: IncomingMessage, res: ServerResponse, id: string) {
    // One package whole, a bundled one's too: as the list shows it, with the files an import's answer shows, for a
    // person (or a coding agent) to read before they apply it.
    const pkg = needTemplate(id);
    return send(res, 200, { ...packageDetail(pkg, await computerHere([pkg]), await tiersHere([pkg])), console_url: templateLink(linkOrigin(req), pkg.id) });
  }

  function getTemplateSample(res: ServerResponse, id: string, second: string | undefined) {
    // A file one of the package's samples names, as the package holds it, under the read's own scope (a package
    // another workspace imported reads as missing). A download, never a page: its type by its name, and nosniff.
    const pkg = registry.get(id);
    // A name that is not percent-encoding (`%`, `%ZZ`) names no file: the route's 404, never a server fault.
    const path = `samples/${(() => { try { return decodeURIComponent(second!); } catch { return second!; } })()}`;
    if (!pkg?.readSample || !pkg.samples?.some((sample) => sample.files.some((file) => file.path === path))) throw new ApiError("not_found", `no sample file ${path} in template ${id}: GET /v2/templates/{template} lists its samples`);
    const bytes = pkg.readSample(path);
    const name = path.slice("samples/".length);
    res.writeHead(200, { "content-type": typeOf(path) ?? "application/octet-stream", "content-length": String(bytes.length), "cache-control": "no-store", "x-content-type-options": "nosniff", "content-disposition": attachment(name) });
    return void res.end(bytes);
  }

  async function applyRoute(req: IncomingMessage, res: ServerResponse, id: string) {
    const pkg = needTemplate(id);
    const body = await bodyOf(req);
    refuseDefaultSandbox(body, byServerToken(req));
    // A dry run writes nothing, so it keeps no Idempotency-Key record either: a retry reads the plan again.
    if (body.dry_run === true) return send(res, 200, await planTemplate(pkg, body));
    // The Idempotency-Key's record keeps the agent and triggers, so a retry under the key gets the same apply; it never
    // keeps a webhook trigger's secret (below).
    let minted = new Map<string, string>();
    const answered = (made: Awaited<ReturnType<typeof applyTemplate>>): Answer => {
      minted = made.minted;
      // 200 for an update of the agent agent_id named, 201 for an agent made.
      return { status: made.updated ? 200 : 201, body: made.applied, headers: { location: `/v2/agents/${made.applied.agent_id}` } };
    };
    const answer = await keyedMake(req, `/templates/${encodeURIComponent(pkg.id)}/apply`, body,
      async (receipt) => answered(await applyTemplate(pkg, body, receipt)),
      // The agent of an apply that was refused part way is archived: the key makes another.
      async (made) => {
        const entry = await agentNamed(made);
        return entry && !entry.agent.archivedAt ? answered(await resumeApply(pkg, body, entry)) : undefined;
      });
    // Each webhook trigger's secret, to the owner's session in this first answer alone (trigger-secrets-shown.ts
    // templateApplied): the record above never held it, so a replay under the key shows none.
    // One that finished another's apply shows those it made itself, no answer having shown them.
    const replayed = answer.headers?.["idempotent-replayed"] === "true" && !minted.size;
    const shown = replayed ? "replay" : mayHoldSecrets(req) ? "first" : "token";
    return send(res, answer.status, answer.status === 201 || answer.status === 200 ? templateApplied(answer.body as Json, minted, shown) : answer.body, answer.headers);
  }

  return { applyRoute, listTemplates, listMarketplaceTemplates, getTemplate, getTemplateSample, importRoute, deleteRoute };
}
