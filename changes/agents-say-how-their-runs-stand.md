---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /agents` and `GET /agents/{agent_id}` say how each agent's runs stand: in `runs`, beside `count` and `live`, how many ask a question (`asks`), wait for something else of a person's (`waiting`), are `working` or `queued`, when the newest started (`last_at`), and the one run to show (`top`: its id, title, status and what it waits for). A client that shows an agent's runs at a glance needs one read, not the runs list.
