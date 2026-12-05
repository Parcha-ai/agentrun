import { describe, expect, it } from "vitest";
import { blankWorkflow, pastedWorkflow, workflowsHash } from "./workflowSection";
import { WORKFLOW_STARTER } from "./workflowStarter";

describe("the Workflows section's words", () => {
  // The server's check is the authority on a workflow (the editor asks it as it is typed); the blank is the console's
  // own starter, named as the agent.
  it("makes a blank workflow from the general starter, named as the agent", () => {
    expect(blankWorkflow("Vendor check")).toEqual({ ...WORKFLOW_STARTER, name: "Vendor check" });
    expect(blankWorkflow("  ").name).toBe("workflow");
  });

  it("reads pasted text as a workflow object, or says why it is not one", () => {
    expect(pastedWorkflow('{ "v": 2 }')).toEqual({ ok: true, workflow: { v: 2 } });
    expect(pastedWorkflow("")).toMatchObject({ ok: false });
    expect(pastedWorkflow("{ v: 2 }")).toMatchObject({ ok: false, message: expect.stringMatching(/^The workflow is not JSON: /) });
    expect(pastedWorkflow("[1]")).toMatchObject({ ok: false, message: expect.stringMatching(/JSON object/) });
  });

  it("addresses the list, a new workflow and one workflow, an agent whose id is new apart from the new workflow", () => {
    expect([workflowsHash(), workflowsHash(null), workflowsHash("kyb/check")]).toEqual(["#/workflows", "#/workflows/new", "#/workflows/kyb%2Fcheck/edit"]);
    expect(workflowsHash("new")).not.toBe(workflowsHash(null));
  });
});
