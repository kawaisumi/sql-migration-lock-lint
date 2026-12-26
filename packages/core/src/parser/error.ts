/** Thrown by adapters. The message must never contain text from the input. */
export class SqlParseError extends Error {
  constructor(
    readonly reason: string,
    /** Offset in the source file, when known. */
    readonly offset?: number,
  ) {
    super(reason);
    this.name = 'SqlParseError';
  }
}
