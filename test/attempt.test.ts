import { describe, expect, it } from 'vitest';
import {
  attempt,
  InvalidBudgetError,
  parseBaton,
  RetryBudget,
  RetryBudgetExhaustedError,
  retryBudget,
} from '../src/index.js';

class Flaky extends Error {
  constructor() {
    super('transient failure');
    this.name = 'Flaky';
  }
}

class Fatal extends Error {
  constructor() {
    super('permanent failure');
    this.name = 'Fatal';
  }
}

const onFlaky = (e: unknown) => e instanceof Flaky;

/** An operation that fails `failures` times and then succeeds forever. */
function flakyOp(failures: number) {
  let calls = 0;
  const fn = async () => {
    calls += 1;
    if (calls <= failures) throw new Flaky();
    return `ok after ${calls}`;
  };
  return { fn, calls: () => calls };
}

describe('attempt basics', () => {
  it('returns the value on first success and charges nothing', async () => {
    const b = retryBudget(3);
    const result = await attempt(b, () => 'value', { retryOn: onFlaky });
    expect(result).toBe('value');
    expect(b.remaining).toBe(3);
  });

  it('supports synchronous functions and synchronous throws', async () => {
    const b = retryBudget(2);
    let calls = 0;
    const result = await attempt(
      b,
      () => {
        calls += 1;
        if (calls === 1) throw new Flaky();
        return calls;
      },
      { retryOn: onFlaky }
    );
    expect(result).toBe(2);
    expect(b.used).toBe(1);
  });

  it('passes an incrementing attempt number to the operation', async () => {
    const b = retryBudget(5);
    const seen: number[] = [];
    const op = flakyOp(2);
    await attempt(
      b,
      (info) => {
        seen.push(info.attempt);
        return op.fn();
      },
      { retryOn: onFlaky }
    );
    expect(seen).toEqual([1, 2, 3]);
  });

  it('retries through transient failures and charges one unit per retry', async () => {
    const b = retryBudget(4);
    const op = flakyOp(2);
    const result = await attempt(b, op.fn, { retryOn: onFlaky });
    expect(result).toBe('ok after 3');
    expect(op.calls()).toBe(3);
    expect(b.used).toBe(2);
  });
});

describe('the failure path, in its load-bearing order', () => {
  it('rethrows non-retryable errors untouched and charges nothing', async () => {
    const b = retryBudget(3);
    let calls = 0;
    await expect(
      attempt(
        b,
        () => {
          calls += 1;
          throw new Fatal();
        },
        { retryOn: onFlaky }
      )
    ).rejects.toBeInstanceOf(Fatal);
    expect(calls).toBe(1);
    expect(b.remaining).toBe(3);
  });

  it('rethrows the original error when the local cap is spent, exactly like a plain retry helper', async () => {
    const b = retryBudget(10);
    const op = flakyOp(Infinity);
    await expect(attempt(b, op.fn, { retryOn: onFlaky, retries: 1 })).rejects.toBeInstanceOf(Flaky);
    expect(op.calls()).toBe(2);
    expect(b.used).toBe(1);
  });

  it('treats retries: 0 as a hard local ban on retrying, still free of charge', async () => {
    const b = retryBudget(10);
    const op = flakyOp(Infinity);
    await expect(attempt(b, op.fn, { retryOn: onFlaky, retries: 0 })).rejects.toBeInstanceOf(Flaky);
    expect(op.calls()).toBe(1);
    expect(b.used).toBe(0);
  });

  it('fails fast with RetryBudgetExhaustedError when the pool runs dry mid-retry', async () => {
    const b = retryBudget(2, { id: 'aabbccdd00112233' });
    const op = flakyOp(Infinity);
    let caught: unknown;
    try {
      await attempt(b, op.fn, { retryOn: onFlaky, operation: 'fetch-user' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RetryBudgetExhaustedError);
    const err = caught as RetryBudgetExhaustedError;
    expect(err.cause).toBeInstanceOf(Flaky);
    expect(err.lineageId).toBe('aabbccdd00112233');
    expect(err.operation).toBe('fetch-user');
    expect(err.attemptsMade).toBe(3);
    expect(op.calls()).toBe(3);
  });

  it('still runs the first attempt on an exhausted baton: first tries are the request itself', async () => {
    const b = retryBudget(0);
    const result = await attempt(b, () => 'fine', { retryOn: onFlaky });
    expect(result).toBe('fine');
  });

  it('fails fast after a single attempt when the baton arrived exhausted', async () => {
    const upstream = retryBudget(0);
    const b = parseBaton(upstream.toHeader());
    const op = flakyOp(Infinity);
    let caught: unknown;
    try {
      await attempt(b, op.fn, { retryOn: onFlaky });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(RetryBudgetExhaustedError);
    expect((caught as RetryBudgetExhaustedError).attemptsMade).toBe(1);
    expect((caught as RetryBudgetExhaustedError).depth).toBe(1);
    expect(op.calls()).toBe(1);
  });
});

describe('shared pool semantics', () => {
  it('different operations share one pool: what A spends, B cannot', async () => {
    const b = retryBudget(3);
    const opA = flakyOp(2);
    await attempt(b, opA.fn, { retryOn: onFlaky, operation: 'A' });
    expect(b.remaining).toBe(1);

    const opB = flakyOp(Infinity);
    await expect(attempt(b, opB.fn, { retryOn: onFlaky, operation: 'B' })).rejects.toBeInstanceOf(
      RetryBudgetExhaustedError
    );
    expect(opB.calls()).toBe(2);
  });

  it('a new operation on a drained pool still gets its free first attempt', async () => {
    const b = retryBudget(1);
    await attempt(b, flakyOp(1).fn, { retryOn: onFlaky });
    expect(b.remaining).toBe(0);
    const result = await attempt(b, () => 'still served', { retryOn: onFlaky });
    expect(result).toBe('still served');
  });

  it('concurrent attempts race for the last unit and exactly one of them retries', async () => {
    const b = retryBudget(1);
    let calls = 0;
    const failing = async () => {
      calls += 1;
      await Promise.resolve();
      throw new Flaky();
    };
    const results = await Promise.allSettled([
      attempt(b, failing, { retryOn: onFlaky }),
      attempt(b, failing, { retryOn: onFlaky }),
    ]);
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    for (const r of results) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(RetryBudgetExhaustedError);
    }
    // Two free first attempts plus the single retry the pool could pay for.
    expect(calls).toBe(3);
    expect(b.remaining).toBe(0);
  });

  it('a retry that lands on a different replica is still a retry: consumption is keyed to the call, not the target', async () => {
    // This is the case that breaks header counters keyed by URL: the retry
    // goes to a different host, looks like a new operation, and gets a fresh
    // allowance. Here the identity is the attempt() invocation itself, so
    // switching targets between attempts changes nothing about the charge.
    const b = retryBudget(2);
    const targets: string[] = [];
    const replicas = ['replica-1', 'replica-2', 'replica-3'];
    await expect(
      attempt(
        b,
        (info) => {
          targets.push(replicas[(info.attempt - 1) % replicas.length] as string);
          throw new Flaky();
        },
        { retryOn: onFlaky }
      )
    ).rejects.toBeInstanceOf(RetryBudgetExhaustedError);
    expect(new Set(targets).size).toBe(3);
    expect(b.remaining).toBe(0);
  });
});

describe('option validation refuses ambiguity before running anything', () => {
  it('requires a RetryBudget as the first argument', async () => {
    await expect(
      attempt(undefined as unknown as RetryBudget, () => 1, { retryOn: onFlaky })
    ).rejects.toBeInstanceOf(InvalidBudgetError);
  });

  it('requires a function to execute', async () => {
    await expect(
      attempt(retryBudget(1), 'not a function' as unknown as () => number, { retryOn: onFlaky })
    ).rejects.toBeInstanceOf(InvalidBudgetError);
  });

  it('requires options with a retryOn classifier, and never executes the operation without one', async () => {
    let calls = 0;
    const fn = () => {
      calls += 1;
      return 1;
    };
    await expect(attempt(retryBudget(1), fn, undefined as unknown as { retryOn: () => boolean })).rejects.toBeInstanceOf(
      InvalidBudgetError
    );
    await expect(
      attempt(retryBudget(1), fn, {} as unknown as { retryOn: () => boolean })
    ).rejects.toBeInstanceOf(InvalidBudgetError);
    expect(calls).toBe(0);
  });

  it('refuses invalid local retry caps without executing the operation', async () => {
    let calls = 0;
    const fn = () => {
      calls += 1;
      return 1;
    };
    await expect(attempt(retryBudget(1), fn, { retryOn: onFlaky, retries: -1 })).rejects.toBeInstanceOf(
      InvalidBudgetError
    );
    await expect(attempt(retryBudget(1), fn, { retryOn: onFlaky, retries: 1.5 })).rejects.toBeInstanceOf(
      InvalidBudgetError
    );
    expect(calls).toBe(0);
  });

  it('refuses invalid constant delays up front', async () => {
    await expect(
      attempt(retryBudget(1), () => 1, { retryOn: onFlaky, delay: -5 })
    ).rejects.toBeInstanceOf(InvalidBudgetError);
    await expect(
      attempt(retryBudget(1), () => 1, { retryOn: onFlaky, delay: Number.NaN })
    ).rejects.toBeInstanceOf(InvalidBudgetError);
  });
});

describe('broken callbacks are reported as the bugs they are', () => {
  it('a throwing classifier becomes InvalidBudgetError carrying the classifier error as cause', async () => {
    const classifierBug = new Error('oops in classifier');
    let caught: unknown;
    try {
      await attempt(
        retryBudget(2),
        () => {
          throw new Flaky();
        },
        {
          retryOn: () => {
            throw classifierBug;
          },
        }
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(InvalidBudgetError);
    expect((caught as Error).cause).toBe(classifierBug);
  });

  it('a classifier returning a non-boolean is refused instead of coerced', async () => {
    await expect(
      attempt(
        retryBudget(2),
        () => {
          throw new Flaky();
        },
        { retryOn: (() => 1) as unknown as () => boolean }
      )
    ).rejects.toBeInstanceOf(InvalidBudgetError);
  });

  it('a delay function returning garbage is refused instead of handed to the timer', async () => {
    await expect(
      attempt(
        retryBudget(2),
        () => {
          throw new Flaky();
        },
        { retryOn: onFlaky, delay: () => Number.NaN }
      )
    ).rejects.toBeInstanceOf(InvalidBudgetError);
  });

  it('a throwing delay function becomes InvalidBudgetError with the bug as cause', async () => {
    const delayBug = new Error('oops in delay');
    let caught: unknown;
    try {
      await attempt(
        retryBudget(2),
        () => {
          throw new Flaky();
        },
        {
          retryOn: onFlaky,
          delay: () => {
            throw delayBug;
          },
        }
      );
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(InvalidBudgetError);
    expect((caught as Error).cause).toBe(delayBug);
  });
});

describe('delay', () => {
  it('waits between retries when a delay is configured', async () => {
    const b = retryBudget(2);
    const op = flakyOp(2);
    const started = Date.now();
    await attempt(b, op.fn, { retryOn: onFlaky, delay: 15 });
    // Two retries at 15ms each; assert loosely so a slow CI box cannot flake this.
    expect(Date.now() - started).toBeGreaterThanOrEqual(20);
  });

  it('passes the retry number and the error to a delay function', async () => {
    const seen: Array<[number, unknown]> = [];
    const op = flakyOp(2);
    await attempt(retryBudget(3), op.fn, {
      retryOn: onFlaky,
      delay: (retry, error) => {
        seen.push([retry, error]);
        return 0;
      },
    });
    expect(seen.map(([n]) => n)).toEqual([1, 2]);
    expect(seen.every(([, e]) => e instanceof Flaky)).toBe(true);
  });
});
