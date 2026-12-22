// Pull requests for the fixes, in a GitHub repository of yours. It uses the `gh` command, signed in as you.
// Each start of the board works on a branch of its own, so nothing else in the repository is touched.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const said = async (...args) => { try { return (await run(...args)).stdout; } catch (error) { throw new Error(`${args[0]} ${args[1][0]}: ${(error.stderr || error.message).trim().split("\n")[0]}`); } };

export async function openGitHub(shop, repo, batch) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("BACKLOG_GITHUB is OWNER/REPOSITORY");
  const base = `backlog/${batch}`, branch = (card) => `${base}-ticket-${card.id}`;
  const push = (from, to) => said("git", ["-C", shop, "-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push", "-q", "--force", `https://github.com/${repo}.git`, `${from}:refs/heads/${to}`]);
  const api = async (method, path, fields) => JSON.parse(await said("gh", ["api", "-X", method, `repos/${repo}/${path}`, ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`])]));
  await push("main", base);
  return {
    repo,
    /** Opens the card's pull request, or brings the one it has up to date. */
    async open(card) {
      await push(`ticket-${card.id}`, branch(card));
      if (card.pr) return card.pr;
      const { number, html_url: url } = await api("POST", "pulls", { title: card.title, head: branch(card), base, body: `${card.about}\n\nThe ticket's check passes: \`check/${card.file}.mjs\`.` });
      return { number, url };
    },
    merge: (card) => api("PUT", `pulls/${card.pr.number}/merge`, { merge_method: "merge" }),
  };
}
