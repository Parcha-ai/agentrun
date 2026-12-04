import { describe, expect, it } from "vitest";
import { kindWithModel, ranOnWords } from "@/workflow-ui/lib/nodeModel";
import { modelLabel } from "./models";

// What a run's model node ran on, on its Timeline row, its graph card and its hover: a model on the server's ChatGPT plan
// (chatgpt/<id>) reads as the Model picker and the agent's page say it, "<id> · on your ChatGPT plan".
describe("what a node ran on", () => {
  it("a key's model as the server names it, with the tier it asked for", () => {
    expect(kindWithModel("extract", { model: "gpt-6-luna", tier: "fast" })).toBe("extract · fast · gpt-6-luna");
    expect(ranOnWords({ model: "gpt-6-luna", tier: "fast" })).toBe("ran on gpt-6-luna (the fast tier)");
    expect(kindWithModel("call", {})).toBe("call");
    expect(ranOnWords({})).toBe("");
  });
  it("a plan model says the plan", () => {
    expect(kindWithModel("extract", { model: "chatgpt/gpt-6.1-sol", tier: "fast" })).toBe("extract · fast · gpt-6.1-sol · on your ChatGPT plan");
    expect(kindWithModel("extract", { model: "chatgpt/gpt-6.1-sol" })).toBe("extract · gpt-6.1-sol · on your ChatGPT plan");
    expect(ranOnWords({ model: "chatgpt/gpt-6.1-sol", tier: "strong" })).toBe("ran on gpt-6.1-sol · on your ChatGPT plan (the strong tier)");
  });
  it("says each model as the console's model label does, the workflow views keeping their own words for it", () => {
    // Every provider the label treats apart (the plan, Ollama), a near miss of each, and a gateway's nesting, crossed with
    // ids of each shape, so a new place in either copy that the other lacks shows here.
    const providers = ["", "chatgpt", "ollama", "Chatgpt", "chatgpt-x", "ollamas", "openrouter", "openai", "openrouter/chatgpt", "chatgpt/ollama", "ollama/chatgpt"];
    const ids = ["", "x", "gpt-6.1-sol", "qwen3:8b", "a/b", "chatgpt", "ollama/"];
    const models = providers.flatMap((provider) => ids.flatMap((id) => [`${provider}/${id}`, `${provider}${id}`])).filter(Boolean);
    expect(models.length).toBeGreaterThan(100);
    for (const model of new Set(models)) {
      expect(kindWithModel("extract", { model }), model).toBe(`extract · ${modelLabel(model, null).text}`);
    }
  });
});
