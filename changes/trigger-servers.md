---
packages: @parcha/agentrun-serve
kind: fix
---
With several servers on one store, a schedule saved on a server that then died is now fired by another within 30 s of its time. Before, the others learned of it only when their own timer next woke. Each server looks at the store at least every 30 s, reads only the triggers that are due, and drives at most 50 firings at once. The rest stay `due`, with no try counted, until a server has room. See [the README](packages/serve/README.md#several-servers-on-one-store-postgres).
