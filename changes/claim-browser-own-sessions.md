---
packages: @parcha/agentrun-serve
kind: fix
---
An agent whose computer is a browser now reaches only its own run's sessions on the provider's account, as the tool plane's browser already does. That account is the server's Settings → Computers keys, which every owner on the server shares. Given the id of a session another run opened, the run's browser gets no CDP URL, reads it as not running and with no usage, and closing it does nothing. The provider is never asked about that id. A session counts as the run's when the run's claim made it, found it under its tag, swept it as an older claim's, or the provider lists it under the run.
