// recipe.mjs's types, for src/box-image.ts, which names the published images by the recipes' hashes.
export declare const RECIPE: readonly string[];
export declare const DEV_RECIPE: readonly string[];
export declare function recipeHash(dir?: string): string;
export declare function devRecipeHash(dir?: string): string;
export declare function instructionMatching(dockerfile: string, pattern: RegExp): string;
export declare function onImage(image: string, dockerfile?: string): string;
