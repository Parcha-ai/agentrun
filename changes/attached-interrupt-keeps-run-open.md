---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
An attached TUI's Esc (its client's `turn/interrupt`) now reads as the end of the turn alone. While its runner held the run for its attached clients, the run read `input_required` (idle), the read of a run waiting for a person's message, and a host that ends runs waiting for input it can't give cancelled it seconds after the Esc. It now reads `working` (idle) between turns, as after a completed turn, until the run actually ends. A run whose interrupted turn no runner holds still reads `input_required`, and a cap pause still reads waiting.
- Codex's attached clients are now told a turn ended (`turn/completed`) when the session's drive goes down mid-turn, so a TUI never waits on a turn no one will end: failed, with its error, when a halt failed the turn (the provider's content filter or final error), and interrupted otherwise, as on an Esc.
- A Codex session whose turn is stopped (an Esc, a person's stop) now keeps what Codex wrote of its thread since the last read of it (every 2 s), bounded, before the session lets it go. An Esc in a thread's first seconds no longer leaves it with nothing kept, so the next message continues the same thread instead of starting a new one.
