# @parcha/agentrun-workflow-ui

React components that draw, edit and follow an [AgentRun](https://agentrun.ai) workflow: the workflow's graph, the
editor's canvas, palette and node forms, and a run's graph with each node's state. The AgentRun console uses them, and a
host app installs them to show the same views inside its own pages.

This package is held: it is built and checked with the workspace but not published yet. Its components still live in
the console (`apps/console/src/workflow-ui`) and move here next. Once it is published, it will need:

- `react` and `react-dom` 18 or 19, as peers.
- `@parcha/agentrun-dsl`, at the same version, for the workflow document, its graph and its edits.
- Its stylesheet, `@parcha/agentrun-workflow-ui/styles.css`: defaults for the `--wf-*` colours and every rule scoped under
  one root class, with no reset of the host's own styles.

## License

Apache-2.0, as every AgentRun package.
