// A vendor's SDK, loaded when its provider is made. Each is pinned exactly in this package's package.json, in one of two
// places. Most are optionalDependencies: a plain `npm install` brings them and `npm install --omit=optional` leaves them
// out. An SDK whose own dependencies a consumer should not get unasked is an optional peer instead (peerDependencies,
// marked optional in peerDependenciesMeta): npm never installs it, and a consumer that uses its provider installs it
// by the step the error below names. e2b is one: it requires tar 7. The name is an argument here, never an import
// literal, so no type checker resolves an SDK's types from this package: a provider names only the slice it calls.
// test/vendor-sdks.test.mjs finds every call and holds each name to one of the two pins.
import { readFileSync } from "node:fs";

/** The code of the error vendorSdk throws when the SDK is not installed: serve's Settings shows its words alone. */
export const SDK_MISSING = "sdk_missing";

/**
 * The SDK package `name` that `vendor`'s provider calls. When it is not installed, an error with code SDK_MISSING whose
 * words name the package and the install step at this package's pin, such as "E2B needs the e2b package: npm install
 * e2b@2.63.0". "Not installed" is read from resolving `name` itself, before it loads: an installed SDK whose own import
 * fails (a file or a dependency of its own missing) throws that failure as it is, naming the module that is missing.
 */
export async function vendorSdk<T>(vendor: string, name: string): Promise<T> {
	try {
		import.meta.resolve(name);
	} catch (error) {
		if ((error as { code?: unknown } | null)?.code !== "ERR_MODULE_NOT_FOUND") throw error;
		const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { optionalDependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
		const pin = manifest.optionalDependencies?.[name] ?? manifest.peerDependencies?.[name];
		throw Object.assign(new Error(`${vendor} needs the ${name} package: npm install ${name}@${pin}`, { cause: error }), { code: SDK_MISSING });
	}
	return (await import(name)) as T;
}
