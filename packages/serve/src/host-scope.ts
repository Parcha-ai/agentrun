/** An inline agent's source or kind in its external reference (POST /runs): no colon, which the reference's key splits on. */
export const EXTERNAL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A trusted host's immutable reference for this run, independent of its agent or revision. */
export type HostScope = {
  readonly source: string;
  readonly kind: string;
  readonly id: string;
  readonly version: string;
};

/** Lengths count Unicode characters, as the OpenAPI maxLength does, not UTF-16 code units. */
export function hostScopeOf(value: unknown): HostScope | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).length !== 4) return undefined;
  const { source, kind, id, version } = value as Record<string, unknown>;
  if (typeof source !== "string" || !EXTERNAL_NAME.test(source) ||
      typeof kind !== "string" || !EXTERNAL_NAME.test(kind) ||
      typeof id !== "string" || !id.length || [...id].length > 255 ||
      typeof version !== "string" || !version.length || [...version].length > 128) return undefined;
  return { source, kind, id, version };
}
