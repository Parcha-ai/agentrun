import type { Config } from "tailwindcss";
import preset from "../../packages/workflow-ui/src/styles/tailwind-preset.mjs";

// The AgentRun look as Tailwind names: its theme, dark mode and variants are the workflow views' preset
// (packages/workflow-ui/src/styles/tailwind-preset.mjs), which the package's own stylesheet is built with too.

export default {
  ...preset,
  content: ["./index.html", "./share.html", "./src/**/*.{ts,tsx}", "../../packages/workflow-ui/src/**/*.{ts,tsx}"],
} satisfies Config;
