export class ObservationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}
export function refuse(
  status: number,
  code: string,
  details: Record<string, unknown> = {},
): never {
  throw new ObservationError(status, code, details);
}
