/**
 * Every error this module throws extends RetryLineageError, so a caller can
 * catch anything originating here with a single instanceof check and let
 * everything else propagate untouched.
 *
 * Callers should branch on these classes (or on the fields they carry), never
 * on message text. Messages are written for humans reading logs and may be
 * reworded between versions; the classes and fields are the stable contract.
 */
export class RetryLineageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RetryLineageError';
  }
}

/**
 * Thrown when a retry was wanted, and allowed by the local policy, but the
 * shared budget had nothing left. This is the fail-fast signal the whole
 * module exists to produce: it means some other layer or sibling already
 * spent the request's retry allowance, so retrying here would push the tree
 * past what the root granted.
 *
 * The error that made the retry necessary is attached as `cause`, because
 * the caller still needs to know what actually went wrong downstream; the
 * exhaustion only explains why the module stopped trying to fix it.
 */
export class RetryBudgetExhaustedError extends RetryLineageError {
  /** Correlates this failure with every other baton in the same request tree. */
  readonly lineageId: string;
  /** How many serialization hops deep the exhausted baton was. */
  readonly depth: number;
  /** The operation label passed to attempt(), when one was given. */
  readonly operation: string | undefined;
  /** How many times the operation was actually executed before giving up. */
  readonly attemptsMade: number;

  constructor(
    message: string,
    details: {
      lineageId: string;
      depth: number;
      operation: string | undefined;
      attemptsMade: number;
      cause: unknown;
    }
  ) {
    super(message, { cause: details.cause });
    this.name = 'RetryBudgetExhaustedError';
    this.lineageId = details.lineageId;
    this.depth = details.depth;
    this.operation = details.operation;
    this.attemptsMade = details.attemptsMade;
  }
}

/**
 * Thrown when a wire value (the baton header or the consumed response header)
 * cannot be understood. The module refuses to guess at partial or corrupted
 * headers: a guessed budget is exactly the silent failure this library exists
 * to prevent, because a wrong "remaining" number quietly re-enables the storm.
 */
export class MalformedBatonError extends RetryLineageError {
  /** The offending input, truncated so a hostile header cannot flood logs. */
  readonly value: string;

  constructor(message: string, value: unknown) {
    super(message);
    this.name = 'MalformedBatonError';
    this.value = String(value).slice(0, 120);
  }
}

/**
 * Thrown for caller-side misuse: invalid construction arguments, a missing or
 * broken retryOn classifier, carving more than remains, or reconciling a
 * response against the wrong baton. These indicate a bug in the integration,
 * not a runtime condition, so they are thrown eagerly and loudly.
 */
export class InvalidBudgetError extends RetryLineageError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'InvalidBudgetError';
  }
}
