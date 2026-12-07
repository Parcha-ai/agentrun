import { handedSecret, SECRET_NAMES } from '../secrets.js';

/** The held secrets a local CLI signs in with on its own (Claude Code: an Anthropic key or token; Codex: an OpenAI key):
 *  the person's own, set where they started serve, and the one way a CLI that is not signed in otherwise runs. */
export const NATIVE_CLI_SIGN_IN_KEYS:readonly string[]=['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','OPENAI_API_KEY'];

/** The environment a local CLI on the source machine runs with (its session, its discovery, a source's capture): the
 *  person's environment as serve's process has it, less every secret the launcher holds (SECRET_NAMES: tool keys,
 *  computer keys, other providers' keys, AgentRun's own) and every AGENTRUN_ setting, with only the CLIs' own sign-in keys
 *  (NATIVE_CLI_SIGN_IN_KEYS) handed back. Managed adapters continue to receive their isolated per-run environment. */
export function nativeEnvironment():NodeJS.ProcessEnv{
 const env={...process.env};
 for(const name of SECRET_NAMES)delete env[name];
 for(const name of Object.keys(env))if(name.startsWith('AGENTRUN_'))delete env[name];
 for(const name of NATIVE_CLI_SIGN_IN_KEYS){const value=handedSecret(name);if(value!==undefined)env[name]=value;}
 return env;
}
