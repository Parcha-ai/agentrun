---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
A server whose models go through a model gateway (`AGENT_MODEL_BASE_URL`) and that holds no TypeSafe key now runs Jev through that gateway's TypeSafe pass-through (`<gateway>/typesafe/v1/systemone`) on each run's own model key. Workflow judge, pick, sift, route and ask nodes and web result ranking work there with no TypeSafe key on the server or its runners.
- `TYPESAFE_API_KEY`, when set, still wins, and the OpenRouter route is unchanged.
- A run with no model key of its own, or whose key the gateway reports out of budget, fails its Jev nodes in words, and no other key is tried. A gateway's redirect is never followed.
- Capabilities report Jev as available on this route, with a note naming the gateway's TypeSafe route and the run's key.
- `createWeb`'s `decider` may be a function, asked at each call for that call's decider or none, so a Web keeps its pages and holds while its decider becomes available later.
