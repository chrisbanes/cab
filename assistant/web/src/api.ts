/** A refused or failed request: the service's error code, its HTTP status and any field paths. */
export class ClientError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    readonly fieldPaths: readonly string[] = [],
  ) {
    super(code);
  }
}
