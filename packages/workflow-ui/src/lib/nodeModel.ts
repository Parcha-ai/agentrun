import { format, workflowLabels } from "../labels";
// The model a model node ran on, as the views say it: a workflow run's node on its graph card and in its details, and a
// learned workflow's node on a console's Timeline row. The server names the model the run's route sent the node to, and
// the tier the node asked for (`fast`, `strong`) when it named one; a call node has neither.

/** What a node ran on, as the server sends it beside its state. */
export type RanOn = { model?: string; tier?: string };

// A model on the server's ChatGPT plan (`chatgpt/<id>`) and one on the machine's Ollama (`ollama/<tag>`) read with
// where they ran, as a console's model picker says them: "gpt-6.1-sol · on your ChatGPT plan", "qwen3:8b · local (Ollama)".
export const PLACES = [["chatgpt", "on your ChatGPT plan"], ["ollama", "local (Ollama)"]] as const;

/** The model as the server names it, or a plan's or a local model in the words of where it ran. No routing prefix is
 *  taken off here. */
const named = (model: string, words: typeof workflowLabels): string => {
  for (const [provider] of PLACES) if (model.startsWith(`${provider}/`) && model.length > provider.length + 1) return `${model.slice(provider.length + 1)} · ${provider === "chatgpt" ? words.chatPlan : words.ollama}`;
  return model;
};

/** A node's kind with what it ran on: "extract · fast · gpt-6-luna", "extract · gpt-6-1-terra", or its kind alone. */
export const kindWithModel = (kind: string, ran?: RanOn, words = workflowLabels): string => [kind, ran?.model ? ran.tier : undefined, ran?.model ? named(ran.model, words) : undefined].filter(Boolean).join(" · ");

/** The same, for a hover: "ran on gpt-6-luna (the fast tier)", "ran on gpt-6-1-terra"; nothing for a node with no model. */
export const ranOnWords = (ran?: RanOn, words = workflowLabels): string => (ran?.model ? [format(words.ranOn, { model: named(ran.model, words) }), ran.tier && format(words.modelTier, { tier: ran.tier })].filter(Boolean).join(" ") : "");
