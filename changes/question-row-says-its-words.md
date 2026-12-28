---
packages: @parcha/agentrun-serve
kind: fix
---
The row of a question with choices says the question. When an agent asks a question using the `questions` list instead of a plain `question` string, the call's timeline row summary now includes each question's own words (`"Asked you: <question>"` for one question, `"Asked you: 1. … 2. …"` in order for several), without choice labels, descriptions, previews, or headers, and redacts held values before clipping the summary length.
