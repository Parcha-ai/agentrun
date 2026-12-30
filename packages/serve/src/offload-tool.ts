// offload: one heavy command on the run's second computer. A host tool on every harness, as wake is (wake-tool.ts). The
// run's process holds no computer's keys: its runner does the whole call (workspace/offload-run.ts) for the claim's own
// run. The call names no computer, so it reaches none but the one made for it.
import { defineExtension, defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { TSchema } from "typebox";
import { OFFLOAD_DESCRIPTION, OFFLOAD_DIR, OFFLOAD_FILES, OFFLOAD_NOT_HERE, OFFLOAD_TOOL } from "./offload-names.js";
import { forModel } from "./result.js";
import { held } from "./runner/held.js";
import { HOST_PHASE } from "./timeline/index.js";
import type { ToolBinding, ToolHost } from "./tools.js";
import { isObject } from "./validate.js";

export function offloadRegistration(): ToolRegistration {
  return defineTool({
    name: OFFLOAD_TOOL,
    description: OFFLOAD_DESCRIPTION,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["command", "size"],
      properties: {
        command: { type: "string", minLength: 1, description: "The shell command, run by bash at the top of the copied repository." },
        size: { type: "integer", enum: [4, 8, 16], description: "Its processors, with 4 GiB of memory each." },
        folder: { type: "string", description: "A folder in the repository to copy, relative to your folder. Default: your folder." },
        files: { type: "array", maxItems: OFFLOAD_FILES, items: { type: "string" }, description: `Files or folders to bring back, relative to the repository's top. Saved under ${OFFLOAD_DIR}/, 50 MB at most.` },
      },
    } as unknown as TSchema,
    // Never run twice: a call a crash cut off is answered as interrupted.
    replay: "unsafe",
    execute: async (args, api, context) => {
      const runner = held();
      if (!runner) return forModel(`${OFFLOAD_TOOL}: ${OFFLOAD_NOT_HERE}`, { isError: true });
      // What it waits for, a row of the run's timeline each. A row that can't be written ends nothing.
      const say = (summary: string): void => {
        void api?.commit?.(async (tx) => void (await tx.appendEntry(api.conversationId, { kind: HOST_PHASE, data: { summary, at: Date.now() } })), context)?.catch(() => undefined);
      };
      return runner.offloadCall(isObject(args) ? args : {}, api?.callId, context?.abortSignal, say);
    },
  }) as unknown as ToolRegistration;
}

/** offload bound for the run `host` serves; nothing where its runner says the run may not use it. */
export async function bindOffload(host: ToolHost): Promise<ToolBinding> {
  if ((await held()?.offloadOffered()) !== true) return { tools: [], extensions: [] };
  const registration = offloadRegistration();
  const extension = defineExtension({ name: OFFLOAD_TOOL, tools: [registration] });
  host.install(extension);
  return { tools: [registration], extensions: [extension] };
}
