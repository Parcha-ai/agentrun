// @parcha/agentrun-workflow-ui: the AgentRun console's workflow views, for a host app to render. Every request they make
// goes through a function the host passes (./client.ts), and their styles are @parcha/agentrun-workflow-ui/styles.css.

// What the views ask of a server: the host's functions for each request.
export type { GraphActions, LoadRunGraph, ReadRunFile, ValidateWorkflow, WorkflowCheck } from "./client";
// A workflow's graph, drawn from its document.
export { GraphLegend, WorkflowGraph } from "./components/WorkflowGraph";
// A run's live graph, the read that keeps it current, and the node drawer it opens.
export { GraphUnavailable, isPermanent, RunGraphView, useRunGraph } from "./components/RunGraphView";
export { NodeDrawer } from "./components/NodeDrawer";
// The editor: the document's text and canvas, and one node's property form.
export { WorkflowEditor } from "./components/WorkflowEditor";
// The app tools a workflow's steps use, each allowed to run without asking or not.
export { AppToolAccess, type AppTool } from "./components/AppToolAccess";
export { NodeForm, type NodeFormIssue, type NodeFormOptions, type NodeFormProps } from "./components/NodeForm";
// A run's graph as the server reads it (GET /v2/runs/{id}/graph), and the words and numbers a host shows beside it.
export { costOf, elapsed, headerStatus, isFinal, metaOf, usd } from "./lib/runGraph";
export type { Answer, Decision, Effect, NodeRun, NodeRunStatus, Question, RunGraph, RunItem } from "./lib/runGraph";
export { drawnNodeCount, nodesWord, type GraphMarks } from "./lib/wfGraph";
export { agentKindWords, isDecisionWorkflow, workflowShape } from "./lib/workflowDoc";
export { kindWithModel, ranOnWords } from "./lib/nodeModel";
export { mcpCallTool, workflowMcpTools } from "./lib/mcpTool";
export { httpHref } from "./lib/safeUrl";
export { workflowLabels, type WorkflowLabels } from "./labels";
