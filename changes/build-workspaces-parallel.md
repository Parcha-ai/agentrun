---
packages: repo
kind: ci
---
The root build (`pnpm run build`) builds the workspaces at once instead of one after another. Each package starts as soon as every workspace package it names has built, up to one build per CPU (`--jobs <n>`). The console builds beside them, and the server, which copies the console into its dist, starts after it (`--console`). Each build's output prints whole when it ends. On 4 CPUs the console and workspaces built in 112 s instead of 168 s, which is the release verify job's build and the merge queue's.
