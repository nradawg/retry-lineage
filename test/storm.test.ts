import { describe, expect, it } from 'vitest';
import {
  attempt,
  parseBaton,
  RetryBudget,
  RetryBudgetExhaustedError,
  retryBudget,
} from '../src/index.js';

/**
 * These tests simulate a real topology: edge -> gateway -> data service ->
 * backend, with only strings crossing each "process boundary", exactly as
 * headers would. Each layer runs the same local policy a unit test would
 * bless: at most 3 attempts (2 retries). The naive stack passes every
 * per-layer assertion and still multiplies into a storm; the baton stack
 * runs the identical local policies and stays inside the root grant.
 */

class Outage extends Error {
  constructor() {
    super('backend unavailable during the outage window');
    this.name = 'Outage';
  }
}

const isOutage = (e: unknown) => e instanceof Outage;

/** What crosses the wire back upstream. Strings only, like real headers. */
interface WireResponse {
  ok: boolean;
  body?: string;
  consumed?: string;
}

interface Stats {
  backendCalls: number;
  /** Worst attempt count observed within any single invocation, per layer. */
  maxAttemptsPerInvocation: Record<string, number>;
}

function newStats(): Stats {
  return { backendCalls: 0, maxAttemptsPerInvocation: {} };
}

function recordAttempt(stats: Stats, layer: string, attemptInInvocation: number): void {
  const prev = stats.maxAttemptsPerInvocation[layer] ?? 0;
  if (attemptInInvocation > prev) stats.maxAttemptsPerInvocation[layer] = attemptInInvocation;
}

/** A backend that fails `failures` times across its lifetime, then recovers. */
function makeBackend(stats: Stats, failures: number) {
  return async (): Promise<WireResponse> => {
    stats.backendCalls += 1;
    if (stats.backendCalls <= failures) return { ok: false };
    return { ok: true, body: 'data' };
  };
}

// ---------------------------------------------------------------------------
// The naive stack: the code every layer writes independently. Each layer's
// retry loop is locally correct and locally tested; nothing is shared.
// ---------------------------------------------------------------------------

function naiveLayer(
  name: string,
  stats: Stats,
  downstream: () => Promise<WireResponse>,
  maxAttempts: number
) {
  return async (): Promise<WireResponse> => {
    let lastResponse: WireResponse = { ok: false };
    for (let attemptNo = 1; attemptNo <= maxAttempts; attemptNo++) {
      recordAttempt(stats, name, attemptNo);
      lastResponse = await downstream();
      if (lastResponse.ok) return lastResponse;
    }
    return lastResponse;
  };
}

// ---------------------------------------------------------------------------
// The baton stack: identical local policies (retries: 2, so 3 attempts), but
// the allowance is threaded through headers and reconciled from responses.
// ---------------------------------------------------------------------------

function batonLayer(
  name: string,
  stats: Stats,
  downstream: (header: string) => Promise<WireResponse>,
  options?: { reconcile?: boolean }
) {
  const reconcile = options?.reconcile ?? true;
  return async (headerIn: string): Promise<WireResponse> => {
    const baton = parseBaton(headerIn);
    let attemptsThisInvocation = 0;
    try {
      const body = await attempt(
        baton,
        async () => {
          attemptsThisInvocation += 1;
          recordAttempt(stats, name, attemptsThisInvocation);
          // toHeader() is called per attempt, so each retry advertises the
          // post-consumption remainder instead of a stale snapshot.
          const response = await downstream(baton.toHeader());
          if (reconcile) baton.reconcile(response.consumed);
          if (!response.ok) throw new Outage();
          return response.body;
        },
        { retryOn: isOutage, retries: 2, operation: name }
      );
      return { ok: true, body, consumed: baton.consumedHeader() };
    } catch {
      return { ok: false, consumed: baton.consumedHeader() };
    }
  };
}

async function runBatonEdge(
  budget: RetryBudget,
  stats: Stats,
  downstream: (header: string) => Promise<WireResponse>
): Promise<string | undefined> {
  let attemptsThisInvocation = 0;
  return attempt(
    budget,
    async () => {
      attemptsThisInvocation += 1;
      recordAttempt(stats, 'edge', attemptsThisInvocation);
      const response = await downstream(budget.toHeader());
      budget.reconcile(response.consumed);
      if (!response.ok) throw new Outage();
      return response.body;
    },
    { retryOn: isOutage, retries: 2, operation: 'edge' }
  );
}

describe('the retry storm: three individually-correct layers', () => {
  it('naive stacking multiplies: 3 x 3 x 3 = 27 backend calls, while every per-layer test still passes', async () => {
    const stats = newStats();
    const backend = makeBackend(stats, Infinity);
    const service = naiveLayer('service', stats, backend, 3);
    const gateway = naiveLayer('gateway', stats, service, 3);
    const edge = naiveLayer('edge', stats, gateway, 3);

    const response = await edge();
    expect(response.ok).toBe(false);

    // This is the trap: every layer honored its own limit of 3 attempts, so
    // every layer's unit tests are green, and the backend still took 27 calls.
    expect(stats.maxAttemptsPerInvocation['edge']).toBe(3);
    expect(stats.maxAttemptsPerInvocation['gateway']).toBe(3);
    expect(stats.maxAttemptsPerInvocation['service']).toBe(3);
    expect(stats.backendCalls).toBe(27);
  });

  it('the baton caps the tree at 1 + budget backend calls with the same local policies', async () => {
    const stats = newStats();
    const backend = makeBackend(stats, Infinity);
    const service = batonLayer('service', stats, (_header) => backend());
    const gateway = batonLayer('gateway', stats, service);
    const budget = retryBudget(4);

    let caught: unknown;
    try {
      await runBatonEdge(budget, stats, gateway);
    } catch (e) {
      caught = e;
    }

    // The edge learns that the budget, not its local policy, ended the effort,
    // and the true failure is still visible underneath.
    expect(caught).toBeInstanceOf(RetryBudgetExhaustedError);
    expect((caught as RetryBudgetExhaustedError).cause).toBeInstanceOf(Outage);

    // One free first pass plus exactly the granted amplification.
    expect(stats.backendCalls).toBe(5);
    expect(budget.remaining).toBe(0);
    expect(budget.used).toBe(4);

    // Local policies were still respected everywhere; no layer needed to know
    // about any other layer to stay inside the global bound.
    expect(stats.maxAttemptsPerInvocation['edge']).toBeLessThanOrEqual(3);
    expect(stats.maxAttemptsPerInvocation['gateway']).toBeLessThanOrEqual(3);
    expect(stats.maxAttemptsPerInvocation['service']).toBeLessThanOrEqual(3);
  });

  it('recovers within the budget: a backend that heals mid-storm produces a success, not an error', async () => {
    const stats = newStats();
    const backend = makeBackend(stats, 3);
    const service = batonLayer('service', stats, (_header) => backend());
    const gateway = batonLayer('gateway', stats, service);
    const budget = retryBudget(4);

    const body = await runBatonEdge(budget, stats, gateway);
    expect(body).toBe('data');
    expect(stats.backendCalls).toBe(4);
    // Three of the four granted retries were spent getting there.
    expect(budget.used).toBe(3);
  });

  it('a deeper chain does not change the bound: five layers, budget 2, at most 3 backend calls', async () => {
    const stats = newStats();
    const backend = makeBackend(stats, Infinity);
    let downstream = batonLayer('L5', stats, (_header) => backend());
    for (const name of ['L4', 'L3', 'L2', 'L1']) {
      downstream = batonLayer(name, stats, downstream);
    }
    const budget = retryBudget(2);

    await expect(runBatonEdge(budget, stats, downstream)).rejects.toBeInstanceOf(
      RetryBudgetExhaustedError
    );
    expect(stats.backendCalls).toBe(3);
  });

  it('without response reconciliation the bound weakens but never multiplies back to naive', async () => {
    // The request header cannot carry information backward in time: an
    // upstream that never learns what its downstream consumed will re-grant
    // some of it. The pool still shrinks with every hop's own retries, so the
    // total stays below the naive product, but this test documents, honestly,
    // how much of the guarantee lives on the response path.
    const stats = newStats();
    const backend = makeBackend(stats, Infinity);
    const service = batonLayer('service', stats, (_header) => backend(), { reconcile: false });
    const gateway = batonLayer('gateway', stats, service, { reconcile: false });
    const budget = retryBudget(4);

    let attemptsThisInvocation = 0;
    await expect(
      attempt(
        budget,
        async () => {
          attemptsThisInvocation += 1;
          recordAttempt(stats, 'edge', attemptsThisInvocation);
          const response = await gateway(budget.toHeader());
          if (!response.ok) throw new Outage();
          return response.body;
        },
        { retryOn: isOutage, retries: 2, operation: 'edge' }
      )
    ).rejects.toBeInstanceOf(Outage);

    expect(stats.backendCalls).toBe(23);
    expect(stats.backendCalls).toBeLessThan(27);
  });
});

describe('fanout: where a correct chain quietly re-multiplies', () => {
  /** One shard behind a boundary: parses its header, retries locally up to 3 times. */
  function shard(stats: Stats, name: string) {
    return async (header: string): Promise<WireResponse> => {
      const baton = parseBaton(header);
      let attemptsThisInvocation = 0;
      try {
        await attempt(
          baton,
          async () => {
            attemptsThisInvocation += 1;
            recordAttempt(stats, name, attemptsThisInvocation);
            stats.backendCalls += 1;
            throw new Outage();
          },
          { retryOn: isOutage, retries: 3, operation: name }
        );
        return { ok: true, consumed: baton.consumedHeader() };
      } catch {
        return { ok: false, consumed: baton.consumedHeader() };
      }
    };
  }

  it('handing every shard the full remainder re-multiplies: 5 shards spend 15 retries from a baton that said 4', async () => {
    const stats = newStats();
    const gatewayBaton = parseBaton(retryBudget(4).toHeader());
    expect(gatewayBaton.remaining).toBe(4);

    // The naive move: the same header, verbatim, to all five shards. Each
    // shard sees r=4 and honestly stays inside it; collectively they spend
    // the same four retries five times over, minus nothing.
    const header = gatewayBaton.toHeader();
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) => shard(stats, `shard-${i}`)(header))
    );

    expect(responses.every((r) => !r.ok)).toBe(true);
    const totalCalls = stats.backendCalls;
    const firstAttempts = 5;
    expect(totalCalls - firstAttempts).toBe(15); // 5 shards x 3 local retries
    expect(totalCalls).toBe(20);
  });

  it('split() divides the remainder so the fanout spends at most what the baton actually had', async () => {
    const stats = newStats();
    const gatewayBaton = parseBaton(retryBudget(4).toHeader());

    const slices = gatewayBaton.split(5);
    expect(slices.map((s) => s.remaining)).toEqual([1, 1, 1, 1, 0]);
    expect(gatewayBaton.remaining).toBe(0);

    const responses = await Promise.all(
      slices.map((slice, i) => shard(stats, `shard-${i}`)(slice.toHeader()))
    );
    expect(responses.every((r) => !r.ok)).toBe(true);

    const totalCalls = stats.backendCalls;
    const firstAttempts = 5;
    expect(totalCalls - firstAttempts).toBe(4); // exactly the granted retries
    expect(totalCalls).toBe(9);

    // Reconciling the shard reports accounts for every granted unit.
    let reportedConsumption = 0;
    for (const [i, response] of responses.entries()) {
      reportedConsumption += (slices[i] as RetryBudget).reconcile(response.consumed);
    }
    expect(reportedConsumption).toBe(4);
  });

  it('a reserve keeps the gateway able to retry the whole fanout after splitting', async () => {
    const stats = newStats();
    const gatewayBaton = parseBaton(retryBudget(5).toHeader());
    const slices = gatewayBaton.split(3, { reserve: 2 });
    expect(slices.map((s) => s.remaining)).toEqual([1, 1, 1]);
    expect(gatewayBaton.remaining).toBe(2);

    await Promise.all(slices.map((slice, i) => shard(stats, `shard-${i}`)(slice.toHeader())));
    // The shards spent their slices; the reserve is untouched and still
    // available for the gateway's own retry of the whole fanout.
    expect(gatewayBaton.remaining).toBe(2);
    expect(gatewayBaton.tryConsume()).toBe(true);
  });
});
