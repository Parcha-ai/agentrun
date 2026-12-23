// An operator ceiling. Unknown nonempty values must never relax the restriction.
export function strictProcesses(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.AGENTRUN_PROCESS_CONFINEMENT?.trim();
  return !!value && value !== "local";
}

// ConfineChild currently knows only argv. It cannot authorize a private home, inherited
// descriptors or the invocation's proxy ports, or attest which descendants can connect.
export const CLI_UNCONFINED = "Strict process confinement requires a jail for the CLI and its descendants. This harness cannot enforce that network boundary. Use pi or a supported jailed pane.";
