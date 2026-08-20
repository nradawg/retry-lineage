/**
 * retry-lineage
 *
 * Caps total retries across a whole call chain by threading an attempt baton
 * through it: the root grants a budget, every retry anywhere consumes from
 * it, fanouts split it, and a layer holding an exhausted baton fails fast
 * instead of piling on.
 *
 * Typical use:
 *
 *   import { retryBudget, attempt, parseBaton, HEADER_NAME } from 'retry-lineage';
 *
 *   const budget = retryBudget(4);
 *   const user = await attempt(budget, () => fetchUser(id), {
 *     retryOn: (e) => e instanceof HttpError && e.status >= 500,
 *   });
 */
export {
  RetryBudget,
  retryBudget,
  parseBaton,
  HEADER_NAME,
  CONSUMED_HEADER_NAME,
  MAX_BUDGET,
  MAX_DEPTH,
} from './budget.js';
export { attempt } from './attempt.js';
export type { AttemptOptions, AttemptInfo } from './attempt.js';
export {
  RetryLineageError,
  RetryBudgetExhaustedError,
  MalformedBatonError,
  InvalidBudgetError,
} from './errors.js';
