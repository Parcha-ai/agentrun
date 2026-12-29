# @parcha/agentrun-workflow-ui

React components that draw, edit and follow an [AgentRun](https://agentrun.ai) workflow: the workflow's graph, the
editor's text, canvas, palette and node forms, and a run's graph with each node's state. The AgentRun console renders
them, and a host app installs them to show the same views in its own pages.

## Install

```sh
npm install @parcha/agentrun-workflow-ui @parcha/agentrun-dsl react react-dom
```

- `react` and `react-dom` 18 or 19 are peers.
- `@parcha/agentrun-dsl` comes in as a dependency, at the same version. The views use its `./graph`, `./edit`,
  `./vocabulary`, `./pointer-warning` and `./system-one` entries, each of which runs in a browser.
- The entry is one ES module with its declarations. It resolves under a bundler, and under TypeScript's `NodeNext` and
  `Bundler` resolution.

## Render

```tsx
import "@parcha/agentrun-workflow-ui/styles.css";
import { WorkflowGraph } from "@parcha/agentrun-workflow-ui";
import { workflowGraph } from "@parcha/agentrun-dsl/graph";

export function Graph({ workflow }) {
  return <div className="agentrun-wf"><WorkflowGraph graph={workflowGraph(workflow)} label={workflow.name} /></div>;
}
```

The views ask nothing of a server themselves. Each request goes through a function the host passes them, so each host
reaches its own server its own way:

- `ValidateWorkflow`: the editor's check as you type (POST /v2/workflows/validate).
- `LoadRunGraph`: one read of a run's graph (GET /v2/runs/{id}/graph). `useRunGraph` repeats it while the run goes.
- `ReadRunFile`: a run file's bytes as a Blob, for an image the views draw from an object URL.
- `GraphActions`: pause and resume.

## App tools

A step may name a tool of an MCP server (`mcp:<server>/<tool>`): a call node in `tool`, an agent node in `tools`.

- Give each one the workflow names an entry in `nodeFormOptions.capabilities.tools`, with its `title` and `input_schema`,
  and its name in `workflows.node_tools`: the form shows the title, and a call gets a field for each argument.
- `nodeFormOptions.findTool` draws your own control under those fields, to find any other tool.
- `AppToolAccess` lists the tools the steps use (`workflowMcpTools(workflow)`), each with a switch. No step waits for a
  person, so save a tool switched on as `definition.tool_settings[name] = { permission: "allow" }`, and pass those
  settings to your check as `tool_settings`.

```tsx
<NodeForm doc={doc} path={path} onDoc={setDoc} options={{
  capabilities,
  findTool: ({ named, onPick }) => <FindTool taken={named} onPick={onPick} />,
}} />
<AppToolAccess tools={tools} onAllow={(name, allowed) => setAllowed(name, allowed)} />
```

## Labels and legends

`WorkflowEditor`, `NodeForm`, `AppToolAccess`, `WorkflowGraph`, `GraphLegend`, `RunGraphView`, `GraphUnavailable` and
`NodeDrawer` accept an optional `labels` prop. The exported `workflowLabels` contains the English defaults. Supply any subset, or use
`Required<WorkflowLabels>` to check a complete translation. Keep named slots such as `{count}` in translated templates.
Document values, identifiers, model responses and diagnostics from the DSL and host are displayed as supplied.

```tsx
import { WorkflowEditor, type WorkflowLabels } from "@parcha/agentrun-workflow-ui";

const labels: WorkflowLabels = { label: "Step name", advanced: "Advanced settings", done: "Complete" };

export function Editor({ text, onText }) {
  return <div className="agentrun-wf"><WorkflowEditor labels={labels} text={text} onText={onText} /></div>;
}
```

When rendering a separate `GraphLegend`, pass it the same `graph` and `marks` as `WorkflowGraph`. Without a graph it
renders nothing. The key lists colours only when more than one appears. Set `run` to show the statuses of visible
steps independently of the colour key. The editor and run view do this automatically.

## Styles

`@parcha/agentrun-workflow-ui/styles.css` holds:

- The classes the views use, built with the AgentRun console's Tailwind theme.
- The graph's rules.
- `.caps`.
- Defaults for the graph's own colours (`--wf-jev`, `--wf-parallel`, `--wf-openrouter`, `--wf-tool`, `--wf-exit`).

Every rule is scoped under `.agentrun-wf`: put that class on an element around the views. Nothing else on the page is
styled, and there is no reset of the host's elements (no Tailwind preflight). The colour defaults are the one exception:
they are set on `:root` and `.dark` at no specificity, so a host that sets the variables itself wins. A host that
sets them for its light theme sets its dark values under its own `.dark` selector too: the `.dark` defaults apply on the
`.dark` element, so they would hide values it inherits from `:root`.

A picker's open list and a dialog float above the page outside that element, at the end of the body, so they carry the
class themselves: a dialog in Headless UI's portal, and a picker's list in a `div#agentrun-wf-portal-root` the views
add to the body the first time they draw a picker. Elements under `.agentrun-wf` get Tailwind's `box-sizing:
border-box` and its border defaults, which are what the views are drawn with.

The host provides:

- The design system's tokens as CSS variables, as the AgentRun consoles define them: `--background`, `--foreground`,
  `--card`, `--muted-foreground`, `--border`, `--primary`, the radii, the control heights, the layers and durations.
- `.dark` on an ancestor for the dark theme.
- The fonts the classes name: JetBrains Mono and Schibsted Grotesk.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
