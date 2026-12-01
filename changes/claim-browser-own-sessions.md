---
packages: @parcha/agentrun-serve
kind: fix
---
An agent whose computer is a browser now reaches only its own run's sessions on the provider's account, as the tool plane's browser already does. That account is the server's Settings → Computers keys, which every owner on the server shares. Given the id of a session another run opened, the run's browser gets no CDP URL, reads it as not running and with no usage, and closing it does nothing. The provider is never asked about that id. A session counts as the run's when the run's claim made it, found it under its tag, swept it as an older claim's, or the provider lists it under the run.
That browser also opens a saved sign-in only when it is the one the runner handed the run for that vendor, with the same save setting, as the tool plane's browser does. Another agent's pointer, a forgotten pointer, or a save the run was not handed is refused before the provider makes a session; with no sign-in handed, no profile opens.
