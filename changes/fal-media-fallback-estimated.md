---
packages: @parcha/agentrun-serve
kind: fix
---
A fal job billed by the length of its audio whose audio could not be read (an mp4, a file off fal's media, a format the server can't time) is held at the longest its OpenAPI takes, as before, and its quote's words now start with `estimated:`, as every other worst-case hold's do. Before, they did not, so a backend charging on `POST /v2/fal/quote` took the worst case for the job's exact price: MiniMax H3 Max lip-sync at 1080P was charged $172.99 a job (900 s, to the next whole second, × 1.2 past 15 s, at $0.16 a second) where fal billed about $0.84. A job whose audio is read is priced at its own length, unchanged.
