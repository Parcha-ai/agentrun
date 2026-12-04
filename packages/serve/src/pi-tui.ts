// EXPERIMENTAL: what `agentrun pi`'s TUI (the CLI package's lib/pi-tui.mjs) draws a pane's pi session with, pi's own
// components (`P`) and its terminal UI (`T`), from the pinned pi this package runs on its runners. The CLI's one
// dependency is this package: the TUI takes pi's modules from here, at the version of the pi it draws.
export * as P from "@earendil-works/pi-coding-agent";
export * as T from "@earendil-works/pi-tui";
/** Parses a tool call's arguments as they stream, so a call being written is drawn with what it has so far. */
export { ToolCallArgumentsStream } from "@earendil-works/pi-ai";
/** The status key pi's pane extension says a session switch on: the TUI draws the session anew at it. */
export { SESSION_STATUS } from "./runner/pi-pane-extension.js";
