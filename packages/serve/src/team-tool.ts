// team: a host tool on every harness, as wake is (wake-tool.ts). The run's process holds no trigger and no other run: its
// runner does each call (runner/team-rows.ts), for the claim's own run, whatever the process names.
import { createHash } from "node:crypto";
import { defineExtension, defineTool, type ToolExecutionResult, type ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import { runTeams, type TeamBounds, TEAM_USUAL } from "./env-switch.js";
import { forModel } from "./result.js";
import { held } from "./runner/held.js";
import { FILE_LIST_CAP, listFiles } from "./run-files.js";
import { TEAM_DIR, TEAM_FILES_MAX, TEAM_TOOL, teamDescription } from "./team.js";
import type { ToolBinding, ToolHost } from "./tools.js";
import { isObject } from "./validate.js";
import { isWorkspaceError, localWorkspace, type Workspace, workspaceErrorWords } from "./workspace/index.js";

/** The first lines of a saved file the answer shows, and their most characters. */
const HEAD_LINES = 20;
const HEAD_CHARS = 4_000;

/** The worker's file, as its runner handed it over (team-rows.ts read), written into the lead's folder: never over
 *  something else, and through no link. */
export async function saved(workspace: Workspace, answer: ToolExecutionResult): Promise<ToolExecutionResult> {
  const [head, body] = answer.output as { text: string }[];
  const { save_to: to, chars, cut, files_note } = JSON.parse(head!.text) as { save_to: string; files_note?: string; chars: number; cut?: true };
  const text = body!.text;
  const bytes = Buffer.from(text);
  const no = (words: string) => forModel(`${TEAM_TOOL}: not saved: ${words}`, { isError: true });
  const dot = to.lastIndexOf(".") > to.lastIndexOf("/") + 1 ? to.lastIndexOf(".") : to.length;
  let place = to;
  try {
    // Never over another file: the same bytes there are the answer, else the next free name.
    for (let n = 2; ; n++) {
      const parts = place.split("/");
      for (let depth = 1; depth <= parts.length; depth++) if ((await workspace.stat(parts.slice(0, depth).join("/")))?.kind === "link") return no("there is a link on the way.");
      const there = await workspace.stat(place);
      if (there?.kind === "file" && bytes.equals(Buffer.from(await workspace.read(place)))) break;
      if (!there) {
        const held = (await listFiles(workspace, FILE_LIST_CAP)).files.filter((file) => file.path.startsWith(`${TEAM_DIR}/`)).length;
        if (held >= TEAM_FILES_MAX) return no(`${TEAM_DIR}/ holds ${TEAM_FILES_MAX} files, the most it may.`);
        if (!workspace.writeNew) {
          await workspace.write(place, bytes);
          break;
        }
        if (await workspace.writeNew(place, bytes)) break;
      }
      if (n > TEAM_FILES_MAX) return no("no free name is left for it.");
      place = `${to.slice(0, dot)}-${n}${to.slice(dot)}`;
    }
  } catch (error) {
    if (!isWorkspaceError(error)) throw error;
    return no(workspaceErrorWords(error) ?? "the folder could not take it.");
  }
  const first = text.split("\n").slice(0, HEAD_LINES).join("\n").slice(0, HEAD_CHARS);
  const changed = cut || text.length !== chars ? { changed: "parts that look like secrets were cut from it: it is not the worker's file byte for byte." } : {};
  return forModel(JSON.stringify({ saved: place, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), ...changed, ...(files_note ? { files_note } : {}), first_lines: first }));
}

export function teamRegistration(workspace: () => Workspace, bounds: TeamBounds = TEAM_USUAL): ToolRegistration {
  return defineTool({
    name: TEAM_TOOL,
    description: teamDescription(bounds),
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["start", "list", "read", "message", "stop"] },
        agent_id: { type: "string", description: "With start: the agent to run." },
        name: { type: "string", description: "With start, read, message and stop: the worker's name." },
        to: { type: "string", description: 'With message, in a run another started: "lead" or a worker\'s name.' },
        content: { type: "string", description: "With start: the task. With message: what you tell it." },
        max_cost_usd: { type: "number", description: "With start: the most this worker may spend." },
        path: { type: "string", description: "With read: one of its files." },
        from: { type: "integer", description: "With read and path: where the part starts, in characters." },
        save: { type: "boolean", description: `With read and path: copy the file into your folder, under ${TEAM_DIR}/, in place of its text.` },
      },
    } as unknown as TSchema,
    // A start run again finds the run of its name, a message its row, a stop stops nothing twice.
    replay: "safe",
    execute: async (args, api) => {
      const runner = held();
      if (!runner) return forModel(`${TEAM_TOOL}: a team is led on the runner, which this run is not on.`, { isError: true });
      const asked = isObject(args) ? args : {};
      const answer = await runner.teamCall(asked, api?.callId);
      return asked.action === "read" && asked.save === true && !answer.isError ? saved(workspace(), answer) : answer;
    },
  }) as unknown as ToolRegistration;
}

/** team bound for the run `host` serves; nothing where this server names no team. */
export async function bindTeam(host: ToolHost): Promise<ToolBinding> {
  if (!runTeams(host.env)) return { tools: [], extensions: [] };
  const registration = teamRegistration(() => host.workspace ?? localWorkspace(host.where.work), host.teamBounds);
  const extension = defineExtension({ name: "team", tools: [registration] });
  host.install(extension);
  return { tools: [registration], extensions: [extension] };
}
