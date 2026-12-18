import type { LlmNode, Workflow, WorkflowNode } from "./workflow.js";

type RouteBodies = (node: WorkflowNode) => WorkflowNode[];

export function containsReportNode(node: WorkflowNode | undefined, routeBodies: RouteBodies): boolean {
  if (!node || typeof node !== "object") return false;
  if (node.node === "report" || node.node === "artifact") return true;
  if (node.node === "chain") return (node.steps || []).some((child) => containsReportNode(child, routeBodies));
  if (node.node === "parallel") return (node.branches || []).some((child) => containsReportNode(child, routeBodies));
  if (node.node === "map" || node.node === "loop") return containsReportNode(node.body, routeBodies);
  if (node.node === "route") return routeBodies(node).some((child) => containsReportNode(child, routeBodies));
  return false;
}

export function checkTerminalRendering(
  workflow: Workflow,
  routeBodies: RouteBodies,
  pointerKey: (name: string) => string,
  fail: (code: "STRUCTURE_INVALID", path: string, message: string) => void,
): void {
  {
    const countReports = (node: WorkflowNode | undefined): number => {
      if (!node || typeof node !== "object") return 0;
      if (node.node === "report" || node.node === "artifact") return 1;
      if (node.node === "chain") return (node.steps || []).reduce((n, s) => n + countReports(s), 0);
      if (node.node === "parallel") return (node.branches || []).reduce((n, b) => n + countReports(b), 0);
      if (node.node === "map" || node.node === "loop") return countReports(node.body);
      if (node.node === "route") return routeBodies(node).reduce((n, b) => n + countReports(b), 0);
      return 0;
    };
    const total = countReports(workflow?.root);
    if (total > 1) fail("STRUCTURE_INVALID", "/root", `root: at most ONE terminal node (report or artifact) — a second rendering overwrites the first at its fixed state key`);
    else if (total === 1) {
      const rootSteps = workflow?.root?.node === "chain" ? (workflow.root as Extract<WorkflowNode, { node: "chain" }>).steps || [] : [workflow?.root as WorkflowNode];
      const lastStep = rootSteps[rootSteps.length - 1];
      if (!lastStep || ((lastStep as WorkflowNode).node !== "report" && (lastStep as WorkflowNode).node !== "artifact")) {
        fail("STRUCTURE_INVALID", "/root", `root: the terminal node (report or artifact) must be the LAST step of the root chain — rendered earlier it ships a record that later nodes still change`);
      }
    }
  }
  {
    // Each placement with its pointer: one node object a TypeScript author placed twice is two nodes of the document.
    const llmNodes: { node: LlmNode; ptr: string }[] = [];
    const collect = (node: WorkflowNode, ptr: string): void => {
      if (!node || typeof node !== "object") return;
      if (node.node === "agent" || node.node === "decide" || node.node === "extract" || node.node === "report") llmNodes.push({ node, ptr });
      if (node.node === "chain") (node.steps || []).forEach((step, i) => collect(step, `${ptr}/steps/${i}`));
      if (node.node === "parallel") (node.branches || []).forEach((branch, i) => collect(branch, `${ptr}/branches/${i}`));
      if (node.node === "map" || node.node === "loop") collect(node.body, `${ptr}/body`);
      if (node.node === "route") for (const [name, branch] of Object.entries(node.branches || {})) if (branch?.body) collect(branch.body, `${ptr}/branches/${pointerKey(name)}/body`);
    };
    collect(workflow?.root, "/root");
    if (llmNodes.some(({ node }) => node.node === "report")) {
      for (const { node, ptr } of llmNodes) {
        if (node.node === "report" || node.node === "agent") continue;
        const properties = ((Object.hasOwn(workflow.schemas, node.out) ? workflow.schemas[node.out] : undefined) as { properties?: Record<string, unknown> } | undefined)?.properties;
        if (properties && Object.prototype.hasOwnProperty.call(properties, "report_markdown")) {
          const name = node.label?.trim() ? ` (${node.label})` : "";
          const schema = node.out?.trim() ? `schema "${node.out}"` : "the output schema";
          fail("STRUCTURE_INVALID", ptr, `root${name}: ${node.node === "extract" ? "an extract" : "a decide"} node must not emit report_markdown — the report node owns the report; drop the field from ${schema}`);
        }
      }
    }
  }
}

/** Advice the validator gives without refusing: a shape that runs and costs more than it needs to. A map with no
 *  `resultPath` whose body writes no `as` returns each item's whole state, which holds the list the map ran over: the
 *  map's result, and every state after it, grow with the square of its items. */
export function workflowWarnings(workflow: Workflow): string[] {
  const warnings: string[] = [];
  // Warnings are given for a document the validator refuses too, so a field may be missing or of the wrong kind.
  const list = (value: unknown): WorkflowNode[] => (Array.isArray(value) ? value : []);
  const visit = (node: WorkflowNode | undefined): void => {
    if (!node || typeof node !== "object") return;
    switch (node.node) {
      case "chain": list(node.steps).forEach(visit); break;
      case "parallel": list(node.branches).forEach(visit); break;
      case "map":
        if (node.resultPath === undefined && node.body && typeof node.body === "object" && !(node.body as { as?: unknown }).as) {
          const name = typeof node.label === "string" && node.label.trim() ? `map "${node.label}"` : "map";
          const items = typeof node.itemsPath === "string" && node.itemsPath.trim() ? node.itemsPath : "the mapped list";
          warnings.push(`${name}: each item's result is its whole state, including ${items}; set resultPath (or an as in the body) for a large map`);
        }
        visit(node.body); break;
      case "loop": visit(node.body); break;
      case "route": if (node.branches && typeof node.branches === "object") Object.values(node.branches).forEach((branch) => visit(branch?.body)); break;
      case "workflow": visit(node.workflow?.root); break;
      default: break;
    }
  };
  visit(workflow.root);
  return warnings;
}
