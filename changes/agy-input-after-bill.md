---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: fix
---
Under a spend cap, an agy step that carries the last request Gemini billed for it, unchanged, is now held at that bill plus the bytes it adds, not at the bytes of its whole body. agy re-sends every earlier answer with its thought text and thought signature on each step, and the byte bound counted all of it at a token a byte. A long session's requests were held at several times what Gemini bills. On a $1 run that had spent $0.383 after six long answers, "Say just the word alive." was refused for needing $0.67. It is now sent: its input bound goes from about 110,000 tokens to about 39,000. A step whose system instruction, tools or earlier contents differ in any byte keeps its byte bound. agy's title and tool-rater requests, sent on the same model between a turn's steps, each keep their own last bill. Each request's bound is logged beside what it billed, numbers only.
