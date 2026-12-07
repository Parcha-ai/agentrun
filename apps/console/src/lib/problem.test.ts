import { describe, expect, it } from "vitest";
import { ClientError } from "./client";
import { problem } from "./problem";

describe("problem", () => {
  it("explains a stale revision and asks the reader to reload", () => {
    const error = new ClientError(412, "precondition_failed", "The revision has changed.", false, "request-1");

    expect(problem(error, "the notes")).toEqual({
      title: "The notes could not be read.",
      why: "Someone, or a run, changed it first.",
      next: "Reload to see it as it is now.",
      said: "The revision has changed.",
      code: "precondition_failed · request-1",
    });
  });

  it("shows the first field message with the error code and request ID", () => {
    const error = new ClientError(422, "invalid_request", "The request is invalid.", false, "request-2");
    error.fields = [
      { field: "name", reason: "missing", message: "Enter a name." },
      { field: "effort", reason: "invalid", message: "Choose an effort." },
    ];

    expect(problem(error, "the agent")).toMatchObject({
      said: "Enter a name.",
      code: "invalid_request · request-2",
    });
  });

  it("uses the server message when there are no field messages", () => {
    const error = new ClientError(422, "invalid_request", "The request is invalid.");
    error.fields = [];

    expect(problem(error, "the agent").said).toBe("The request is invalid.");
  });
});
