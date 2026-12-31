// Report only facts about the model input. A terminal receiving a redacted answer cannot
// by itself tell whether the model was given a secret.
import { personOf, personText, slow } from "./faux-model.mjs";

export default function reply(context, faux) {
  const text = personOf(context).map(personText).join("\n");
  if (text.endsWith("wait here")) return slow(faux, 60_000, "late answer");
  if (text.includes("cut-key-0123")) return faux.message("secret leaked");
  const records = text.split("<user_shell_command>").length - 1;
  const result = text.includes("[interrupted:") ? "interrupted" : text.includes("visible") ? "visible" : "missing";
  const order = text.indexOf("</user_shell_command>") < text.indexOf("report now");
  return faux.message(records + " records, " + result + ", " + (order ? "before" : "after"));
}
