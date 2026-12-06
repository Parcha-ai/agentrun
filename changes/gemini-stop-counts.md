---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A stopped agy request (a person's Esc, a stop) now counts the content it streamed: its parts' text, thought summaries and function calls. Before, it counted every byte of Gemini's stream, whose frames carry the candidate, usage and model fields around each piece of text, many times the text's own bytes. A long answer stopped part way could then count past its hold, and on a capped run it was booked at its whole hold, "at most" that figure, and stayed so after the run ended. It also counts the thinking it was not shown: its thinking budget, else its output bound, at most `GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST` (1,000 tokens a second) for the time it was open. That is about six times the fastest published speed for Gemini 4 Neon: Artificial Analysis measures 85 to 97 a second by thinking level, and the highest any source reports is 151. Before, that thinking counted as none.
