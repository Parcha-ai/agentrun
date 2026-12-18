// A pane's keys in host-keys mode (secret-hook.ts): the names granted to its run's agent, and their values for one
// command, each asked of the host behind the secret hook for this run and its claim's epoch. This install reads no
// 1Password token and no grant of its own here: Settings' grants are never read. The same PaneSecrets as pane-secrets.ts
// (secret-command.ts, pane-bridge.ts and codex-secrets.ts use either), and the same timeline: each command's keys on the
// run's root by name when its command starts (`delivered`), a refusal when it is refused, LATE and WITHDRAWN as there.
import { askHost, type HostAnswer, hostKeysOn, type SecretClaim, type SecretHook, valuesOf } from "../secret-hook.js";
import { SECRET_NAME } from "./grants.js";
import { deliveredLines, LATE, PANE_TO, type PaneSecrets, WITHDRAWN } from "./pane-secrets.js";
import type { SecretAudit } from "./resolve.js";

export type HostSecretsDeps = {
  readonly hook: SecretHook;
  /** The run, its claim's epoch and its agent: what every ask names, and what the host answers for. */
  readonly claim: SecretClaim;
  readonly carry: (values: readonly string[]) => void;
  readonly audit: (lines: readonly SecretAudit[]) => void;
  /** The pane reads other agents' workspaces: prime() asks the host for every grant's value in the run's workspace
   *  (`mask_workspace`), to cut from this pane's views. None is given to a command. */
  readonly seesOtherAgents?: boolean;
  /** The ask, for a test; askHost. */
  readonly ask?: typeof askHost;
};

/** The names no command is given, whatever the host answers: 1Password's own (a service account's token among them). */
export const RESERVED_NAME = /^OP_/;

/** Where a refused key is fixed in host-keys mode: the host keeps the workspace's connection and its grants. */
export const HOST_FIX = "its owner checks the workspace's 1Password connection and grants where the host keeps them";

/** The names the host lists for this run's agent, sorted: each a variable's name, and none reserved. Throws, in words,
 *  when the host gave no answer. */
const namesOf = (answer: HostAnswer): string[] => {
  if (!("answer" in answer)) throw new Error(`the host did not list them: ${answer.failed}`);
  const listed = Array.isArray(answer.answer.names) ? answer.answer.names : [];
  return [...new Set(listed.filter((name): name is string => typeof name === "string" && SECRET_NAME.test(name) && !RESERVED_NAME.test(name)))].sort();
};

/** The names the host grants the claim's run's agent (`secret_names`), as namesOf reads them. */
export const hostNames = async (ask: typeof askHost, hook: SecretHook, claim: SecretClaim): Promise<string[]> => namesOf(await ask(hook, claim, { kind: "secret_names" }));

/** Why a pane gets no keys when host-keys mode is on (its hook URL set) but no hook parses: a start checks the pair first
 *  (cli.ts, runner/main.ts), so this is a process whose environment changed after it. */
export const NO_HOOK = "this server's secret hook URL is set but its hook does not parse (a URL, and its secret beside it), so no command is given keys and this runner's own 1Password grants are not read in its place: its operator fixes the hook";

/** A pane's keys in host-keys mode with no hook that parses: every command that asks for keys is refused, each key on
 *  the timeline as refused, and nothing is read anywhere else. */
export function hooklessSecrets(audit: (lines: readonly SecretAudit[]) => void): PaneSecrets {
  return {
    shown: () => [],
    names: () => Promise.reject(new Error(NO_HOOK)),
    prime: async () => ({ held: [], unread: ["(the secret hook does not parse)"] }),
    async grant(names) {
      audit(names.map((name) => ({ name, to: PANE_TO, source: "1password", outcome: "refused", reason: NO_HOOK })));
      return { refused: `${names.join(", ")} not given: ${NO_HOOK}` };
    },
  };
}

export function hostSecrets(deps: HostSecretsDeps): PaneSecrets {
  const ask = deps.ask ?? askHost;
  // The names a command of this claim was given: one the host no longer grants is refused as WITHDRAWN on the timeline;
  // one never given stays off it (an agent guessing names writes nothing there).
  const givenNames = new Set<string>();
  const given = new Set<string>();
  const held = new Set<string>();
  const refusedLines = (refused: Record<string, string>, codes: Record<string, string>): SecretAudit[] =>
    Object.keys(refused).flatMap((name): SecretAudit[] => {
      if (codes[name] === "not_granted") return givenNames.delete(name) ? [{ name, to: PANE_TO, source: "1password", outcome: "refused", reason: WITHDRAWN }] : [];
      return [{ name, to: PANE_TO, source: "1password", outcome: "refused", reason: refused[name]! }];
    });
  return {
    shown: () => [...new Set([...given, ...held])],
    names: () => hostNames(ask, deps.hook, deps.claim),
    async prime() {
      try {
        const purpose = deps.seesOtherAgents ? "mask_workspace" : "mask";
        const names = purpose === "mask" ? await hostNames(ask, deps.hook, deps.claim) : [];
        if (purpose === "mask" && !names.length) return { held: [], unread: [] };
        const got = await ask(deps.hook, deps.claim, { kind: "secret_values", purpose, names, refs: [] });
        if (!("answer" in got)) return { held: [], unread: names.length ? names : [`(the host did not answer: ${got.failed})`] };
        const read = valuesOf(got.answer, { names, refs: [] }, true);
        const values = [...Object.values(read.values), ...read.mask];
        deps.carry(values);
        for (const value of values) held.add(value);
        return { held: Object.keys(read.values).sort(), unread: Object.keys(read.refused).sort() };
      } catch (error) {
        return { held: [], unread: [`(${(error as Error).message})`] };
      }
    },
    async grant(names, signal) {
      const reserved = names.filter((name) => RESERVED_NAME.test(name));
      if (reserved.length) return { refused: `${reserved.join(", ")} ${reserved.length > 1 ? "are" : "is"} reserved: no command is given a 1Password name (OP_*)` };
      const got = await ask(deps.hook, deps.claim, { kind: "secret_values", purpose: "command", names, refs: [] }, signal);
      // Its command was refused before the host answered: no command gets a value, so none is on the timeline as given.
      if (signal?.aborted || ("late" in got && got.late)) {
        deps.audit(names.map((name) => ({ name, to: PANE_TO, source: "1password", outcome: "refused", reason: LATE })));
        return { refused: `the host answered after the command was refused: ${names.join(", ")} given to no command` };
      }
      if (!("answer" in got)) {
        deps.audit(names.map((name) => ({ name, to: PANE_TO, source: "1password", outcome: "refused", reason: got.failed })));
        return { refused: `the host did not answer for ${names.join(", ")} (${got.failed}): ${HOST_FIX}` };
      }
      const read = valuesOf(got.answer, { names, refs: [] });
      // Every value read is held by the run's redactor before any command gets one, a refused command's too.
      deps.carry(Object.values(read.values));
      const refused = Object.entries(read.refused);
      if (refused.length) {
        const codes = Object.fromEntries(Object.entries(got.answer.refused && typeof got.answer.refused === "object" ? got.answer.refused : {}).map(([name, code]) => [name, String(code)]));
        const lines = refusedLines(read.refused, codes);
        if (lines.length) deps.audit(lines);
        return { refused: `the host refused ${refused.map(([name, why]) => `${name}: ${why}`).join("; ")}. ${HOST_FIX}` };
      }
      for (const value of Object.values(read.values)) given.add(value);
      for (const name of names) givenNames.add(name);
      return { env: read.values, delivered: (env) => deliveredLines(read.values, env, deps.audit) };
    },
  };
}

/** A pane's keys: in host-keys mode (`env`'s hook URL set, hostKeysOn) the host's through `hook`, or, with no hook that
 *  parses, none (hooklessSecrets); else `own()`, this runner's grants (pane-secrets.ts), never called in host-keys mode. */
export function paneKeys(env: NodeJS.ProcessEnv, hook: SecretHook | undefined, host: Omit<HostSecretsDeps, "hook">, own: () => PaneSecrets | undefined): PaneSecrets | undefined {
  if (hook) return hostSecrets({ ...host, hook });
  if (hostKeysOn(env)) return hooklessSecrets(host.audit);
  return own();
}
