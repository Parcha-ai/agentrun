// What the timeline asks of Rex: terminals and pull requests that float over it, and links in your browser.
import { fileURLToPath } from "node:url";
import { exec } from "../board/exec.mjs";

const { BACKLOG_SESSION: session_id, BACKLOG_WORK, REX_BLOCK } = process.env;
const PANES = fileURLToPath(new URL("../panes/", import.meta.url));
const WIDE = [0.05, 0.05, 0.9, 0.89]; // left, top, width and height, as parts of the window
const LOW = [0.2, 0.5, 0.6, 0.46];

async function call(method, input) {
  const answer = await exec("rex", ["api", "call", method, JSON.stringify({ session_id, ...input })]);
  return JSON.parse(answer || "{}");
}

/** Opens a block over the timeline, or brings it back when it was put away. */
async function float(label, bounds, block) {
  const { windows } = await call("session.view");
  const window = windows.find(({ layers }) =>
    layers.some(({ blocks }) => blocks.some((block) => block.block_id === REX_BLOCK)),
  );
  const old = window.layers.find(({ kind, blocks }) => kind === "floating" && blocks[0].label === label);
  if (old) {
    await call("session.set_layer_state", { layer_id: old.layer_id, state: "normal", focus: true });
    return;
  }
  const layout = { block: { label, ...block } };
  await call("session.new_layer", { window_id: window.window_id, bounds, focus: true, layout });
}

function terminal(script, ...args) {
  const command = [process.execPath, PANES + script, ...args];
  return {
    flavor: "com.superlogical.terminal.shell",
    options: { command, shell: "none", env: { BACKLOG_WORK } },
  };
}

export const openAgent = ({ id, title }) => float(`#${id} ${title}`, WIDE, terminal("agent.mjs", id));

export const openLead = () => float("Main agent", LOW, terminal("lead.mjs"));

export function openPull(ticket) {
  const options = { session: session_id, ticket };
  return float(`Pull request for #${ticket}`, WIDE, { flavor: "dev.agentrun.pull", options });
}

export const openLink = (url) => exec("rex", ["open", url]);
