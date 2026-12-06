import { describe, expect, it } from "vitest";
import { pathFields, placedPaths, placeholderPaths, withPaths } from "./runInputs";

describe("placedPaths", () => {
  it("places each file at inputs/<path>, a taken name suffixed as the server does, message.md the message's", () => {
    expect(placedPaths(["a.pdf", "a.pdf", "message.md", "notes", "notes", "docs/x.txt", "docs/x.txt"])).toEqual([
      "inputs/a.pdf", "inputs/a-2.pdf", "inputs/message-2.md", "inputs/notes", "inputs/notes-2", "inputs/docs/x.txt", "inputs/docs/x-2.txt",
    ]);
  });

  it("puts a folder that meets a file's name at its next free name", () => {
    expect(placedPaths(["docs", "docs/x.txt"])).toEqual(["inputs/docs", "inputs/docs-2/x.txt"]);
  });
});

describe("pathFields", () => {
  it("names the input schema's lists of strings, a $ref followed", () => {
    const workflow = {
      input: { schemaId: "Input" },
      schemas: {
        Input: { type: "object", properties: { task: { type: "string" }, documents: { $ref: "#/definitions/Paths" }, scores: { type: "array", items: { type: "number" } }, extra: { type: ["array", "null"], items: { type: "string" } } }, definitions: { Paths: { type: "array", items: { type: "string" } } } },
      },
    };
    expect(pathFields(workflow)).toEqual(["documents", "extra"]);
  });

  it("names none for a workflow with no input schema", () => {
    expect(pathFields({})).toEqual([]);
    expect(pathFields({ input: { schemaId: "Missing" }, schemas: {} })).toEqual([]);
  });
});

describe("withPaths", () => {
  it("leaves an input that is not a JSON object as typed (null), and one already right as it was", () => {
    expect(withPaths("{", "documents", [], ["inputs/a.pdf"])).toBeNull();
    expect(withPaths("[]", "documents", [], ["inputs/a.pdf"])).toBeNull();
    const text = '{"documents":["inputs/a.pdf"]}';
    expect(withPaths(text, "documents", ["inputs/a.pdf"], ["inputs/a.pdf"])).toBe(text);
  });

  it("makes the field when the input has none, and moves nothing for no field", () => {
    expect(JSON.parse(withPaths("{}", "documents", [], ["inputs/a.pdf"])!)).toEqual({ documents: ["inputs/a.pdf"] });
    expect(withPaths("{}", "", [], ["inputs/a.pdf"])).toBe("{}");
    const empty = '{"documents": null}';
    expect(withPaths(empty, "documents", [], [])).toBe(empty);
    expect(withPaths(empty, "documents", ["inputs/a.pdf"], [])).toBe(empty);
  });
});

describe("placeholderPaths", () => {
  it("names the example's inputs/ paths in the field, and nothing a person keeps (a URL, a non-string)", () => {
    const example = JSON.stringify({ documents: ["inputs/a.pdf", "https://example.com/b.pdf", 3, "inputs/c.pdf"], as_of: "2026-10-30" });
    expect(placeholderPaths(example, "documents")).toEqual(["inputs/a.pdf", "inputs/c.pdf"]);
    expect(placeholderPaths(example, "as_of")).toEqual([]);
    expect(placeholderPaths(example, "")).toEqual([]);
    expect(placeholderPaths("[]", "documents")).toEqual([]);
    expect(placeholderPaths("{", "documents")).toEqual([]);
    expect(placeholderPaths(undefined, "documents")).toEqual([]);
  });
});
