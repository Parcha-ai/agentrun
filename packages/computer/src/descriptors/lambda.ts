import { defineProvider } from "../descriptor.js";
import { SANDBOX } from "./shared.js";

// Published on-demand sizes and cents per GPU-hour (https://lambda.ai/pricing).
// A route uses the list price of a whole instance. Launch checks the live catalog.
function shape(type: string, count: number, cpus: number, memoryGb: number, cents: number) {
	return { type, count, cpus, memoryGb, usdPerHour: count * cents / 100 };
}

export const LAMBDA_SHAPES = [
	shape("A10", 1, 30, 226, 129),
	shape("GH200", 1, 64, 432, 259),
	shape("H100", 1, 26, 225, 379),
	shape("H100-PCIe", 1, 26, 225, 379),
	shape("H100-SXM", 1, 26, 225, 489),
	shape("A100", 1, 30, 220, 199),
	shape("A6000", 1, 14, 100, 109),
	shape("RTX6000", 1, 14, 46, 69),
	shape("B200", 1, 26, 360, 799),
	shape("B300", 8, 208, 2900, 950),
	shape("A100-80GB", 8, 240, 1800, 319),
	shape("A100", 8, 124, 1800, 199),
	shape("V100", 8, 88, 448, 79),
	...[2, 4, 8].flatMap((n, i) => [
		shape("H100", n, n * 26, n * 225, 479 - i * 10),
		shape("H100-SXM", n, n * 26, n * 225, 479 - i * 10),
		shape("B200", n, n * 26, n === 8 ? 2900 : n * 360, 789 - i * 10),
	]),
	...[2, 4].flatMap((n) => [shape("A6000", n, n * 14, n * 100, 109), shape("A100", n, n * 30, n * 225, 199)]),
];

export const LAMBDA = defineProvider({
	id: "lambda",
	availability: "gpu",
	label: "Lambda Cloud",
	keys: [{ name: "LAMBDA_API_KEY", option: "apiKey", required: true }],
	secrets: { option: "secrets" },
	metered: true,
	sized: true,
	gpuShapes: LAMBDA_SHAPES,
	gpuAliases: [{ type: "H100", variants: ["H100-SXM", "H100-PCIe"] }],
	billing: "per hour, from launch",
	startMs: 1_800_000,
	mounts: [],
	network: ["none", "open", "allow"],
	capabilities: [{ ...SANDBOX, isolation: "vm", gpu: { types: [...new Set(LAMBDA_SHAPES.map((s) => s.type))], max: 8 } }],
	defaultImage: { sandbox: "lambda-stack" },
	ports: "provider_token",
	load: () => import("../lambda.js"),
});
