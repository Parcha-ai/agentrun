import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { insert, placeholderNode, type WorkflowDocument } from "@dsl/edit";
import { batchWorkflow, kybWorkflow } from "@/demo/dwf/workflows";
import { NodeForm, type NodeFormIssue, type NodeFormOptions } from "@/workflow-ui/components/NodeForm";

// A workflow node's property form over the decision-workflow demos (src/demo/dwf): each edit's document is the next one
// shown, as the editor page keeps it.
const meta: Meta = { title: "Workflow/Node form" };
export default meta;
type Story = StoryObj;

function Panel({ workflow, path, readOnly, issues, options }: { workflow: object; path: string; readOnly?: boolean; issues?: NodeFormIssue[]; options?: NodeFormOptions }) {
  const [doc, setDoc] = useState(() => structuredClone(workflow) as WorkflowDocument);
  return (
    <div className="max-w-md border bg-card p-4">
      <NodeForm doc={doc} path={path} readOnly={readOnly} issues={issues} options={options} onDoc={(next) => setDoc(next)} />
    </div>
  );
}

// What a host hands on of GET /v2/capabilities: a server with Jev and OpenRouter keys and no Parallel one.
const served: NodeFormOptions = {
  capabilities: {
    models: { fast: "anthropic/claude-haiku-5-5", default: "anthropic/claude-sonnet-5-5", strong: "anthropic/claude-opus-5-5" },
    tools: [
      { name: "web_fetch", available: true, summary: "Fetch a page.", blurb: "Reads a web page.", calls: true },
      { name: "web_search", available: true, summary: "Search the web.", blurb: "Searches the web.", calls: true },
      { name: "pdf_pages", available: true, summary: "Draw a PDF's pages.", calls: true },
      { name: "llm", available: false, reason: "Needs a model key.", summary: "Ask a model.", calls: true },
    ],
    workflows: {
      node_tools: ["web_fetch", "web_search"],
      decisions: { providers: [{ id: "jev", available: true, models: ["jev-latest", "jev-2026-10", "jev-preview"] }, { id: "parallel", available: false, reason: "Needs PARALLEL_API_KEY, or a Jev OpenRouter key." }, { id: "openrouter", available: true }] },
    },
  },
};

export const Call: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/0" /> };
export const Judge: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/2" /> };
export const JudgedRoute: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/3" /> };
export const JudgeWithCapabilities: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/2" options={served} /> };
export const CallWithCapabilities: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/0" options={served} /> };
export const MapNode: Story = { render: () => <Panel workflow={batchWorkflow} path="/root/steps/0" /> };
export const Code: Story = { render: () => <Panel workflow={batchWorkflow} path="/root/steps/0/body/steps/2" /> };
export const WithIssues: Story = {
  render: () => <Panel workflow={kybWorkflow} path="/root/steps/2" issues={[
    { path: "/root/steps/2", code: "STATE_PATH_UNPRODUCED", message: "Nothing before this node writes registry$answers." },
    { path: "/root/steps/2/state/certificate_text", code: "PLACEHOLDER_UNRESOLVED", message: "{cert.txt} names nothing in the state." },
  ]} />,
};
// A judge as the canvas's palette inserts one: its out names no schema yet, so the form offers to start its questions.
const withNewJudge = (): WorkflowDocument => {
  const doc = kybWorkflow as unknown as WorkflowDocument;
  return insert(doc, "/root", "steps", 1, placeholderNode(doc, "judge")).doc;
};
export const JudgeFromPalette: Story = { render: () => <Panel workflow={withNewJudge()} path="/root/steps/1" /> };
export const ReadOnly: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/0" readOnly /> };
