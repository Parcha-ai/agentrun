// The process's side of the compiled code its runner hands it (run-compiled.ts), alone in its module: it loads before
// any other of a run's process (run-child-oom.ts), so it imports nothing of this package's.
import { enableCompileCache } from "node:module";

/** The folder of links a run's process reads its compiled code through: set by its runner alone, for each start. */
export const RUN_COMPILED_ENV = "AGENTRUN_RUN_COMPILED";

/** Takes the folder off `env` (nothing the run starts inherits it) and has Node read compiled code there from now on. A
 *  folder Node can't use changes nothing: the modules are compiled. */
export function takeCompiled(env: NodeJS.ProcessEnv = process.env, enable: (folder: string) => unknown = enableCompileCache): void {
  const folder = env[RUN_COMPILED_ENV];
  delete env[RUN_COMPILED_ENV];
  if (!folder) return;
  try {
    enable(folder);
  } catch {}
}
