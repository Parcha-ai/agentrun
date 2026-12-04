---
packages: @parcha/agentrun-serve
kind: fix
---
A client that hangs up while it still sends a request's body is no longer a server fault. An upload (`POST /v2/files`, `PUT /v2/files/{file_id}`), a JSON request or a webhook whose connection closed mid-body used to print an `Error: aborted` stack, file a Sentry issue and try to answer 500 on the closed socket. Now the server writes no stack, files no issue and sends no answer; with request logging on, one `event=request ... closed=client` line says the client closed it. Nothing of the cut body is kept, as before: the upload's temp file is removed and a reserved file stays pending. Any other error of such a request is still a fault.
