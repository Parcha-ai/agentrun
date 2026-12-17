// The box image as the release publishes it (release.yml's box job): box/Dockerfile built for amd64 and pushed, public,
// as ghcr.io/parcha-ai/agentrun-box:<recipe hash>. The hash is box/recipe.mjs's, read from the box/ folder this package
// ships, so a server names the image its own release published. A provider whose computers start from it (Agent37
// registers it in the owner's workspace, Modal pulls it) asks for it by this name; E2B starts from the public template
// the release builds from it (boxE2bTemplate). The dev box image (box/dev/Dockerfile), built FROM it with a coding
// agent's compilers, runtimes and databases, is published beside it by release.yml's box-dev job, and a provider that
// offers it (Archil) starts a computer from it when the agent's setting names image "dev" (boxDevImageRef).
import { devRecipeHash, recipeHash } from "../box/recipe.mjs";
import type { ProviderEntry } from "./kinds.js";

/** Where the release publishes the box image. */
export const BOX_IMAGE_REPOSITORY = "ghcr.io/parcha-ai/agentrun-box";

let hash: string | undefined;

/** The box recipe's hash, 12 hex, read once from this package's box/ folder. */
export function boxRecipeHash(): string {
	hash ??= recipeHash();
	return hash;
}

/** The published box image this package's recipe names: ghcr.io/parcha-ai/agentrun-box:<recipe hash>. */
export const boxImageRef = (): string => `${BOX_IMAGE_REPOSITORY}:${boxRecipeHash()}`;

/** Where the release publishes the dev box image (box/dev/Dockerfile, built FROM the box image): release.yml's box-dev job. */
export const BOX_DEV_IMAGE_REPOSITORY = "ghcr.io/parcha-ai/agentrun-box-dev";

/** The name an agent's computer setting asks for the dev box image by (`image: "dev"`), where a provider offers it. */
export const BOX_DEV_IMAGE = "dev";

let devHash: string | undefined;

/** The dev box recipe's hash, 12 hex, read once from this package's box/ folder (box/recipe.mjs devRecipeHash). */
export function boxDevRecipeHash(): string {
	devHash ??= devRecipeHash();
	return devHash;
}

/** The published dev box image this package's recipe names: ghcr.io/parcha-ai/agentrun-box-dev:<dev recipe hash>. */
export const boxDevImageRef = (): string => `${BOX_DEV_IMAGE_REPOSITORY}:${boxDevRecipeHash()}`;

/** Apply the operator's image to a provider. Only this release's exact box image has the descriptor's fixed size. */
export function withConfiguredImage(entry: ProviderEntry, namedImage: string): ProviderEntry {
	const box = entry.boxImageSize;
	if (box === undefined || namedImage !== `${box.imagePrefix}${boxRecipeHash()}`) return { ...entry, namedImage };
	const { kind, size } = box;
	return {
		...entry,
		namedImage,
		sizes: { ...entry.sizes, [kind]: { ...entry.sizes?.[kind], default: size } },
		defaultImage: { ...entry.defaultImage, [kind]: namedImage },
	};
}

/**
 * The E2B team that publishes the box template: release.yml's box job builds the box image as the E2B template
 * agentrun-archil-<recipe hash> (box/build-e2b.mjs --image --public) in this team, and makes it public, so any E2B
 * account starts it as <team slug>/<template>. The slug is E2B's name for the publishing team.
 */
export const BOX_E2B_PUBLISHER = "agentrun-oss";

/** The public E2B template of the box image this package's recipe names: <publisher>/agentrun-archil-<recipe hash>. */
export const boxE2bTemplate = (): string => `${BOX_E2B_PUBLISHER}/agentrun-archil-${boxRecipeHash()}`;

