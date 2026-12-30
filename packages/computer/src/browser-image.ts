// The listed browser's image as a release publishes it: browser/Dockerfile built for amd64 and pushed, public, as
// ghcr.io/parcha-ai/agentrun-browser:<recipe hash>. The hash is browser/recipe.mjs's, over the files this package ships,
// so a server names the image its own release published.
import { browserRecipeHash } from "../browser/recipe.mjs";

/** Where a release publishes it. */
export const BROWSER_IMAGE_REPOSITORY = "ghcr.io/parcha-ai/agentrun-browser";

let hash: string | undefined;

/** The published image this package's recipe names, its hash read once. */
export const browserImageRef = (): string => `${BROWSER_IMAGE_REPOSITORY}:${(hash ??= browserRecipeHash())}`;
