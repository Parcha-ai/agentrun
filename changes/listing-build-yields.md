---
packages: @parcha/agentrun-serve
kind: fix
---
A runs listing build of a long run no longer holds the server's event loop for seconds. A working run's spend read (used by the runs list and by each listing build) rendered the run's whole journal in one go. A timeline rendering yielded only every 256 entries, however long each entry took to render. Both now yield to the event loop once they have rendered for 20 ms. The `/usage` meters read yields the same way. A list that builds a run's listing joins a build of it already under way at the same mark, and the lister's pass skips a run that a list is building, so one run is never built twice at once. While the loop was held, the store's Postgres connect and statement deadlines (4 s, 12 s) fired against a healthy database. Webhook change reads and the start's cost heal then failed, `GET /v2/runs` took 25 s, and `GET /v2/health` took 4.5 s.
