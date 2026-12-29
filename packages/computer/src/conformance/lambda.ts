import { create, type LambdaOptions, type LambdaProvider } from "../lambda.js";
import { type Env, hostedModule, type HostedModuleOptions, keyPrint, requiredSecret } from "./module-kit.js";

export const ENV = { live: "AGENTRUN_COMPUTER_LIVE_LAMBDA", key: "COMPUTER_LAMBDA_API_KEY" } as const;

export function settingsFromEnv(env: Env = process.env) {
	return { apiKey: requiredSecret(env, ENV.key, "a Lambda Cloud API key") };
}

type Options = HostedModuleOptions & Pick<LambdaOptions, "ssh2" | "fetch" | "secrets" | "timeouts" | "daemonPath">;

export const { createProvider, createDriftedProvider, createHost, sweepScope } = hostedModule<Options, ReturnType<typeof settingsFromEnv>, LambdaProvider>({
	live: { name: ENV.live, what: "Lambda GPU instances bill until terminated", whose: "an account authorized to rent GPUs" },
	settingsFromEnv,
	create,
	host: ["ssh2", "fetch", "secrets", "timeouts"],
	run: ["daemonPath"],
	scope: ({ apiKey }) => keyPrint(apiKey),
});

export async function conformanceImage() { return "lambda-stack"; }
export const conformanceNotes = ["Use --gpu with a Lambda GPU type. Terminate the instance even after shutdown."];
