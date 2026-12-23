import { becameAgentic } from "./agent-edits.js";
import type { AgentEntry } from "./agents-store.js";
import { ApiError, type InputIssue } from "./errors.js";
import { logLine } from "./print.js";
import { NOT_SET_UP } from "./runnable.js";
import type { MutationKey } from "./store/mutation-receipt.js";
import type { TemplatePackage, TriggerRow } from "./store/store.js";
import { appPermissionWarnings, type Held } from "./template-github-permissions.js";
import { unpinnedWarnings } from "./template-prepare.js";
import {
  type compiled, type McpServed, NOT_GRANTED, type Package, type serversFor,
  COMPOSIO_TRIGGER_FIX, composioTriggerSkipped, githubTriggerUnconnected, githubTriggerWords, feedTriggerEmpty, notSetUpYet,
} from "./templates.js";
import { mcpToolName } from "./tool-names.js";
import type { Source } from "./trigger-adapter.js";
import { templateTriggerGivenSecret, templateTriggerSecret, templateWebhookSecrets } from "./trigger-secrets-shown.js";
import type { GivenSecret } from "./trigger-signatures.js";
import { CATCHUP_WINDOW_S, type Triggers } from "./triggers.js";
import { isObject, type Json, stable } from "./validate.js";

/** The checked package and the reads its writes are conditional on. */
interface PreparedApply {
  pkg: Package;
  onto: AgentEntry | undefined;
  workspace: string | null | undefined;
  saved: McpServed[];
  mapped: ReturnType<typeof serversFor>;
  grants: string[];
  toolsUnnamed: boolean;
  made: ReturnType<typeof compiled>;
  emptyFeeds: ReadonlySet<number>;
  hostless: ReadonlyMap<number, { reason: string; message: string }>;
  unmade(index: number): boolean;
  hadByName: ReadonlyMap<string, TriggerRow>;
  remade: ReadonlySet<number>;
  resent: ReadonlyMap<number, Source>;
  removing: TriggerRow[];
  digest: string;
  origin: TemplatePackage;
  grantFixFor(agent: string): string;
  warned: InputIssue[];
}

type Saved = { entry: AgentEntry; warnings: InputIssue[] };

interface TemplateApplyDeps {
  prepareApply(template: Package, body: Json, options: { plan: false }): Promise<PreparedApply>;
  twinsOf(onto: AgentEntry | undefined, pkgId: string, digest: string): Promise<string[]>;
  updateDefinition(entry: AgentEntry, definition: Json): Promise<Json>;
  createAgentOf(body: Json, origin: TemplatePackage, options: { toolsUnnamed: boolean; receipt?: MutationKey }): Promise<Saved>;
  reviseAgentOf(entry: AgentEntry, body: Json, options: { template: TemplatePackage; fromPackage: true; ifCurrent: string | null; toolsUnnamed: boolean }): Promise<Saved>;
  readonly triggers: Pick<Triggers, "sourceAsKept" | "update" | "remove" | "create" | "agentArchived">;
  told(error: ApiError): ApiError;
  log?: (line: string) => void;
  onGitHubApp(server: string, workspace: string | null | undefined): boolean;
  installationPermissions(): Promise<Held>;
  givenSecret(source: unknown): GivenSecret | undefined;
  withSecretOf(view: { id: string; source: { kind: string } }): unknown;
}

/** One update queue per agent on this server, shared by suggestions and HTTP applies. */
export function templateApply({
  prepareApply, twinsOf, updateDefinition, createAgentOf, reviseAgentOf, triggers,
  told, log, onGitHubApp, installationPermissions, givenSecret, withSecretOf,
}: TemplateApplyDeps) {
  /** A template package applied: its parameters and the owner's grants checked (422), then the secrets and required MCP
   *  servers it names (409, nothing made; an MCP server it can do without is skipped, with a warning), then its
   *  agent made as POST /agents makes one, granted the MCP tools the owner ticked (grants) alone, with no permission written
   *  (each call follows this server's tool settings: a write asks unless the owner allowed it there or approvals never; a deny the owner set on this server stays,
   *  with a warning): a tool left unticked is not the agent's, under any approvals, its body held to POST /agents' limit (413), on the first harness of its list this server runs and the model packageModel
   *  picks, then each trigger on it as POST /triggers makes one. A trigger refused undoes the apply: the triggers made
   *  before it are deleted and the agent is archived (an agent store keeps every agent), and the refusal is the answer, a 422's fields under `triggers.<i>`; a
   *  github trigger GitHub is not connected for is skipped instead, with a warning there, and one made is said there. A webhook
   *  trigger's secret is not in the answer (the Idempotency-Key record would keep it): POST /triggers/{id}/secret makes one.
   *  With `agent_id` (an agent this template made, templateAgentOf), the same checks, then a new revision of that agent in
   *  place of a new one (its runs and its learning stay), and its triggers reconciled by name (below); a refused trigger
   *  removes the ones this apply made, and the agent is not archived. A fresh apply warns of a live agent the same
   *  package and parameters made (the keyed digest of the parameters kept on its revision: never the parameters).
   *
   *  Overlapping updates of one agent: this server runs them one after the other (`applying`, a chain per agent id), each
   *  from its read of the agent to its last trigger removed, so two never reconcile the same triggers at once. And each
   *  writes its revision only onto the revision it read (ifCurrent): one whose read went stale meanwhile (an edit, or an
   *  apply on another server) is 412 precondition_failed before it touches a trigger. Across several servers sharing one
   *  store the chain is per process, so the 412 is what holds there.
   *
   *  `receipt`: a fresh apply's key, kept with the agent it makes, so a retry whose first answer was lost finds the agent
   *  and finishes it (resumeApply). */
  async function applyTemplate(template: Package, body: Json, receipt?: MutationKey) {
    const id = typeof body.agent_id === "string" && body.agent_id.trim() ? body.agent_id.trim() : undefined;
    if (id === undefined) return applyWith(template, body, receipt);
    const turn = (applying.get(id) ?? Promise.resolve()).then(() => applyWith(template, body));
    const settled = turn.then(() => undefined, () => undefined);
    applying.set(id, settled);
    try {
      return await turn;
    } finally {
      if (applying.get(id) === settled) applying.delete(id);
    }
  }
  /** The template applies with agent_id in flight on this server, by agent id: each one's turn settled (applyTemplate). */
  const applying = new Map<string, Promise<void>>();

  /** A trigger write an update made on its agent's condition (TriggerOwn.onAgent) that found no such trigger there:
   *  false, for one a PATCH moved to another agent (or a delete removed) meanwhile; any other failure as it is. */
  const movedAway = (error: unknown): false => {
    if (error instanceof ApiError && error.code === "not_found") return false;
    throw error;
  };

  /** applyTemplate's work, in its turn on the agent where it has agent_id: prepareApply's reads and checks, then its
   *  writes. */
  async function applyWith(template: Package, body: Json, receipt?: MutationKey) {
    const { pkg, onto, workspace, saved, mapped, grants, toolsUnnamed, made, emptyFeeds, hostless, unmade, hadByName, remade, resent, removing, digest, origin, grantFixFor, warned: prepared } = await prepareApply(template, body, { plan: false });
    // A fresh apply of what already made a live agent here (the same package and parameters) still makes one, and says
    // which is there: an apply with its agent_id updates that one instead. Read before this apply's agent is made.
    const twins: InputIssue[] = (await twinsOf(onto, pkg.id, digest))
      .map((id) => ({ field: "agent_id", reason: "duplicate", message: `The agent ${id} was made from the ${pkg.name} template with these parameters, and this apply made another. To change that one instead, apply with agent_id ${id}.` }));
    // An update writes the package as a new revision of the agent, as an edit does (its id, name and description are the
    // agent's own: the package's never replace them), but what the package owns and leaves out is gone (fromPackage); only onto the
    // revision it read, else 412 with nothing changed. A fresh apply makes the agent as POST /agents does.
    const { entry, warnings } = onto
      ? await reviseAgentOf(onto, { ...made.agent, definition: await updateDefinition(onto, made.agent.definition as Json) }, { template: origin, fromPackage: true, ifCurrent: onto.revision?.id ?? null, toolsUnnamed: toolsUnnamed && becameAgentic(onto, made.agent.definition as Json) }).catch((error: unknown) => {
        if (error instanceof ApiError && error.code === "precondition_failed") throw new ApiError("precondition_failed", `The agent ${onto.agent.id} changed while this apply of the ${pkg.name} template read it (an edit, or another apply, wrote a revision): nothing was changed. Apply it with agent_id again to update the agent as it is now.`);
        throw error;
      })
      : await createAgentOf(made.agent, origin, { toolsUnnamed, ...(receipt ? { receipt } : {}) });
    // A fresh apply's grant warning names the agent it made, which prepareApply could not: its line updates this one.
    const warned = onto ? prepared : prepared.map((one) => (one.field === "grants" && one.reason === NOT_GRANTED ? { ...one, fix: grantFixFor(entry.agent.id) } : one));
    // An update's triggers are reconciled by name with the ones the agent has: the package's trigger of a name the agent
    // has (of the same kind) is changed in place, keeping its id, a feed's seen items, a webhook's secret and whether the
    // owner turned it off (an unmarked one is adopted so, and only so: notOurs above), its settings the package's whole
    // (catchup_window_s and max_active_runs the package leaves out back to their defaults, as a fresh apply makes them); a new name is made; one the package
    // marked and no longer lists is removed (`removing`). Each trigger the apply makes or keeps is marked as the package's; each write to one the agent had is made only while it
    // is still the agent's: one a PATCH moved away meanwhile is neither changed nor removed, and its name is made anew.
    // Each trigger it made or kept, in the package's order, as it stands after its write: the answer's triggers (its id,
    // its name, its kind, and whether it is on).
    const answered: { trigger_id: string; name: string; kind: string; enabled: boolean }[] = [];
    const list = (view: { id: string; name: string; enabled: boolean; source: { kind: string } }) => answered.push({ trigger_id: view.id, name: view.name, kind: view.source.kind, enabled: view.enabled });
    // The triggers this apply made (never one it changed in place): what a refusal's undo removes.
    const madeNow: string[] = [];
    // Each webhook trigger's signing secret, minted as it is made: handed back in the apply's first answer alone, as POST
    // /triggers hands back its own, so the owner can give it to the sender.
    const secrets: { trigger_id: string; secret: string }[] = [];
    // A trigger this server can't set up yet (templates.ts TRIGGER_NOT_SET_UP_YET: a github one with GitHub not connected,
    // a composio one Composio can't reach or run as here) is skipped, never the apply: the agent stands, and the answer
    // says what to do (a warning under triggers.<i>). Kept with its refusal, whose words the warning carries.
    const unconnected = new Map<number, ApiError>();
    // Each trigger the package no longer lists whose sender kept what it has of it (a Composio instance): kept here, marked,
    // for the next update to remove, and said in the answer.
    const leftThere: InputIssue[] = [];
    try {
      for (const [i, trigger] of made.triggers.entries()) {
        if (unmade(i)) continue;
        const aimed: Json = { ...trigger, target: { ...(trigger.target as Json), agent_id: entry.agent.id } };
        let was = hadByName.get(String(trigger.name).trim());
        const own = { templateId: pkg.id, onAgent: entry.agent.id };
        try {
          if (was && isObject(trigger.source) && isObject(was.source) && was.source.kind === trigger.source.kind && !remade.has(i)) {
            const { enabled: _owners, source: given, ...sent } = aimed;
            // The package's source, sent only when it says something other than the stored one: a PATCH's source puts the
            // trigger on from now (its next time and an every_s grid restarted, a poll kicked), so an update that leaves a
            // schedule as it was never moves it. An every_s schedule with no start_at is the stored one's grid (the time
            // its first apply made it), as it says no other; a Composio one is its `resent` form.
            const ours = resent.get(i) ?? (isObject(given) && given.kind === "schedule" && given.every_s !== undefined && given.start_at === undefined && isObject(was.source) && was.source.every_s === given.every_s && typeof was.source.start_at === "string" ? { ...given, start_at: was.source.start_at } : given);
            // Compared as a create keeps it (Triggers.sourceAsKept: a feed's every_s the package leaves out is the default the
            // trigger was made with), so a package that says no more than it did never moves it.
            const source = stable(resent.has(i) ? ours : (triggers.sourceAsKept(ours) ?? ours)) === stable(was.source) ? undefined : ours;
            // The package's settings whole: one its version leaves out goes back to what a fresh apply makes (POST
            // /triggers' default), never kept from the version before. PATCH reads null as no cap.
            const patch = { ...sent, catchup_window_s: sent.catchup_window_s ?? CATCHUP_WINDOW_S, max_active_runs: sent.max_active_runs ?? null };
            const changed = await triggers.update(was.id, source ? { ...patch, source } : patch, own).catch(movedAway);
            if (changed) {
              list(changed);
              continue;
            }
            was = undefined;
          }
          // Of another kind now (a trigger's source kind is fixed), or a Composio one whose fixed part changed: the old one
          // goes, then the new one is made, off where the owner turned the old one off. The old one's instance on Composio
          // goes first (Triggers.remove on its agent's condition): one Composio did not delete leaves the old trigger here
          // as it was (on or off, marked, its config sealed) and the new one unmade, so two instances never watch, and the
          // apply fails with its revision standing, as a refused trigger's does; the next apply finds the old one again.
          const left = was ? await triggers.remove(was.id, own).catch(movedAway) : false;
          if (left === false) was = undefined;
          else if (isObject(left) && isObject(left.composio) && left.composio.done === false) throw new ApiError("upstream_failed", `The ${pkg.name} template's trigger ${String(trigger.name).trim()} changed, so its old Composio trigger instance must go before the new one is made, and Composio didn't delete it: the new one was not made, and the old trigger is kept here as it was. ${String(left.composio.note ?? "")} Then apply again.`.trim());
          const created = await triggers.create(was && !was.enabled ? { ...aimed, enabled: false } : aimed, { templateId: pkg.id });
          const { id: madeId, secret } = created;
          list(created);
          madeNow.push(madeId);
          if (secret) secrets.push({ trigger_id: madeId, secret });
        } catch (error) {
          if (error instanceof ApiError && isObject(trigger.source) && notSetUpYet(trigger.source.kind, error.code)) {
            unconnected.set(i, error);
            continue;
          }
          if (error instanceof ApiError && error.code === "input_invalid" && error.extra.fields) throw told(new ApiError("input_invalid", error.message, { ...error.extra, fields: error.extra.fields.map((f) => ({ ...f, field: `triggers.${i}.${f.field}` })) }));
          throw error;
        }
      }
      // Each trigger the package marked and no longer lists, while it is still the agent's.
      for (const row of removing) {
        const left = await triggers.remove(row.id, { onAgent: entry.agent.id }).catch(movedAway);
        if (isObject(left) && isObject(left.composio) && left.composio.done === false) leftThere.push({ field: "triggers", reason: "upstream_failed", message: `The trigger ${row.name} (${row.id}), which the ${pkg.name} template no longer lists, is kept until its Composio trigger instance is gone. ${String(left.composio.note ?? "")} The next update of the agent from the template removes the trigger.` });
      }
    } catch (error) {
      // An update's revision and the triggers it changed stand; what it made is removed. A fresh apply is undone whole.
      for (const id of madeNow.reverse()) {
        try {
          await triggers.remove(id);
        } catch (undo) {
          log?.(logLine("template_undo_failed", { template: pkg.name, trigger: id, message: (undo as Error).message, level: "error" }));
        }
      }
      // Archived through the trigger engine, as POST /agents/{id}/archive is: a trigger the undo could not remove is turned
      // off in that same store transaction with the reason agent_archived, never with none, and unarchive answers it.
      if (!onto) await triggers.agentArchived(entry.agent.id).catch((undo: Error) => log?.(logLine("template_undo_failed", { template: pkg.name, agent: entry.agent.id, message: undo.message, level: "error" })));
      throw error;
    }
    // A pinned send whose destination parameter was not given is denied, never let go anywhere: said, by its gate name.
    const unpinned = unpinnedWarnings(made.unpinned);
    // A GitHub tool the owner granted (ticked) that an installation of Connect GitHub's App does not hold the permission
    // for (read from GitHub, never assumed), where the github MCP server runs on the App's tokens: said now, before a run's
    // first call is refused; or that the check could not be made (template-github-permissions.ts). An unticked tool is
    // not the agent's, so nothing is said of it.
    const ticked = saved.map((need) => ({ ...need, tools: need.tools.filter((tool) => grants.includes(mcpToolName(need.server, tool))) }));
    const appShort = await appPermissionWarnings({ name: pkg.name, mcp: ticked }, (server) => onGitHubApp(server, workspace), installationPermissions);
    // A webhook trigger's secret is in no apply answer: each one's warning sends the person to the console for it. One
    // whose sender makes its secret (Stream's) has none until the owner gives it: its warning says to, and until then its
    // hook refuses. One an update kept that already holds its sender's secret works as it is, so nothing is said of it.
    const hooks: InputIssue[] = made.triggers.flatMap((trigger, i): InputIssue[] => {
      if (hostless.has(i) || !isObject(trigger.source) || trigger.source.kind !== "webhook") return [];
      const given = givenSecret(trigger.source);
      // Made again (its secret moved between one made here and its sender's): a new trigger, so its hook URL is new too.
      const moved: InputIssue[] = remade.has(i) ? [{ field: `triggers.${i}`, reason: NOT_SET_UP, message: `The trigger ${String(trigger.name).trim()} was made again, since its secret now ${given ? `comes from ${given.sender}` : "is made here"}: its hook URL is new, so point its sender at the new one.` }] : [];
      if (!given) return [...moved, templateTriggerSecret(i)];
      const kept = answered.find((one) => one.name === String(trigger.name).trim());
      const held = kept ? (withSecretOf({ id: kept.trigger_id, source: trigger.source as { kind: string } }) as { secret?: { set?: boolean } }).secret?.set === true : false;
      return held ? moved : [...moved, templateTriggerGivenSecret(i, given)];
    });
    // Each github trigger: what it runs on, when made (a note, never a lack); skipped, what to do about it.
    const githubTriggers: InputIssue[] = made.triggers.flatMap((trigger, i) => (!hostless.has(i) && isObject(trigger.source) && trigger.source.kind === "github"
      ? [unconnected.has(i) ? { field: `triggers.${i}`, reason: NOT_SET_UP, message: githubTriggerUnconnected(pkg.name, trigger.source) } : { field: `triggers.${i}`, reason: "not_an_option", message: githubTriggerWords(pkg.name, trigger.source) }]
      : []));
    // Each composio trigger it skipped: which, the refusal's words, and where to make it once that's fixed.
    const composioSkipped: InputIssue[] = made.triggers.flatMap((trigger, i) => {
      const refused = unconnected.get(i);
      return refused && isObject(trigger.source) && trigger.source.kind === "composio" ? [{ field: `triggers.${i}`, reason: NOT_SET_UP, message: composioTriggerSkipped(pkg.name, trigger, refused.message), fix: COMPOSIO_TRIGGER_FIX }] : [];
    });
    // Each feed trigger it skipped for want of a feed: which, and the parameter to set.
    const feedsSkipped: InputIssue[] = [...emptyFeeds].filter((i) => !hostless.has(i)).map((i) => ({ field: `triggers.${i}`, reason: NOT_SET_UP, message: feedTriggerEmpty(pkg.name, made.triggers[i]!, isObject(pkg.triggers[i]?.source) ? pkg.triggers[i]!.source.urls : undefined) }));
    // Each trigger an API-only server does not make: not_set_up_here when the launch hook would make it, else not_an_option.
    const hostSkipped: InputIssue[] = [...hostless].map(([i, { reason, message }]) => ({ field: `triggers.${i}`, reason, message }));
    // Each trigger it made, a webhook trigger's with its secret's metadata; the values go back beside the answer, never in it
    // (the route adds them to the first answer to the owner's session, after the Idempotency-Key's record is written).
    const minted = new Map(secrets.map(({ trigger_id, secret }) => [trigger_id, secret]));
    // Which saved server each MCP need runs on (null: none here, said under mcp.<toolkit>).
    const used = Object.fromEntries(mapped.map(({ need, server }) => [need.toolkit, server]));
    // What the apply did to the agent: made it, wrote a new revision, or wrote none (an update whose package and
    // parameters the current revision already holds: commitAgent keeps that revision).
    const agentChange = !onto ? "made" : entry.revision?.id === onto.revision?.id ? "unchanged" : "updated";
    const applied = { template: pkg.id, version: pkg.version, agent_id: entry.agent.id, revision_id: entry.revision?.id ?? null, revision_version: entry.version, agent_change: agentChange, servers: used, triggers: answered, ...templateWebhookSecrets([...minted.keys()], new Date().toISOString()), warnings: [...warned, ...unpinned, ...warnings, ...hooks, ...githubTriggers, ...composioSkipped, ...feedsSkipped, ...hostSkipped, ...leftThere, ...appShort, ...twins] };
    return { applied, minted, updated: onto !== undefined };
  }

  /** A fresh apply whose server went down after it made agent `entry` and before its answer was kept, finished as an
   *  update of that agent: the triggers it had made are kept, the rest are made. Answered as the fresh apply it is. */
  async function resumeApply(template: Package, body: Json, entry: AgentEntry) {
    const { applied, minted } = await applyTemplate(template, { ...body, agent_id: entry.agent.id });
    return { applied: { ...applied, agent_change: "made" }, minted, updated: false };
  }

  return { applyTemplate, resumeApply };
}
