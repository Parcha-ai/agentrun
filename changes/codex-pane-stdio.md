---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (a Codex pane): the session's `codex app-server` listens on nothing. It speaks JSON-RPC on its stdin and stdout (`--listen stdio://`), so it can run in a pane's jail, which refuses a listening socket. The session's front checks the session's token itself (a caller with any other bearer is refused 401 before a WebSocket opens), and every TUI it lets in shares app-server's one connection, each screened the same way first.
- Several TUIs attach to one pane at once, as before. Each request is answered to the TUI that asked it, under its own id. A thread's turn and item events go to the TUIs that started, resumed or forked it. app-server's broadcasts (a thread started, its status, name or archive changed, an account or skills change) go to every TUI. A thread Codex starts by itself (a sub-agent) is every TUI's.
- The session's initialize is sent once, with the capabilities Codex's own TUI asks for. A TUI's initialize is answered with app-server's answer and changes nothing.
- A request of app-server's (an approval, a question, an elicitation, a permission) goes to exactly one TUI: the one on its thread that was used last. Only that TUI's answer goes on, once. When that TUI goes, or leaves the thread, the request goes to the next TUI on the thread. With none, it waits up to 10 minutes for a TUI that resumes the thread, and is then refused, which Codex takes as a decline. A request that names no thread (a ChatGPT token refresh) is refused at once.
- A TUI's quit or a dropped connection no longer reaches app-server: its threads stay loaded while another TUI watches them, and are let go to app-server once none does. app-server's exit closes every TUI's connection with code 1011 and the reason.
- app-server's stdout is read as its protocol alone, its stderr as its log. A line that is no JSON-RPC message is logged and dropped, never thrown on.
