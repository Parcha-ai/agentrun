// A published build of this package, installed from the registry into a folder of the test's own: its CLI, for a test that
// runs a process of an earlier build beside this one's. Its install scripts do not run.
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { scratch } from "../support.mjs";

/** `version`'s dist/cli.js, once the registry's own sum for it is `integrity`; what it depends on is taken as the registry
 *  had it at `before`, so no later package is run. Tried three times: the registry is another's. */
export async function publishedCli(t, version, integrity, before) {
  const root = await scratch(t);
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, npm_config_cache: join(root, "cache"), npm_config_update_notifier: "false" };
  const npm = (...args) => promisify(execFile)("npm", args, { cwd: root, env, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
  const name = `@parcha/agentrun-serve@${version}`;
  for (let tries = 1; ; tries++) {
    try {
      const { stdout } = await npm("view", name, "dist.integrity");
      if (stdout.trim() !== integrity) throw Object.assign(new Error(`${name} is not the build this test was written with: ${stdout.trim()}`), { final: true });
      await npm("install", "--prefix", root, "--before", before, "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", name);
      return join(root, "node_modules/@parcha/agentrun-serve/dist/cli.js");
    } catch (error) {
      if (error.final || tries === 3) throw error;
    }
  }
}
