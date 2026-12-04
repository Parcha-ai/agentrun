import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import type { WorkflowDocument } from "@dsl/edit";
import { batchWorkflow, kybWorkflow } from "@/demo/dwf/workflows";
import { NodeForm, type NodeFormIssue } from "@/workflow-ui/components/NodeForm";

// A workflow node's property form over the decision-workflow demos (src/demo/dwf): each edit's document is the next one
// shown, as the editor page keeps it.
const meta: Meta = { title: "Workflow/Node form" };
export default meta;
type Story = StoryObj;

function Panel({ workflow, path, readOnly, issues }: { workflow: object; path: string; readOnly?: boolean; issues?: NodeFormIssue[] }) {
  const [doc, setDoc] = useState(() => structuredClone(workflow) as WorkflowDocument);
  return (
    <div className="max-w-md border bg-card p-4">
      <NodeForm doc={doc} path={path} readOnly={readOnly} issues={issues} onDoc={(next) => setDoc(next)} />
    </div>
  );
}

export const Call: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/0" /> };
export const Judge: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/2" /> };
export const JudgedRoute: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/3" /> };
export const MapNode: Story = { render: () => <Panel workflow={batchWorkflow} path="/root/steps/0" /> };
export const Code: Story = { render: () => <Panel workflow={batchWorkflow} path="/root/steps/0/body/steps/2" /> };
export const WithIssues: Story = {
  render: () => <Panel workflow={kybWorkflow} path="/root/steps/2" issues={[
    { path: "/root/steps/2", code: "STATE_PATH_UNPRODUCED", message: "Nothing before this node writes registry$answers." },
    { path: "/root/steps/2/state/certificate_text", code: "PLACEHOLDER_UNRESOLVED", message: "{cert.txt} names nothing in the state." },
  ]} />,
};
export const ReadOnly: Story = { render: () => <Panel workflow={kybWorkflow} path="/root/steps/0" readOnly /> };
