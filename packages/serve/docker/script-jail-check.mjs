// The script jail in the image as built (CI's image-custody job): with AGENTRUN_SCRIPT_JAIL=required, a codemode
// script runs through /usr/local/bin/agentrun-jail from the image's own layout, its read set resolved there. A JavaScript
// script runs in a child with no environment, under no_new_privs and a seccomp filter, leading a session of its own,
// and its tool call is answered here. A Python script answers the opt-in words where the image has no
// @pydantic/monty, and runs jailed the same way where it has. Run as the server's user under tini, as the server runs:
//
//   docker run --rm --user node --security-opt no-new-privileges -e AGENTRUN_SCRIPT_JAIL=required \
//     --entrypoint /usr/bin/tini <image> -- node /opt/agentrun/packages/serve/docker/script-jail-check.mjs
//
// It prints one JSON line per language and exits 1 on any problem, each named on stderr.
import { accessSync, constants, readFileSync, readdirSync, realpathSync } from "node:fs";

const { metaTools } = await import("../dist/runner/meta-tools.js");
const { keepWarmChild } = await import("../dist/runner/script-jail.js");
keepWarmChild(false);

const problems = [];
const tool = { name: "read_file", description: "Read a file.", inputSchema: { type: "object", properties: {} }, replay: "never", call: async () => ({ text: "read" }) };
const [codemode] = metaTools({ tools: () => [tool], granted: async () => true, codemode: true, discovery: { search: false, call: false } });

/** This process's children that are a script host, by pid. */
const hosts = () =>
  readdirSync(`/proc/${process.pid}/task`)
    .flatMap((task) => readFileSync(`/proc/${process.pid}/task/${task}/children`, "utf8").trim().split(/\s+/).filter(Boolean))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").some((arg) => arg.endsWith("/script-host.js"));
      } catch {
        return false;
      }
    })
    .map(Number);

/** Whether this user can read the Node the child runs. Where it can't, the child is not dumpable, and its environment
 *  is no one's to read, this process's included. */
const nodeReadable = (() => {
  try {
    accessSync(realpathSync(process.execPath), constants.R_OK);
    return true;
  } catch {
    return false;
  }
})();

/** What the kernel says of `pid`: no_new_privs, seccomp mode, environment names (null where it can't be read), whether it
 *  leads its session. */
function confinement(pid) {
  const status = readFileSync(`/proc/${pid}/status`, "utf8");
  const field = (name) => status.match(new RegExp(`^${name}:\\s*(\\S+)`, "m"))?.[1];
  let env = null;
  try {
    env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((pair) => pair.slice(0, pair.indexOf("=")));
  } catch (error) {
    if (error.code !== "EACCES") throw error;
  }
  return {
    noNewPrivs: field("NoNewPrivs"),
    seccomp: field("Seccomp"),
    env,
    sessionLeader: Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[3]) === pid,
  };
}

/** Runs `script` in `language`; says its answer, its calls and each host seen while a call was answered. */
async function run(language, script) {
  const calls = [];
  const seen = [];
  const nested = {
    call: async (name) => {
      calls.push(name);
      for (const pid of hosts()) seen.push(confinement(pid));
      return { text: `${name} ran`, fresh: true };
    },
    memo: async (_key, value) => value,
  };
  const answer = await codemode.call({ script, language }, { signal: new AbortController().signal, nested });
  return { language, nodeReadable, answer: { text: answer.text.slice(0, 400), isError: answer.isError === true, structured: answer.structured }, calls, seen };
}

const jailedRight = (r) =>
  r.answer.structured === "done" &&
  r.calls.join() === "read_file" &&
  r.seen.length === 1 &&
  r.seen[0].noNewPrivs === "1" &&
  r.seen[0].seccomp === "2" &&
  r.seen[0].sessionLeader === true &&
  (r.seen[0].env === null ? !nodeReadable : r.seen[0].env.length === 0);

if (process.env.AGENTRUN_SCRIPT_JAIL !== "required") problems.push(`AGENTRUN_SCRIPT_JAIL is ${JSON.stringify(process.env.AGENTRUN_SCRIPT_JAIL)}, not required`);

const js = await run("javascript", 'await tools.read_file({});\nreturn "done";');
console.log(JSON.stringify(js));
if (!jailedRight(js)) problems.push("JavaScript did not run jailed: a confined child, its one call answered, its value back");

const py = await run("python", 'await tools.read_file({})\nreturn "done"');
console.log(JSON.stringify(py));
const optIn = py.answer.isError && py.answer.text.includes("npm i @pydantic/monty@") && py.answer.text.endsWith("Nothing was run.") && py.calls.length === 0 && py.seen.length === 0;
if (!optIn && !jailedRight(py)) problems.push("Python neither answered the opt-in words with nothing run nor ran jailed");

for (const problem of problems) process.stderr.write(`script-jail-check: ${problem}\n`);
process.exit(problems.length ? 1 : 0);
