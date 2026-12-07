---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel, @parcha/agentrun-harness-acp
kind: fix
---
A prompt in an agy pane that the run's spend cap refuses now shows the refusal in plain words: what the run spent of its cap, what the step needs, the cap to raise to, and the command that raises it (`agentrun runs raise-cap <run> --max-cost-usd <figure>`). Before, agy showed it inside its own error frame, `⚠ agent executor error: generating and executing: Error 400, Message: {"error":…}, Status: …, Details: []`, so the cap was hard to spot. Nothing is sent or booked for the refused prompt, and once the cap is raised the person's next prompt goes out as usual. A headless agy run refused for its cap still ends in the cap's words, as before. The model proxy's refusal of any pane's request (claude, codex, pi, agy) now carries the cap's code, `spend_cap_reached`, as a headless run's does.
