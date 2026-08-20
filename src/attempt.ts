import { RetryBudget } from './budget.js';
import { InvalidBudgetError, RetryBudgetExhaustedError } from './errors.js';

/**
 * Declared locally instead of depending on @types/node: the module has zero
 * dependencies and zero builtin imports, and every JavaScript runtime it can
 * run on (Node 18+, browsers, workers, Deno, Bun) provides a WHATWG-shaped
 * setTimeout global. Declaring the one signature used here keeps the package
 * runnable everywhere without shipping a types dependency.
 */
declare function setTimeout(handler: () => void, timeoutMs?: number): unknown;

/** Passed to the operation on every execution, mostly useful for logging. */
export interface AttemptInfo {
  /** 1 for the first execution, 2 for the first retry, and so on. */
  attempt: number;
}

export interface AttemptOptions {
  /**
   * Decides whether a failure is worth retrying. Required, with no default,
   * because a default of "retry everything" retries TypeErrors from your own
   * code and non-idempotent writes that may have landed, and a default of
   * "retry nothing" makes the budget decorative. Only the caller knows which
   * failures are transient, so the module refuses to guess.
   * Receives the thrown value and the number of the attempt that failed.
   */
  retryOn: (error: unknown, attempt: number) => boolean;
  /**
   * Local cap on retries for this call site, mirroring the per-layer limit an
   * ordinary retry helper would give you. When omitted there is no local cap
   * and the shared budget is the only limit, which is a deliberate default:
   * the budget is the real invariant, and a redundant local number would just
   * be one more copy to keep in sync.
   */
  retries?: number;
  /**
   * Milliseconds to wait before a retry, either a constant or a function of
   * the retry number (1 for the first retry) and the error. Defaults to 0;
   * the budget bounds how many retries happen, not when, so pacing remains
   * the caller's policy.
   */
  delay?: number | ((retry: number, error: unknown) => number);
  /** Label used in error messages so exhaustion reports name the operation. */
  operation?: string;
}

function validateOptions(budget: RetryBudget, fn: unknown, options: AttemptOptions): void {
  if (!(budget instanceof RetryBudget)) {
    throw new InvalidBudgetError(
      `attempt() needs a RetryBudget as its first argument, but received ${typeof budget}. Create one ` +
        `at the root with retryBudget(), or reconstruct the incoming baton with parseBaton(). Running ` +
        `without a budget would silently reintroduce unbounded retries, so there is no default.`
    );
  }
  if (typeof fn !== 'function') {
    throw new InvalidBudgetError(
      `attempt() needs a function to execute as its second argument, but received ${typeof fn}. Pass ` +
        `the operation itself, for example attempt(budget, () => fetchUser(id), options), not the ` +
        `result of calling it.`
    );
  }
  if (options === null || typeof options !== 'object') {
    throw new InvalidBudgetError(
      `attempt() needs an options object with at least a retryOn classifier, but received ` +
        `${options === null ? 'null' : typeof options}. Retrying without a classifier would mean ` +
        `guessing which failures are transient, and this module does not guess.`
    );
  }
  if (typeof options.retryOn !== 'function') {
    throw new InvalidBudgetError(
      `attempt() requires a retryOn function and none was provided. There is deliberately no default: ` +
        `"retry everything" retries your own bugs and possibly-landed writes, and "retry nothing" ` +
        `makes the budget meaningless. Decide which failures are transient, for example ` +
        `retryOn: (e) => e instanceof HttpError && e.status >= 500.`
    );
  }
  if (options.retries !== undefined) {
    if (typeof options.retries !== 'number' || !Number.isInteger(options.retries) || options.retries < 0) {
      throw new InvalidBudgetError(
        `attempt() received retries=${String(options.retries)}, which is not a non-negative integer. ` +
          `The local cap is a count of extra executions, so it must be a whole number; use 0 to forbid ` +
          `local retries entirely, or omit it to let the shared budget be the only limit.`
      );
    }
  }
  if (options.delay !== undefined && typeof options.delay !== 'function') {
    if (typeof options.delay !== 'number' || !Number.isFinite(options.delay) || options.delay < 0) {
      throw new InvalidBudgetError(
        `attempt() received delay=${String(options.delay)}, which is not a finite non-negative number ` +
          `of milliseconds or a function returning one. An invalid delay would either crash the timer ` +
          `or silently become 0 and hammer the backend, so it is refused up front.`
      );
    }
  }
}

function resolveDelay(delay: AttemptOptions['delay'], retry: number, error: unknown): number {
  if (delay === undefined) return 0;
  if (typeof delay === 'number') return delay;
  let value: unknown;
  try {
    value = delay(retry, error);
  } catch (delayError) {
    throw new InvalidBudgetError(
      `The delay function passed to attempt() threw while computing the wait before retry ${retry}. ` +
        `The operation's own failure was about to be retried and has been suppressed by this bug; fix ` +
        `the delay function. Its error is attached as cause.`,
      { cause: delayError }
    );
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new InvalidBudgetError(
      `The delay function passed to attempt() returned ${String(value)} for retry ${retry}, which is ` +
        `not a finite non-negative number of milliseconds. Returning it to the timer would either ` +
        `crash or become an accidental 0 and hammer the backend, so the retry is abandoned instead.`
    );
  }
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function describeOperation(operation: string | undefined): string {
  if (operation === undefined) return 'the operation';
  return `operation "${operation.slice(0, 120)}"`;
}

/**
 * Execute fn, retrying failures that the local policy wants retried and the
 * shared budget can still pay for.
 *
 * The order of checks in the failure path is the load-bearing part:
 *
 * 1. If retryOn says the failure is not transient, the error is rethrown
 *    untouched and nothing is charged. Non-retryable failures are not
 *    amplification and must not spend the tree's allowance.
 * 2. If the local retries cap is already spent, the error is rethrown
 *    untouched. This is the familiar contract of every retry helper, and it
 *    also does not charge the budget: no retry happened.
 * 3. Only then is the shared budget asked for a unit. If it has none, the
 *    call fails fast with RetryBudgetExhaustedError instead of retrying,
 *    with the underlying failure attached as cause. The distinct error type
 *    is deliberate: the caller must be able to see that the budget, not the
 *    failure itself, ended the effort, because the correct reaction to
 *    exhaustion is to stop retrying at every layer, not to try harder.
 *
 * What counts as "a retry of the same logical operation" is defined
 * structurally: re-executions inside one attempt() call. This is why the
 * module never tries to infer operation identity from URLs or arguments; a
 * retry that hashes to a different replica is still the same operation,
 * because it is the same attempt() call, and a genuinely new operation is a
 * new attempt() call whose first execution is free.
 */
export async function attempt<T>(
  budget: RetryBudget,
  fn: (info: AttemptInfo) => T | Promise<T>,
  options: AttemptOptions
): Promise<T> {
  validateOptions(budget, fn, options);
  let attemptNumber = 1;
  let retriesUsed = 0;
  // The loop always terminates: every iteration past the first consumes one
  // unit from a finite pool that only reconcile() and release() can refill,
  // and both of those move existing units rather than creating them.
  for (;;) {
    try {
      return await fn({ attempt: attemptNumber });
    } catch (error) {
      let verdict: unknown;
      try {
        verdict = options.retryOn(error, attemptNumber);
      } catch (classifierError) {
        throw new InvalidBudgetError(
          `The retryOn classifier passed to attempt() threw while deciding whether to retry ` +
            `${describeOperation(options.operation)} after attempt ${attemptNumber}. The original ` +
            `failure it was classifying is suppressed by this bug, so fix the classifier first. Its ` +
            `error is attached as cause, and the operation's own error was: ${String(error).slice(0, 200)}`,
          { cause: classifierError }
        );
      }
      // Truthiness is not accepted here on purpose. A classifier returning 1
      // or "yes" clearly meant to retry, but coercing would also turn an
      // accidentally-returned object into "retry everything"; requiring a
      // literal boolean makes the intent unambiguous in both directions.
      if (typeof verdict !== 'boolean') {
        throw new InvalidBudgetError(
          `The retryOn classifier passed to attempt() returned ${String(verdict).slice(0, 40)} ` +
            `(${typeof verdict}) instead of a boolean while classifying the failure of ` +
            `${describeOperation(options.operation)}. Coercing truthiness would silently turn a ` +
            `forgotten return statement into "never retry" and a leaked object into "always retry", ` +
            `so the verdict must be literally true or false. The failure being classified was: ` +
            `${String(error).slice(0, 200)}`
        );
      }
      if (!verdict) throw error;
      if (options.retries !== undefined && retriesUsed >= options.retries) throw error;
      if (!budget.tryConsume()) {
        throw new RetryBudgetExhaustedError(
          `Retrying ${describeOperation(options.operation)} was allowed by the local policy, but the ` +
            `shared retry budget for lineage ${budget.id} is exhausted: other layers or operations in ` +
            `this request tree have already spent the ${budget.granted} retries granted here. Retrying ` +
            `anyway would push the tree past what the root authorized, so this call fails fast after ` +
            `${attemptNumber} attempt${attemptNumber === 1 ? '' : 's'}. The underlying failure is ` +
            `attached as cause. Propagate this error rather than retrying above; upstream batons will ` +
            `also read as exhausted.`,
          {
            lineageId: budget.id,
            depth: budget.depth,
            operation: options.operation,
            attemptsMade: attemptNumber,
            cause: error,
          }
        );
      }
      retriesUsed += 1;
      attemptNumber += 1;
      const wait = resolveDelay(options.delay, retriesUsed, error);
      if (wait > 0) await sleep(wait);
    }
  }
}
