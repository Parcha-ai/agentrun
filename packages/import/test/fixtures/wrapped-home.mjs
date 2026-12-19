// A small, synthetic home shared by importer tests and later console/PNG QA. It contains no real prompt, path, project,
// account or session identifier.
import { anthropicUsage, claudeAnswer, claudeFile, claudeUser, piAnswer, piFile, piMeta, piUser, writeJsonl } from "../fixtures.mjs";

export async function writeMixedHarnessWrappedHome(home) {
  await writeJsonl(claudeFile(home), [
    claudeUser({ uuid: "fixture-user", text: "Fixture request.", i: 0 }),
    claudeAnswer({ uuid: "fixture-answer", msg: "fixture-message", req: "fixture-request", usage: anthropicUsage(100, 10, 50, 5), i: 1 }),
  ]);
  await writeJsonl(piFile(home), [
    piMeta(),
    piUser("Fixture request.", 2),
    piAnswer({ input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { total: 0 } }, 3),
  ]);
  return home;
}
