---
packages: @parcha/agentrun-harness-codex
kind: fix
---
Codex code mode: a run whose script was still making calls when the model answered now ends on that answer, and a script the model ended stops making calls.
A script's calls run one at a time in the session's tool slot. When the model's `wait` ended a script (`terminate`), the calls it had queued still ran, one after another, for minutes, and held the next script's calls behind them; they now answer "Not run: the script that made this call had ended" without running, and the run's timeline shows each ended so. And every call a script made took the words the model had said since, so an answer the model gave while a script still ran (beside a `wait` on it, or after ending it) was kept as words of a tool call: the run ended `completed` with no `final_answer`. A script's calls now take only the words that led to the script; the model's later words stay its own, and the last of them is the run's answer.
