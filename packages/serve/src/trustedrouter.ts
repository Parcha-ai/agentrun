// TrustedRouter's names, in a leaf module the routing code reads without loading its pi-ai provider and price list
// (trustedrouter-provider.ts, which local-models.ts alone loads).

/** Its provider id: a run names a model on it as `trustedrouter/<vendor>/<model-id>`. */
export const TRUSTEDROUTER_PROVIDER = "trustedrouter";
/** TrustedRouter's API origin: its Messages endpoint is `<this>/v1/messages`, its Responses API `<this>/v1/responses` and
 *  its Chat Completions `<this>/v1/chat/completions`, each taking the key as a bearer token (Messages as `x-api-key` too). */
export const TRUSTEDROUTER_ORIGIN = "https://api.trustedrouter.com";
export const TRUSTEDROUTER_KEY = "TRUSTEDROUTER_API_KEY";
