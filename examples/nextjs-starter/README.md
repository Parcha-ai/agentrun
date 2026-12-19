# Watch a workflow run in a Next.js app

A Next.js route runs an AgentRun workflow on the server and streams each step to the page as it starts and finishes: what the search returned, which passages Jev kept and with what probability, and whether the workflow answered or stopped.

```text
Page ──POST /api/run──▶ route.ts ──runTypedWorkflow──▶ search → screen-evidence → missing-evidence
  ▲                         │
  └──── one JSON line per step (NDJSON) ◀── onEvent
```

The workflow is the one in [`examples/starter`](../starter/README.md). Its search results are fictional and its Jev answers scripted, so the app needs no agent, API key or model access. It shows the wiring, not the quality of real Jev decisions.

## Install outside the checkout

Requires Node 24.22.3+ and npm. From the AgentRun repository root:

```sh
cp -R examples/nextjs-starter ../my-agentrun-app
cd ../my-agentrun-app
npm install --ignore-scripts
npm test
npm run dev
```

Open http://localhost:3000 and press **Run workflow**. The three steps appear one by one (the scripted adapters wait 600 ms each so you can watch), and the page ends with two retained passages.

- Tick **Simulate missing evidence** and run again. Every passage scores 0.05, `missing-evidence` escalates, and the page shows **Needs research** instead of an answer.
- Change the question and run again. The offline search only covers the supplied question, so the `search` step fails and the page shows its error. Your own search tool removes this limit.

`npm run build && npm start` serves the production build. The tests cover the step stream for an answer, an escalation and a failed tool call, and the route's response and input check. They call the route handler directly, so they need no server.

## How it fits together

- `lib/workflow.ts` defines the workflow: a `call` to a search tool, a `sift` that keeps passages that answer the question, and an `escalate` when none survive.
- `lib/offline.ts` supplies the fictional search results and fixed Jev answers.
- `lib/run.ts` runs the workflow with an `onEvent` callback and turns the interpreter's events (`node.start`, `node.end`, `judge.answered`, `escalate.evaluated`) into one message per step. It wraps `runEffect` to show what each tool call returned.
- `app/api/run/route.ts` validates the request and streams those messages as newline-delimited JSON. It passes the request's `signal` to the workflow, so closing the page cancels the run.
- `app/page.tsx` reads the stream and renders each step.

`next.config.ts` lists the AgentRun packages in `serverExternalPackages`, so the route loads them from `node_modules` at run time instead of bundling them. The route sets `runtime = 'nodejs'`; the interpreter does not run on the Edge runtime.

## Connect real evidence

In `app/api/run/route.ts`, replace `offlineAdapters()` with your own adapters:

- `runEffect`: your search implementation, returning `{ sources: [{ id, text }] }`.
- `runJudge`: `createJevRunner()` from `@parcha/agentrun-jev`, with `TYPESAFE_API_KEY` set on the server. Never send the key to the browser.

The route runs the whole workflow inside one request. A run that takes longer than your host allows for a request belongs in a background job or the AgentRun server (`packages/serve`), with the page reading its events instead.

To show your own workflow, replace `evidenceWorkflow` in `lib/run.ts`. Steps with no result renderer in `app/page.tsx` show their result as JSON.
