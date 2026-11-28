import { Plug, Wrench } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { ProviderIcon, toolProviderId } from "@/components/ProviderIcon";
import { Button } from "@/components/ui/button";
import { Chip, type ChipTone } from "@/components/ui/chip";
import { HARNESS_ORDER, issuesFor, JEV_TOOLS, jevOn, PIN_BROKEN, PIN_HOLDS, pinLine, providerHelp, providerLabel, resolution, DENY_ONLY, SERVER_DENY, serverDenies, type ToolChoice, type ToolGate, withJev, withPermission, withProvider } from "@/lib/toolSettings";
import { cn } from "@/lib/utils";
import { Picker } from "@/components/ui/picker";
import { Switch } from "@/components/ui/switch";
import type { Agent } from "@/lib/agentForm";
import { grantOf, type McpServer, type ToolEffect } from "@/lib/mcp";
import type { Permission, ToolSetting, ToolSettings } from "@/lib/v2";

/** One row of a tools table: a tool, with its provider choice (`choice`) where it has one and its permission (`gate`)
 *  where the server offers one. */
export type ToolRow = { name: string; choice?: ToolChoice; gate?: ToolGate };

/** `choices` and `gates` as one table's rows, one per name, in `order` (capabilities.tools'), then any other. */
export function toolRows(choices: readonly ToolChoice[], gates: readonly ToolGate[], order: readonly string[] = gates.map((g) => g.name)): ToolRow[] {
  const names = [...new Set([...order.filter((n) => choices.some((c) => c.name === n) || gates.some((g) => g.name === n)), ...gates.map((g) => g.name), ...choices.map((c) => c.name)])];
  return names.map((name) => {
    const choice = choices.find((c) => c.name === name);
    const gate = gates.find((g) => g.name === name);
    return { name, ...(choice ? { choice } : {}), ...(gate ? { gate } : {}) };
  });
}

/** A tool's pin, as a setting holds it: its words under `label` ("Pinned", "Pinned for this agent"), then that calls outside
 *  it are refused (`also`: the server pins the tool too, and both hold); or, for a pin that doesn't read, that every call is
 *  refused. Nothing for a setting with no pin. */
export function PinNote({ setting, label = "Pinned", also = false }: { setting?: ToolSetting; label?: string; also?: boolean }) {
  if (setting?.pin_broken) return <p className="max-w-[640px] text-small text-warning-text" role="note">{PIN_BROKEN}</p>;
  if (!setting?.pin) return null;
  return <p className="max-w-[640px] text-small text-muted-foreground" role="note"><span className="text-foreground">{label}:</span> {pinLine(setting.pin)}. {PIN_HOLDS}{also ? " This server pins it too; both hold." : ""}</p>;
}

/** An MCP tool's effect as its server's annotations say it: the mark beside its name, and what the mark means. */
const EFFECT: Record<ToolEffect, [ChipTone, string]> = {
  read: ["info", "Read-only, its server says: under Allow reads it runs without asking."],
  write: ["warning", "Not read-only, and not marked destructive by its server: it keeps its permission."],
  destructive: ["error", "May delete or overwrite, its server says: allowing it takes a second click."],
};
export const EffectMark = ({ effect }: { effect: ToolEffect }) => <span data-effect={effect}><Chip tone={EFFECT[effect][0]} title={EFFECT[effect][1]}>{effect}</Chip></span>;

/** Said once above a table where ask can't be answered: accounts off. */
export const ASK_OFF = "Ask is off on this server: approving a call takes the owner's password sign-in, and this server runs with accounts off.";

/** One table of tools, the server's and an agent's alike: per tool its provider, where it has a choice, from the ones
 *  offered in the server's order (the default first, and named so), and what it resolves to; and its permission (allow,
 *  ask, deny), where the server offers one, the layer's default named. A setting unlike the layer's default
 *  (`fallbackOf` for a provider, `permissionFallbackOf` for a permission: the built-in default for the server's, the
 *  server's for an agent's) is marked; a provider's row can be reset, a permission goes back by choosing its default.
 *  Ask, where it can't be answered here (`ask_needs`), is offered disabled, with why. `refused`: whether a row's tool is
 *  refused by the server's deny, which holds for every agent (SERVER_DENY, said under it); `locked`, whether that also
 *  holds its permission at deny here (an agent's table: its own setting holds nothing over it). An MCP tool's row may
 *  carry its effect's mark (`effectOf`), a line under its name (`detailOf`), a shorter name (`labelOf`) and its known
 *  provider's icon (`iconOf`); setting one
 *  that `confirmAllowOf` names (a destructive tool) to allow asks again in place, and only "Allow without asking" saves it.
 *  `fallbackWordOf`: where a row's fallback is not its default, what it is instead ("allow reads"), said in its place. */
export function ToolTable({ label, rows, settings, fallbackOf, permissionFallbackOf = (g) => g.default_permission, resolvesOf, issues, busy = false, refused = () => false, locked = false, unattended = false, noteOf, labelOf, iconOf, detailOf, effectOf, confirmAllowOf = () => false, fallbackWordOf, onEdit }: {
  label: string;
  fallbackWordOf?: (name: string) => string | undefined;
  labelOf?: (name: string) => ReactNode;
  iconOf?: (name: string) => ReactNode;
  detailOf?: (name: string) => ReactNode;
  effectOf?: (name: string) => ToolEffect | undefined;
  confirmAllowOf?: (name: string) => boolean;
  /** The agent never asks (its approvals): a tool whose permission is ask runs without asking, and says so. */
  unattended?: boolean;
  rows: ToolRow[];
  settings: ToolSettings;
  fallbackOf: (row: ToolChoice) => string;
  permissionFallbackOf?: (gate: ToolGate) => Permission;
  resolvesOf: (row: ToolChoice, provider: string) => ReactNode;
  issues: Record<string, string[]>;
  busy?: boolean;
  /** Said under a row, across the table (a tool's pin). */
  noteOf?: (name: string) => ReactNode;
  refused?: (name: string, permission: Permission) => boolean;
  locked?: boolean;
  /** A person's change of one key's one field, as an edit of the whole map: applied to the map as it is when it is
   *  saved (a read-modify-write), so every other key and field is written back as it was. */
  onEdit: (edit: (current: ToolSettings) => ToolSettings) => void;
}) {
  // The destructive tool whose allow waits on its second click.
  const [confirming, setConfirming] = useState<string | null>(null);
  // The tool whose permission picker gets the keyboard back once its confirm closes: at once on Keep or Esc, and after an
  // allow once its save lands (the pickers are disabled while one is out). Found by its label, so a picker needs no ref.
  const returnTo = useRef<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (confirming !== null || busy || returnTo.current === null) return;
    const label = `${returnTo.current} permission`;
    returnTo.current = null;
    [...(box.current?.querySelectorAll<HTMLButtonElement>("button[aria-label]") ?? [])].find((b) => b.getAttribute("aria-label") === label)?.focus();
  }, [confirming, busy]);
  const closeConfirm = (name: string) => { returnTo.current = name; setConfirming(null); };
  const providers = rows.some((r) => r.choice);
  const permissions = rows.some((r) => r.gate);
  const askOff = rows.some((r) => r.gate?.ask_needs === "password");
  // The permission right after the tool's name: the column a person looks for first (whether it runs, asks or is refused).
  const heads = ["Tool", ...(permissions ? ["Permission"] : []), ...(providers ? ["Provider", "Resolves to"] : [])];
  const none = <span className="font-mono text-small text-muted-foreground">—</span>;
  // Wider than a phone (375 px): the table scrolls in its own box, as MissionAnalytics' tables do, never the page. The box
  // is positioned so the header's sr-only "Reset" (absolute) is placed in it, not past it on the page.
  return (
    <>
      {askOff && <p className="mb-2 text-small text-warning-text">{ASK_OFF}</p>}
      <div ref={box} className="relative overflow-x-auto">
        <table aria-label={label} className="w-full border text-left">
          <thead><tr className="border-b">{heads.map((c) => <th key={c} className="caps px-3 py-2 text-label font-semibold text-muted-foreground">{c}</th>)}<th><span className="sr-only">Reset</span></th></tr></thead>
          <tbody>
            {rows.map(({ name, choice: t, gate }) => {
              const fallback = t ? fallbackOf(t) : "";
              const own = settings[name]?.provider;
              const set = t !== undefined && own !== undefined && own !== fallback;
              const provider = set ? own : fallback;
              const pick = (next: ToolSetting["provider"]) => onEdit((current) => withProvider(current, name, next, fallback));
              const gateFallback = gate ? permissionFallbackOf(gate) : "allow";
              const ownPermission = settings[name]?.permission;
              const permissionSet = gate !== undefined && ownPermission !== undefined && ownPermission !== gateFallback;
              const chosen = permissionSet ? ownPermission : gateFallback;
              const denied = gate !== undefined && refused(name, chosen);
              const held = denied && locked;
              const permission = held ? "deny" : chosen;
              const setPermission = (next: Permission) => onEdit((current) => withPermission(current, name, next, gateFallback));
              const effect = effectOf?.(name);
              const fallbackWord = fallbackWordOf?.(name) ?? "default";
              const detail = detailOf?.(name);
              return (
                <Fragment key={name}>
                  <tr data-tool={name} data-set={set || permissionSet ? "" : undefined} className="border-b align-top last:border-b-0">
                    <td className="px-3 py-2.5 font-mono text-body">
                      <span className="flex flex-wrap items-center gap-2">{iconOf?.(name) ?? <ProviderIcon id={name} kind="tool" />}{labelOf?.(name) ?? name}{effect && <EffectMark effect={effect} />}</span>
                      {detail ? <span data-tool-detail className="mt-0.5 block text-small text-muted-foreground">{detail}</span> : null}
                    </td>
                    {permissions && <td className="px-3 py-2">
                      {gate ? <>
                        <Picker small label={`${name} permission`} value={permission} disabled={busy || held} onChange={(v) => { const next = v as Permission; if (next === "allow" && next !== permission && confirmAllowOf(name)) setConfirming(name); else setPermission(next); }}
                          className={cn("w-48", permissionSet && "border-primary text-primary")}
                          options={gate.permissions.map((p) => ({ value: p, label: `${p}${p === gateFallback ? ` (${fallbackWord})` : ""}`, ...(p === "ask" && gate.ask_needs === "password" && !unattended ? { disabled: true, title: "No one can approve a call here: it takes the owner's password sign-in." } : {}) }))} />
                        {permissionSet && !held && <span className="mt-1 block font-mono text-label text-muted-foreground">default: {gateFallback}{fallbackWord === "default" ? "" : ` (${fallbackWord})`}</span>}
                        {denied && <span className="mt-1 block max-w-[260px] text-label text-warning-text">{SERVER_DENY}</span>}
                        {permission === "deny" && <span className="mt-1 block max-w-[260px] text-label text-muted-foreground">{DENY_ONLY}</span>}
                        {permission === "ask" && unattended && !denied && <span className="mt-1 block max-w-[220px] text-label text-warning-text">Runs without asking: Never ask is on.</span>}
                        {permission === "ask" && gate.ask_needs === "password" && !unattended && <span className="mt-1 block max-w-[220px] text-label text-warning-text">Each call is refused: no one can approve it here.</span>}
                      </> : none}
                    </td>}
                    {providers && <td className="px-3 py-2">
                      {t ? <>
                        <Picker small label={`${name} provider`} value={provider} disabled={busy} onChange={(v) => pick(v as ToolSetting["provider"])}
                          className={cn("w-96 max-w-full", set && "border-primary text-primary")}
                          options={t.providers.map((p) => ({ value: p, label: `${providerLabel(p, name)}${p === fallback ? " (default)" : ""}`, icon: <ProviderIcon id={toolProviderId(p, name)} fallback={Wrench} /> }))} />
                        {providerHelp(provider, name) && <span className="mt-1 block max-w-[300px] text-label text-muted-foreground">{providerHelp(provider, name)}</span>}
                        {set && <span className="mt-1 flex items-center gap-1.5 font-mono text-label text-muted-foreground">default: <ProviderIcon id={toolProviderId(fallback, name)} fallback={Wrench} className="size-3" />{providerLabel(fallback, name)}</span>}
                      </> : none}
                    </td>}
                    {providers && <td className="px-3 py-2.5">{t ? resolvesOf(t, provider) : none}</td>}
                    <td className="px-2 py-2 text-right">
                      {set && <Button size="sm" variant="ghost" disabled={busy} aria-label={`Reset ${name} to its default`} onClick={() => pick(undefined)}>Reset</Button>}
                    </td>
                  </tr>
                  {confirming === name && <tr><td colSpan={heads.length + 1} className="px-3 pb-2.5">
                    <ConfirmAllow name={name} keep={permission === "ask" ? "Keep asking" : "Cancel"} busy={busy} onAllow={() => { if (busy) return; closeConfirm(name); setPermission("allow"); }} onKeep={() => closeConfirm(name)} />
                  </td></tr>}
                  {noteOf?.(name) ? <tr data-note={name}><td colSpan={heads.length + 1} className="px-3 pb-2.5">{noteOf(name)}</td></tr> : null}
                  {issues[name]?.length ? (
                    <tr><td colSpan={heads.length + 1} className="px-3 pb-2.5">{issues[name].map((m) => <p key={m} className="font-mono text-small text-destructive-text" role="alert">{m}</p>)}</td></tr>
                  ) : null}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** The second click setting a destructive tool to allow takes, asked in place: what it lets through, then Keep (where the
 *  keyboard starts) and "Allow without asking". Esc keeps it as it was. The allow waits while a save is out (`busy`): each
 *  save writes the whole map, so one started beside it could undo the other. */
function ConfirmAllow({ name, keep, busy, onAllow, onKeep }: { name: string; keep: string; busy: boolean; onAllow: () => void; onKeep: () => void }) {
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => { back.current?.focus(); }, []);
  return (
    <div role="alertdialog" aria-label={`Allow ${name} without asking?`} onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onKeep(); } }}
      className="flex flex-wrap items-center gap-3 border border-destructive/50 bg-card px-3 py-2.5">
      <p className="min-w-0 flex-1 text-body"><span className="font-semibold">Allow a destructive tool?</span> Its server marks <span className="break-all font-mono">{name}</span> as one that may delete or overwrite: every call would run with no one asked.</p>
      <Button ref={back} type="button" size="sm" variant="ghost" onClick={onKeep}>{keep}</Button>
      <Button type="button" size="sm" variant="destructive" disabled={busy} onClick={onAllow}>Allow without asking</Button>
    </div>
  );
}

/** A resolution, said plainly: an unavailable one in the warning colour with the server's reason. */
export function Resolves({ value, prefix, tool }: { value: string | undefined; prefix?: string; tool?: string }) {
  const r = resolution(value, tool);
  return <span className={cn("flex items-center gap-1.5 font-mono text-small", r.unavailable ? "text-warning-text" : "text-muted-foreground")}>
    {value && !r.unavailable && <ProviderIcon id={toolProviderId(value, tool ?? "")} fallback={Wrench} className="size-3" />}
    <span>{prefix}{r.text}</span>
  </span>;
}

/** What a capability resolves to on each harness, one line each. A harness this server can't run (capabilities'
 *  `harnesses` says it isn't available) is greyed out as not offered here, the server's reason on hover: what it would
 *  resolve to runs nowhere. A harness `harnesses` doesn't list shows as the server resolves it. */
export const PerHarness = ({ choice, harnesses = [] }: { choice: ToolChoice; harnesses?: readonly { id: string; available: boolean; reason?: string }[] }) => <>{HARNESS_ORDER.map((h) => {
  const off = harnesses.find((x) => x.id === h && !x.available);
  return off ? <span key={h} title={off.reason} className="block font-mono text-small text-muted-foreground">{h}: not offered here</span>
    : <Resolves key={h} value={choice.resolves[h]} prefix={`${h}: `} tool={choice.name} />;
})}</>;

/** The agent editor's tool settings: per capability with a provider choice that this agent grants, or that the server's
 *  pick leaves unavailable (the agent's own pick may be what makes it run, before it is granted), its provider, the
 *  server's pick its default, and what it resolves to on the agent's harness and model; and, where it grants a web tool,
 *  its Jev switch (off: `jev: "off"` on web_search, which turns Jev off for both). Nothing at all when none has one. */
export function AgentToolSettings({ agent, harness, model, tools, choices, gates = [], mcpServers, serverSettings, focus, callTools, value, issues, unattended = false, onChange }: {
  agent: Agent | null;
  /** The agent never asks, as the form has it: its tools set to ask run without asking. */
  unattended?: boolean;
  /** The harness, model and tools in the form, saved or not (no model: the server's default). */
  harness: string;
  model?: string;
  tools: readonly string[];
  choices: readonly ToolChoice[];
  /** Each tool's permission on this server (capabilities'): the default of a granted tool's here. */
  gates?: readonly ToolGate[];
  /** The saved MCP servers, as their read gives them: an MCP tool granted here and not saved yet takes its permission
   *  (the server's in force, and those offered) from its server's read, which neither capabilities nor the agent's read
   *  list. */
  mcpServers?: readonly McpServer[];
  /** This server's tool settings (GET /v2/settings/tools), for its pins: where it pins a tool the agent pins too, both hold. */
  serverSettings?: ToolSettings;
  /** A tool to focus the permission of as this opens. */
  focus?: string;
  /** A workflow agent's: the tools its call nodes call (callNodeTools). Its rows are those alone, each with a permission as
   *  this server lists it; no catalog tool, which no call node runs. */
  callTools?: readonly string[];
  /** The settings in the form: the agent's own, or the person's change of them. */
  value: ToolSettings;
  /** A refused save's issues, by field (saveError's). */
  issues: Record<string, string>;
  onChange: (next: ToolSettings) => void;
}) {
  const granted = new Set(tools);
  const offered = choices.filter((c) => granted.has(c.name) || !c.available);
  // Each granted tool's permission, the server's in force its default: as capabilities list it, else as the agent's read
  // gave it (a catalog tool, monid:<provider>/<endpoint> or mcp:<server>/<tool>, which capabilities don't list), else, for an MCP tool
  // granted and not saved yet, as its server's read gives it.
  const accountsOff = gates.some((g) => g.ask_needs === "password");
  const read = (name: string) => agent?.tools?.find((x) => x.name === name);
  const listedTool = (name: string) => {
    const grant = grantOf(name);
    return grant ? mcpServers?.find((s) => s.name === grant.server)?.tools.find((t) => t.name === grant.tool) : undefined;
  };
  // The agent's own setting for every tool of an MCP server (`mcp:<server>/*`), which the server applies before its own
  // (tool-gate.ts permissionFrom): an MCP tool's row falls back to it, so one set here is kept only where it differs.
  const ownWildcard = (name: string) => {
    const grant = grantOf(name);
    return grant ? value[`mcp:${grant.server}/*`]?.permission : undefined;
  };
  const permitted = callTools ? callTools.flatMap((name) => gates.filter((g) => g.name === name)) : [...new Set(tools)].flatMap((name): ToolGate[] => {
    const listed = gates.find((g) => g.name === name);
    if (listed) return [listed];
    const x = read(name) ?? listedTool(name);
    if (!x?.permissions?.length || !x.default_permission) return [];
    return [{ name, permission: x.permission ?? x.default_permission, default_permission: x.default_permission, permissions: x.permissions, ...(accountsOff && x.permissions.includes("ask") ? { ask_needs: "password" as const } : {}) }];
  });
  const rows = toolRows(offered, permitted, [...gates.map((g) => g.name), ...choices.map((c) => c.name)]);
  const section = useRef<HTMLElement>(null);
  // Once, as it opens: the tool asked for, at its own row.
  useEffect(() => {
    if (!focus) return;
    const label = `${focus} permission`;
    const select = [...(section.current?.querySelectorAll<HTMLElement>('button[aria-haspopup="listbox"]') ?? [])].find((s) => s.getAttribute("aria-label") === label);
    select?.scrollIntoView?.({ block: "center" });
    select?.focus();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!rows.length) return null;
  const saved = (agent?.definition.tool_settings ?? {}) as ToolSettings;
  // The agent's approvals in the form against the saved one: a change of it changes what a tool resolves to, once saved.
  const approvalsChanged = unattended !== ((agent?.definition.approvals ?? "ask") === "never");
  const { byTool, rest } = issuesFor(issues, "definition.tool_settings", rows.map((t) => t.name));
  return (
    <section aria-label="Tool settings" ref={section}>
      <div className="mb-2"><span className="caps text-small font-semibold">Tool settings</span></div>
      {/* What ask means here: an agentic run waits for the owner's approval at each call; a workflow's call node can't
          wait, so the server refuses the start (its asks blocker, runnable.ts), in the same words. */}
      <p className="-mt-1 mb-2 text-small text-muted-foreground">Each of these tools takes this server's setting (its default here) unless it is changed here. {callTools ? "A call node can't wait for an approval: a tool set to ask stops the run from starting. Set it to allow." : unattended ? "Never ask is on: a tool on ask runs without waiting for you. A tool set to deny still holds." : "A tool on ask makes the run wait for your approval at each call."}</p>
      <ToolTable label="This agent's tool settings" unattended={unattended} rows={rows} settings={value} fallbackOf={(t) => t.provider} issues={byTool} onEdit={(edit) => onChange(edit(value))}
        iconOf={(name) => {
          const grant = grantOf(name);
          if (!grant) return undefined;
          const source = mcpServers?.find((s) => s.name === grant.server)?.source;
          return <ProviderIcon id={source === "github" || source === "composio" ? source : "mcp"} fallback={Plug} />;
        }}
        // An MCP tool's effect as its server's read marks it; setting a destructive one to allow takes a second click.
        effectOf={(name) => listedTool(name)?.effect} confirmAllowOf={(name) => listedTool(name)?.effect === "destructive"}
        // A pin: the agent's own, the server's beside it where it pins the tool too; the server's alone where only it does.
        noteOf={(name) => {
          const own = value[name];
          const server = serverSettings?.[name];
          const owned = !!(own?.pin || own?.pin_broken);
          if (!owned && !server?.pin && !server?.pin_broken) return null;
          return <>
            {owned && <PinNote setting={own} label="Pinned for this agent" also={!!server?.pin} />}
            {(!owned || server?.pin_broken) && <PinNote setting={server} label="Pinned on this server" />}
          </>;
        }}
        // The server's deny holds over this agent's own setting (rule A): the row stays at deny and says why.
        refused={(name) => serverDenies(name, gates, agent?.tools, mcpServers)} locked
        // The agent's own setting for every tool of its MCP server when the form has one; else the server's permission for
        // this agent when its read says it (GET /agents/{id}), else capabilities' or the MCP server read's.
        permissionFallbackOf={(g) => ownWildcard(g.name) ?? read(g.name)?.default_permission ?? g.permission}
        resolvesOf={(t) => {
          // The server's word holds only for what it was read for: the agent's, for its saved provider, harness and model;
          // capabilities', for the server's provider on each harness with the server's default model. A change of any of
          // them resolves once saved.
          // A permission changes it too (deny: unavailable; ask: no search that can't wait for an approval).
          // So does the agent's approvals (Never ask lets a search that can't wait for an approval run): read under the saved one.
          const own = (value[t.name]?.provider ?? null) !== (saved[t.name]?.provider ?? null) || (value[t.name]?.permission ?? null) !== (saved[t.name]?.permission ?? null) || approvalsChanged;
          // The agent's word holds only for the provider it was read for, the one the select shows: a server pick changed
          // since capabilities were read (another tab) leaves capabilities' word, which goes with the select.
          const read = agent?.tools?.find((x) => x.name === t.name);
          const known = read && read.provider === (value[t.name]?.provider ?? t.provider) ? read.resolved : undefined;
          const savedModel = (model ?? "") === ((agent?.definition.model as string | undefined) ?? "");
          if (!own && harness === (agent?.definition.harness ?? "pi") && savedModel && known) return <Resolves value={known} prefix={`${harness}: `} tool={t.name} />;
          if (!own && !saved[t.name] && !model) return <Resolves value={t.resolves[harness]} prefix={`${harness}: `} tool={t.name} />;
          return <span className="block font-mono text-small text-muted-foreground">once saved</span>;
        }} />
      {JEV_TOOLS.some((name) => granted.has(name)) && <div className="mt-3 flex items-start gap-3">
        <Switch checked={jevOn(value)} onChange={(on) => onChange(withJev(value, on))} label="Jev ranks web results" />
        <p className="text-small text-muted-foreground"><span className="font-mono text-foreground">Jev</span> {jevOn(value) ? "ranks this agent's web_search results and picks the parts of a web_fetch page that hold its objective, where this server runs it." : "is off for this agent's web_search and web_fetch: their results are not ranked, and nothing is sent to TypeSafe."}</p>
      </div>}
      {rest.map((m) => <p key={m} className="mt-2 font-mono text-small text-destructive-text" role="alert">{m}</p>)}
    </section>
  );
}
