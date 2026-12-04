---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, repo
kind: fix
---
A run whose final answer was cut at the output its spend cap left it now says so in structure. It still fails `run_failed` in the cap's words, which name the cap that lets it finish, and its error now carries `details.reason: "cap_cut"` (openapi `outputlimit/2`). A host can tell a cap's cut from any other failure without reading words. The reason comes from the answer's stop, never from its words.
- pi runs now read their cap's cut too. Before, a pi run whose request the cap limited, and whose answer stopped at that length, read `completed` with `result.cut` `output_limit`, as if the model's own limit had cut it. It now fails as a Claude Agents or Codex run cut by its cap does.
- A capped run whose request the cap left at the output it asked, cut there, is the model's own limit and ends `completed` with `result.cut`, as before.
