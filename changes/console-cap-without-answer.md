---
packages: @parcha/agentrun-serve
kind: fix
---
The console's Report tab now says when a run stopped for its spend cap before it answered, with the cap and what was spent: "This run stopped for its $0.50 spend cap before it answered, having spent $0.48." Before, such a run (`stopped_for` `budget`, no answer) read like a finished one with an empty report. An estimated cost is said as "about", and a figure the server does not send is left out of the sentence. Runs with an answer, and runs without that mark, read as before.
