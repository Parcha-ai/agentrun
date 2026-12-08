---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /v2/runs/{run_id}/computer/call` on a run in a process of its own now answers a computer's bytes whole. Before, any base64 field longer than 8,192 characters (a screen shot of about 6 KB or more, a larger `files.read` or `screen.read`, long `exec.run` output) came back as the string `[redacted]`, and the MCP tool `computers_call` handed that on as an image no client could read. The runner still cuts every secret it holds from the answer: where it stands, in every form (as written, JSON-escaped, base64 at each offset, hex, percent-encoded), and the whole field where one shows only decoded. That decoded read now finds a held value of 8 to 15 characters inside binary bytes too (its base64 between unprintable bytes in a file was read past), in computer call answers and in a run's model requests alike.
