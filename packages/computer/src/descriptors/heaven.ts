// Heaven's descriptor: a Linux sandbox or a Linux desktop on a Heaven Computer (a persistent KVM virtual machine with
// root), made in one pool of the key's account from our box image, which Heaven pulls by its public registry tag. Three
// keys: the account's API key, the private half of an SSH key registered on the account (every command reaches the
// Computer over Heaven's SSH gateway), and the pool the Computers are made in, whose CPUs and memory the account bought.
import { defineProvider } from "../descriptor.js";
import { LINUX_DESKTOP, SANDBOX } from "./shared.js";

export const HEAVEN = defineProvider({
	id: "heaven",
	label: "Heaven (legacy Pools)",
	keys: [
		{ name: "HEAVEN_API_KEY", option: "apiKey", required: true },
		// The contents of the private key, never a path: its public half registered on the account, or on a key limited to
		// the tag agentrun, which every Computer of this provider carries.
		{ name: "HEAVEN_SSH_KEY", option: "sshKey", required: true },
		// A pool's name or id: the Computers share its CPUs and memory, which the account buys by the pool, not by the minute.
		{ name: "HEAVEN_POOL", option: "pool", required: true },
	],
	// The account pays for the pool's size, by the hour or the month, whatever runs in it.
	metered: false,
	mounts: [],
	// All three are init's, through root in the Computer, a whole VM whose root makes network namespaces.
	network: ["none", "open", "allow"],
	// Each configuration built by its own create() options: kind linux is the provider's default.
	capabilities: [SANDBOX, { ...LINUX_DESKTOP, options: { kind: "desktop" } }],
	// No default image: every computer starts from the box image's public tag, which prepareImage() answers.
	prepareImage: true,
	load: () => import("../heaven.js"),
});
