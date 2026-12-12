---
packages: @parcha/agentrun-serve
kind: fix
---
A runner's held redactor now derives the needles of the values it holds once, and again only when a new value is held, instead of once for every text it cuts.
It handed the matcher a new array of its held values per text, and the matcher keeps its derived needles per array (each value's path spellings, base64 at three alignments, percent forms, folded identifiers), so every text paid for all of them again. A run's end cuts each of its records, and on staging that held the runner's event loop for 1.5-3.3 s with one or two runs active (`runner_stall_profile`: derivedOf < foldsHeld < inPieces < redactedAnswer < cut). With ten keys and a private key held, a short row now costs about 0.07 ms to cut, down from about 1.2 ms. What is cut is unchanged: a value held later is derived and cut from the next text on.
