// The names of files that programs read or run on their own, a harness's instructions and settings among them.
import { facts as openCodeFacts } from "../harness-opencode/facts.js";
import { NATIVE_RUNTIME_FACTS } from "../native/runtimes.js";
import { foldedName } from "./folded.js";

// Only the pinned source may supply files that programs discover on their own. Decide from the final
// relative name at every depth, independently of how it was written or what existed at launch.
const nativeConfigNames = Object.values(NATIVE_RUNTIME_FACTS).map(runtime => runtime.binary);
const automaticConfigDirs = new Set(["git", "fish", "nvim", "zed", openCodeFacts.id, ...nativeConfigNames]);
const automaticNames = new Set([
  ".gitconfig", ".gitmodules", ".gitattributes", ".githooks", ".husky",
  ".profile", ".bash_profile", ".bash_login", ".bash_logout", ".bashrc", ".bash_aliases", ".bash_env",
  ".zshenv", ".zprofile", ".zshrc", ".zlogin", ".zlogout", ".kshrc", ".cshrc", ".login", ".envrc",
  ".mcp.json", "mcp.json", ".vscode", ".idea", ".zed", ".devcontainer", ".vimrc", ".exrc", ".nvim.lua",
  ...nativeConfigNames.map(name => `.${name}`),
  `.${openCodeFacts.id}`, `${openCodeFacts.id}.json`, `${openCodeFacts.id}.jsonc`, ".agents", ".pi", ".gemini", ".cursor", ".grok", ".muse", "copilot-instructions.md",
  "agents.md", "agents.override.md", "claude.md", "claude.local.md", "gemini.md", ".cursorrules",
]);
export function automatic(path: string): boolean {
  const parts = path.split("/").map(foldedName);
  return parts.some((part, index) => automaticNames.has(part) || part.endsWith(".code-workspace")
    || (parts[index - 1] === ".config" && automaticConfigDirs.has(part)));
}
