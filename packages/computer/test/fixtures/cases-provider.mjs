// A provider module with cases of its own: it exports createProvider() and cases, which the conformance CLI runs beside
// the suite's (an Archil sandbox's pause and resume are such cases). The fake from ../fake-computer.mjs.
import { fakeComputers } from "../fake-computer.mjs";

export function createProvider() {
	return fakeComputers({ id: "cases-module" }).provider;
}

export const cases = [
	{
		id: "module.own-case",
		level: "full",
		group: "provider",
		needs: [],
		computer: "none",
		run: async (t) => t.observe("the module's own case ran"),
	},
];
