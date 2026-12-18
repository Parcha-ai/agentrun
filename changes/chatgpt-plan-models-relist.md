---
packages: @parcha/agentrun-serve
kind: fix
---
A server signed in to ChatGPT now offers the models OpenAI added since the sign-in, with no sign-out and sign-in again. The plan's model list is read from OpenAI again at the server's next start once it is a day old, or when it was kept by an earlier version, and on a read of the sign-in while the server stays up (at most once a minute). A list that names the same models changes nothing the server offers. When OpenAI's list can't be read, the log says why (`chatgpt=models_unread` with OpenAI's status, or the failure's name such as `TimeoutError`), never the token, and the sign-in keeps the models it has.
