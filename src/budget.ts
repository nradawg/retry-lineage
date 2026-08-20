import { InvalidBudgetError, MalformedBatonError } from './errors.js';

/**
 * Name of the request header that carries the baton downstream.
 */
export const HEADER_NAME = 'retry-lineage';

/**
 * Name of the response header a participating service uses to report how much
 * of the granted budget it consumed. See RetryBudget.reconcile for why the
 * response path matters.
 */
export const CONSUMED_HEADER_NAME = 'retry-lineage-consumed';

/**
 * A budget above this is not a retry policy, it is a self-inflicted outage:
 * no request tree legitimately needs a thousand extra tries, and a header
 * claiming more is either a unit confusion (someone put milliseconds in it)
 * or an amplification attack. Both deserve refusal, not accommodation.
 */
export const MAX_BUDGET = 1000;

/**
 * Depth counts serialization hops, so it can only grow this large if the
 * request is circling through a forwarding loop. Refusing at parse time turns
 * an infinite loop into a loud, attributable failure at the hop that closed
 * the cycle.
 */
export const MAX_DEPTH = 64;

const ID_PATTERN = /^[0-9a-f]{16}$/;

/**
 * Lineage ids exist to correlate log lines and to catch a response header
 * being reconciled against the wrong request, nothing more. They are not
 * security tokens, so Math.random is deliberately sufficient: using
 * node:crypto here would be the module's only builtin import and would keep
 * it out of edge runtimes and browsers for no correctness gain.
 */
function newLineageId(): string {
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += ((Math.random() * 16) | 0).toString(16);
  }
  return id;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * The attempt baton. One RetryBudget represents this process's share of the
 * retry allowance granted at the root of a request tree.
 *
 * The unit of account is a retry: an execution of an operation beyond its
 * first. First attempts are never charged, because they are the irreducible
 * work of serving the request; what the budget bounds is amplification, the
 * calls that exist only because something failed.
 *
 * Consumption is synchronous and shared: every attempt() running against the
 * same baton, for any operation, draws from one pool. That sharing is the fix
 * for multiplicative retry storms, so this class never hands out an
 * independent copy of the pool. The only ways to move budget are carve and
 * split, both of which debit the parent for every unit they grant.
 */
export class RetryBudget {
  /** Correlation id shared by every baton descended from the same root. */
  readonly id: string;
  /** Number of serialization hops between this baton and the root. */
  readonly depth: number;
  /** The number of retries this baton was created with. */
  readonly granted: number;

  private pool: number;
  private returnedToParent = 0;
  private readonly parent: RetryBudget | null;

  /**
   * The constructor demands a module-private key so nothing outside this file
   * can mint a baton. The class's whole guarantee is that budget only exists
   * because a root granted it or a parent was debited for it, and a public
   * constructor would be a mint.
   */
  constructor(key: symbol, granted: number, id: string, depth: number, parent: RetryBudget | null) {
    if (key !== CONSTRUCTION_KEY) {
      throw new InvalidBudgetError(
        `RetryBudget cannot be constructed directly, because a budget minted from nothing would not ` +
          `be debited from any parent and the global bound would silently stop holding. Create roots ` +
          `with retryBudget(), receive them with parseBaton(), and derive children with carve() or split().`
      );
    }
    this.granted = granted;
    this.pool = granted;
    this.id = id;
    this.depth = depth;
    this.parent = parent;
  }

  /** Retries still available to this baton and anything it later grants. */
  get remaining(): number {
    return this.pool;
  }

  /**
   * Retries charged against this baton so far. Grants made through carve and
   * split count as used from the moment they are granted, not when the child
   * spends them: once a unit has been promised to a child, this pool can no
   * longer promise it to anyone else, and pessimistic accounting is the only
   * kind that cannot re-enable a storm.
   */
  get used(): number {
    return this.granted - this.pool - this.returnedToParent;
  }

  /**
   * Take one retry from the pool. Returns false, without side effects, when
   * nothing remains. This is the primitive attempt() is built on; it is public
   * so an existing retry loop can participate in the shared budget without
   * being rewritten around attempt().
   *
   * The check and the decrement are a single synchronous step, so concurrent
   * attempts interleaved through the event loop cannot both take the last
   * unit.
   */
  tryConsume(): boolean {
    if (this.pool <= 0) return false;
    this.pool -= 1;
    return true;
  }

  /**
   * Move an exact number of retries into a new child baton, for a genuinely
   * new child operation that should have its own bounded allowance.
   *
   * This is the mechanism that distinguishes a new operation from a retry: a
   * retry consumes from the pool it already lives in, while a new operation
   * receives a slice carved out of it. Neither ever receives a fresh budget,
   * which is the mistake that lets per-hop counters multiply.
   *
   * The parent is debited immediately for the full amount. If the child turns
   * out not to need it, call release() on the child to return the unspent
   * remainder; budget granted across a process boundary cannot be returned
   * this way and comes back only through reconcile().
   */
  carve(retries: number): RetryBudget {
    if (!isNonNegativeInteger(retries)) {
      throw new InvalidBudgetError(
        `carve() needs a non-negative integer number of retries, but received ${String(retries)}. ` +
          `A fractional or negative slice has no meaning, so rather than round it and silently change ` +
          `your budget arithmetic, the call is refused. Pass an integer between 0 and remaining.`
      );
    }
    if (retries > this.pool) {
      throw new InvalidBudgetError(
        `carve(${retries}) asked for more than the ${this.pool} retries this baton has left. ` +
          `Granting it would promise the same retries to two owners, which is exactly the ` +
          `double-spend that turns a bounded budget back into a storm. Carve at most remaining, ` +
          `for example carve(Math.min(${retries}, budget.remaining)).`
      );
    }
    this.pool -= retries;
    return new RetryBudget(CONSTRUCTION_KEY, retries, this.id, this.depth, this);
  }

  /**
   * Divide the remaining budget across a concurrent fanout.
   *
   * Concurrent children cannot draw from one shared pool across a process
   * boundary, because each shard's header is written before any shard has
   * failed: sending every shard the full remainder promises the same retries
   * N times over, and N shards with 3 local retries each will happily spend
   * 3N retries from a baton that said 4. Splitting is the only honest option:
   * every unit is granted to exactly one shard, and the parent is left with
   * only what `reserve` held back.
   *
   * The remainder of an uneven division goes to the earliest children, and
   * deterministically so: during an incident, an operator reproducing a fanout
   * needs the same shard to get the same headroom every time.
   */
  split(shards: number, options?: { reserve?: number }): RetryBudget[] {
    if (!isNonNegativeInteger(shards) || shards < 1 || shards > MAX_BUDGET) {
      throw new InvalidBudgetError(
        `split() needs an integer shard count between 1 and ${MAX_BUDGET}, but received ${String(shards)}. ` +
          `The count must be the real number of concurrent children, because each one receives its own ` +
          `slice of the remaining budget.`
      );
    }
    const reserve = options?.reserve ?? 0;
    if (!isNonNegativeInteger(reserve)) {
      throw new InvalidBudgetError(
        `split() received reserve=${String(reserve)}, which is not a non-negative integer. The reserve ` +
          `is the number of retries the parent keeps for itself, so it must be a whole number.`
      );
    }
    if (reserve > this.pool) {
      throw new InvalidBudgetError(
        `split() was asked to reserve ${reserve} retries but only ${this.pool} remain. A reserve larger ` +
          `than the pool would mean granting the children budget that does not exist. Reserve at most ` +
          `remaining, or carve the fanout's allowance explicitly first.`
      );
    }
    const available = this.pool - reserve;
    const base = Math.floor(available / shards);
    const extra = available % shards;
    this.pool = reserve;
    const children: RetryBudget[] = [];
    for (let i = 0; i < shards; i++) {
      const slice = base + (i < extra ? 1 : 0);
      children.push(new RetryBudget(CONSTRUCTION_KEY, slice, this.id, this.depth, this));
    }
    return children;
  }

  /**
   * Return this baton's unspent remainder to the baton it was carved or split
   * from, and close this baton. Calling it again is a harmless no-op that
   * returns 0, because "give back what is left" is naturally idempotent.
   *
   * Only in-process children can do this. A baton reconstructed from a header
   * has no parent object to credit, and pretending otherwise would fabricate
   * budget out of thin air on the far side of the wire; the unspent remainder
   * of a cross-boundary grant travels back through the consumed response
   * header and reconcile() instead.
   */
  release(): number {
    if (this.parent === null) {
      throw new InvalidBudgetError(
        `release() was called on a root or parsed baton, which has no parent to return budget to. ` +
          `Budget can only be handed back within a process; across a boundary, report consumption ` +
          `with consumedHeader() and let the caller reconcile().`
      );
    }
    const returned = this.pool;
    this.pool = 0;
    this.returnedToParent += returned;
    this.parent.creditFromChild(returned);
    return returned;
  }

  private creditFromChild(amount: number): void {
    this.pool += amount;
  }

  /**
   * Serialize the baton for the request header. The value carries the
   * remaining budget at the moment of the call, so when a retry loop builds
   * headers inside the attempt, each attempt naturally advertises the
   * post-consumption remainder rather than a stale snapshot.
   */
  toHeader(): string {
    return `rl1,id=${this.id},r=${this.pool},d=${this.depth}`;
  }

  /**
   * Serialize this baton's consumption for the response header. The number
   * reported is everything charged to this baton: local retries, plus every
   * unit granted onward through carve and split, plus everything downstream
   * reported through reconcile. A caller that debits this amount therefore
   * accounts for the entire subtree below the boundary in one number.
   */
  consumedHeader(): string {
    return `rl1,id=${this.id},used=${this.used}`;
  }

  /**
   * Debit this baton by what a downstream response reported consuming.
   *
   * The request header can only carry information forward in time: at the
   * moment an attempt is issued, the upstream cannot know how many retries
   * the downstream will burn while handling it. Without the response path,
   * the upstream re-grants budget the downstream already spent, and stacked
   * local policies creep back toward their product. Reconciling closes that
   * gap and restores the strict bound: total retries in the tree never exceed
   * what the root granted.
   *
   * A missing header (undefined or null) is not an error: it means the
   * downstream does not participate in retry-lineage, and there is nothing to
   * debit. A present but unreadable header, a lineage id from a different
   * request, or a claim larger than what this baton could have granted are
   * all refused, because each one means some header was wired to the wrong
   * place and the accounting can no longer be trusted.
   */
  reconcile(consumedHeader: string | null | undefined): number {
    if (consumedHeader === null || consumedHeader === undefined) return 0;
    const { id, used } = parseConsumedValue(consumedHeader);
    if (id !== this.id) {
      throw new InvalidBudgetError(
        `reconcile() received a consumed header for lineage ${id}, but this baton belongs to ` +
          `lineage ${this.id}. A response from one request tree is being applied to another, ` +
          `which usually means response headers are being read from the wrong call or cached ` +
          `across requests. Fix the wiring; ignoring the mismatch would corrupt both budgets.`
      );
    }
    if (used > this.pool) {
      throw new InvalidBudgetError(
        `reconcile() was told the downstream consumed ${used} retries, but this baton only has ` +
          `${this.pool} left to account for them. Either the same response was reconciled twice, ` +
          `the pool was drained by carve or split after the request was issued, or the same shared ` +
          `baton was sent to concurrent downstream calls. Concurrent fanout must use split() so each ` +
          `child has its own slice; sequential calls must reconcile each response exactly once, ` +
          `before deciding to retry.`
      );
    }
    this.pool -= used;
    return used;
  }
}

/**
 * The construction key stays module-private; only the factory functions below
 * and carve/split can pass it, so no external code can mint a baton whose
 * pool was not either granted at a root or debited from a parent.
 */
const CONSTRUCTION_KEY: symbol = Symbol('retry-lineage internal construction');

function makeRoot(granted: number, id: string, depth: number): RetryBudget {
  return new RetryBudget(CONSTRUCTION_KEY, granted, id, depth, null);
}

/**
 * Create the root baton for a new logical request. Call this exactly once,
 * at the edge where the request enters your system, and thread the result
 * through everything done on the request's behalf.
 *
 * The number is the total retries the entire tree may perform, across every
 * layer, shard, and helper call. It is not a per-layer setting; per-layer
 * limits remain whatever your local retry policies say, and this budget is
 * the ceiling their combination can never exceed.
 */
export function retryBudget(retries: number, options?: { id?: string }): RetryBudget {
  if (!isNonNegativeInteger(retries) || retries > MAX_BUDGET) {
    throw new InvalidBudgetError(
      `retryBudget() needs an integer between 0 and ${MAX_BUDGET}, but received ${String(retries)}. ` +
        `The number is the total retries the whole request tree may perform, so it is usually small, ` +
        `on the order of 3 to 10. If you meant a per-layer limit, pass it to attempt() as retries instead.`
    );
  }
  const id = options?.id ?? newLineageId();
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw new InvalidBudgetError(
      `retryBudget() received id=${String(options?.id).slice(0, 40)}, which is not 16 lowercase hex ` +
        `characters. The id travels in headers and is matched exactly during reconciliation, so a ` +
        `nonconforming id would fail to round-trip. Omit the option to get a generated id.`
    );
  }
  return makeRoot(retries, id, 0);
}

/**
 * Reconstruct a baton from an incoming request header.
 *
 * Parsing is strict on purpose. Every field is validated, unknown fields are
 * refused, and out-of-range numbers are refused, because this value decides
 * how much load a failing backend will receive: a permissive parser that
 * shrugged at a mangled header and defaulted to something generous would
 * reintroduce, at the worst possible moment, the storm this module removes.
 *
 * A missing header is the caller's decision to make, not this function's:
 * pass the string you have, and if you have none, create a root budget
 * explicitly so the fallback allowance is visible in your code.
 */
export function parseBaton(header: string): RetryBudget {
  const fields = parseFields(header, ['id', 'r', 'd']);
  const id = fields.get('id') ?? '';
  if (!ID_PATTERN.test(id)) {
    throw new MalformedBatonError(
      `The baton header carries id=${id.slice(0, 40) || '<empty>'}, which is not 16 lowercase hex ` +
        `characters. The header was corrupted or hand-built; regenerate it with toHeader().`,
      header
    );
  }
  const r = parseBoundedInt(fields.get('r'), 'r', MAX_BUDGET, header);
  const d = parseBoundedInt(fields.get('d'), 'd', MAX_DEPTH, header);
  // Depth increments here, at the hop, rather than in toHeader: a baton that
  // is serialized but never crosses a boundary should not look deeper than it
  // is, and carve/split stay at their parent's depth because they are the
  // same process.
  if (d + 1 > MAX_DEPTH) {
    throw new MalformedBatonError(
      `The baton has crossed ${d} process boundaries, which exceeds the limit of ${MAX_DEPTH}. ` +
        `A real topology is never this deep; the request is almost certainly circling through a ` +
        `forwarding loop, and refusing the baton here breaks the cycle. Find the hop that forwards ` +
        `back into the mesh.`,
      header
    );
  }
  return makeRoot(r, id, d + 1);
}

function parseConsumedValue(header: unknown): { id: string; used: number } {
  const fields = parseFields(header, ['id', 'used']);
  const id = fields.get('id') ?? '';
  if (!ID_PATTERN.test(id)) {
    throw new MalformedBatonError(
      `The consumed header carries id=${id.slice(0, 40) || '<empty>'}, which is not 16 lowercase hex ` +
        `characters. Generate the value with consumedHeader() on the downstream side.`,
      header
    );
  }
  const used = parseBoundedInt(fields.get('used'), 'used', MAX_BUDGET, header);
  return { id, used };
}

/**
 * Shared strict field parser for both wire formats. Requires the rl1 version
 * tag, requires exactly the expected keys, refuses duplicates and strangers.
 * Version-gating first means a future rl2 format fails with "unsupported
 * version, upgrade this hop" instead of a misleading complaint about fields.
 */
function parseFields(header: unknown, expectedKeys: readonly string[]): Map<string, string> {
  if (typeof header !== 'string') {
    throw new MalformedBatonError(
      `Expected the header value to be a string, but received ${typeof header}. If the header may be ` +
        `absent, check for that explicitly and create a root budget with retryBudget() instead of ` +
        `passing the missing value through.`,
      header
    );
  }
  // Trailing and leading whitespace is transport padding, not information, so
  // trimming it is not guessing. Anything else unexpected still fails.
  const value = header.trim();
  if (value.length === 0) {
    throw new MalformedBatonError(
      `The header value is empty. An empty string carries no budget and no lineage; if the upstream ` +
        `does not send a baton, create a root budget with retryBudget() so the allowance is explicit.`,
      header
    );
  }
  if (value.length > 200) {
    throw new MalformedBatonError(
      `The header value is ${value.length} characters long, far beyond anything toHeader() produces. ` +
        `It is refused before parsing because oversized headers here are either corruption or an ` +
        `attempt to smuggle data through the retry channel.`,
      value.slice(0, 40) + '...'
    );
  }
  const parts = value.split(',');
  if (parts[0] !== 'rl1') {
    throw new MalformedBatonError(
      `The header does not start with the version tag rl1 (it starts with ${String(parts[0]).slice(0, 20)}). ` +
        `Either this is not a retry-lineage header at all, or it was produced by a newer version of the ` +
        `wire format that this hop does not understand. Upgrade this service before letting it make ` +
        `budget decisions it cannot read correctly.`,
      value
    );
  }
  const fields = new Map<string, string>();
  for (const part of parts.slice(1)) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      throw new MalformedBatonError(
        `The header segment "${part.slice(0, 40)}" is not a key=value pair. The header was truncated ` +
          `or rewritten in transit; regenerate it with toHeader() at the previous hop.`,
        value
      );
    }
    const key = part.slice(0, eq);
    if (fields.has(key)) {
      throw new MalformedBatonError(
        `The header contains the field "${key}" twice. Duplicate fields make the value ambiguous, and ` +
          `a guessed budget is worse than no budget, so the header is refused. This usually means two ` +
          `header values were joined by a proxy; send the baton as a single value.`,
        value
      );
    }
    if (!expectedKeys.includes(key)) {
      throw new MalformedBatonError(
        `The header contains an unknown field "${key.slice(0, 20)}". Version rl1 defines exactly ` +
          `[${expectedKeys.join(', ')}], and unknown fields are refused rather than skipped because a ` +
          `field this parser ignores could be one a newer producer considers load-bearing.`,
        value
      );
    }
    fields.set(key, part.slice(eq + 1));
  }
  for (const key of expectedKeys) {
    if (!fields.has(key)) {
      throw new MalformedBatonError(
        `The header is missing the required field "${key}". A baton without it cannot be trusted to ` +
          `describe a budget; regenerate the value with toHeader() rather than constructing it by hand.`,
        value
      );
    }
  }
  return fields;
}

function parseBoundedInt(raw: string | undefined, key: string, max: number, header: unknown): number {
  // The pattern rejects signs, decimals, exponents, and leading plus signs
  // outright: "1e2" and "-0" are numbers to JavaScript but not budgets to us.
  if (raw === undefined || !/^(0|[1-9][0-9]*)$/.test(raw)) {
    throw new MalformedBatonError(
      `The header field ${key}=${String(raw).slice(0, 20)} is not a plain non-negative integer. ` +
        `Budgets and depths are exact counts, so anything else means the header was corrupted or ` +
        `hand-built; regenerate it with toHeader().`,
      header
    );
  }
  const parsed = Number(raw);
  if (parsed > max) {
    throw new MalformedBatonError(
      `The header field ${key}=${parsed} exceeds the maximum of ${max}. A value this large is not a ` +
        `plausible ${key === 'd' ? 'topology depth' : 'retry allowance'} and accepting it would let a ` +
        `single header authorize an amplification attack, so it is refused.`,
      header
    );
  }
  return parsed;
}
