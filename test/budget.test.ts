import { describe, expect, it } from 'vitest';
import {
  InvalidBudgetError,
  MalformedBatonError,
  MAX_BUDGET,
  MAX_DEPTH,
  parseBaton,
  RetryBudget,
  retryBudget,
} from '../src/index.js';

const ID = 'aabbccdd00112233';

describe('retryBudget construction', () => {
  it('creates a root with the granted pool, depth 0, and a 16-hex id', () => {
    const b = retryBudget(4);
    expect(b.granted).toBe(4);
    expect(b.remaining).toBe(4);
    expect(b.used).toBe(0);
    expect(b.depth).toBe(0);
    expect(b.id).toMatch(/^[0-9a-f]{16}$/);
  });

  it('accepts a budget of zero as a legitimate kill switch', () => {
    const b = retryBudget(0);
    expect(b.remaining).toBe(0);
    expect(b.tryConsume()).toBe(false);
  });

  it('refuses a negative budget', () => {
    expect(() => retryBudget(-1)).toThrow(InvalidBudgetError);
  });

  it('refuses a fractional budget', () => {
    expect(() => retryBudget(2.5)).toThrow(InvalidBudgetError);
  });

  it('refuses NaN, which would make every comparison false', () => {
    expect(() => retryBudget(Number.NaN)).toThrow(InvalidBudgetError);
  });

  it('refuses a budget above MAX_BUDGET', () => {
    expect(() => retryBudget(MAX_BUDGET + 1)).toThrow(InvalidBudgetError);
  });

  it('refuses a non-number budget', () => {
    expect(() => retryBudget('4' as unknown as number)).toThrow(InvalidBudgetError);
  });

  it('accepts a caller-supplied lineage id and refuses a malformed one', () => {
    const b = retryBudget(2, { id: ID });
    expect(b.id).toBe(ID);
    expect(() => retryBudget(2, { id: 'HELLO' })).toThrow(InvalidBudgetError);
  });

  it('cannot be constructed directly, so nobody can mint budget from nothing', () => {
    const Ctor = RetryBudget as unknown as new (...args: unknown[]) => RetryBudget;
    expect(() => new Ctor(Symbol('forged'), 999, ID, 0, null)).toThrow(InvalidBudgetError);
  });
});

describe('consumption accounting', () => {
  it('tryConsume takes exactly one unit until the pool is empty, then refuses without going negative', () => {
    const b = retryBudget(2);
    expect(b.tryConsume()).toBe(true);
    expect(b.tryConsume()).toBe(true);
    expect(b.tryConsume()).toBe(false);
    expect(b.tryConsume()).toBe(false);
    expect(b.remaining).toBe(0);
    expect(b.used).toBe(2);
  });
});

describe('carve', () => {
  it('debits the parent immediately for the full grant', () => {
    const parent = retryBudget(5);
    const child = parent.carve(3);
    expect(parent.remaining).toBe(2);
    expect(parent.used).toBe(3);
    expect(child.granted).toBe(3);
    expect(child.remaining).toBe(3);
  });

  it('keeps the child in the same lineage at the same depth, since no boundary was crossed', () => {
    const parent = retryBudget(5, { id: ID });
    const child = parent.carve(2);
    expect(child.id).toBe(ID);
    expect(child.depth).toBe(parent.depth);
  });

  it('allows a zero carve as an explicit no-retries grant', () => {
    const parent = retryBudget(3);
    const child = parent.carve(0);
    expect(parent.remaining).toBe(3);
    expect(child.tryConsume()).toBe(false);
  });

  it('refuses fractional and negative carves', () => {
    const parent = retryBudget(3);
    expect(() => parent.carve(1.5)).toThrow(InvalidBudgetError);
    expect(() => parent.carve(-1)).toThrow(InvalidBudgetError);
  });

  it('refuses to carve more than remains, because that would double-promise units', () => {
    const parent = retryBudget(3);
    parent.tryConsume();
    expect(() => parent.carve(3)).toThrow(InvalidBudgetError);
    expect(parent.remaining).toBe(2);
  });
});

describe('release', () => {
  it('returns the unspent remainder to the parent and closes the child', () => {
    const parent = retryBudget(5);
    const child = parent.carve(3);
    child.tryConsume();
    const returned = child.release();
    expect(returned).toBe(2);
    expect(parent.remaining).toBe(4);
    expect(parent.used).toBe(1);
    expect(child.remaining).toBe(0);
    expect(child.tryConsume()).toBe(false);
  });

  it('is idempotent: a second release returns 0 and leaves the parent untouched', () => {
    const parent = retryBudget(5);
    const child = parent.carve(2);
    child.release();
    expect(child.release()).toBe(0);
    expect(parent.remaining).toBe(5);
  });

  it('reports honest consumption after release: only what was actually spent', () => {
    const parent = retryBudget(5);
    const child = parent.carve(3);
    child.tryConsume();
    child.release();
    expect(child.used).toBe(1);
  });

  it('refuses on a root baton, which has no parent to credit', () => {
    expect(() => retryBudget(3).release()).toThrow(InvalidBudgetError);
  });

  it('refuses on a parsed baton: budget cannot be returned across the wire this way', () => {
    const parsed = parseBaton(retryBudget(3).toHeader());
    expect(() => parsed.release()).toThrow(InvalidBudgetError);
  });
});

describe('split', () => {
  it('gives the remainder of an uneven division to the earliest children, deterministically', () => {
    const b = retryBudget(4);
    expect(b.split(5).map((c) => c.remaining)).toEqual([1, 1, 1, 1, 0]);
    const b2 = retryBudget(5);
    expect(b2.split(3).map((c) => c.remaining)).toEqual([2, 2, 1]);
  });

  it('conserves budget: slices plus reserve equal what the parent had', () => {
    const b = retryBudget(7);
    const children = b.split(3, { reserve: 2 });
    const total = children.reduce((sum, c) => sum + c.remaining, 0);
    expect(total).toBe(5);
    expect(b.remaining).toBe(2);
    expect(b.used).toBe(5);
  });

  it('leaves the parent with exactly the reserve and nothing else', () => {
    const b = retryBudget(4);
    b.split(2, { reserve: 1 });
    expect(b.remaining).toBe(1);
  });

  it('refuses a reserve larger than the pool', () => {
    const b = retryBudget(3);
    expect(() => b.split(2, { reserve: 4 })).toThrow(InvalidBudgetError);
  });

  it('refuses zero, negative, and fractional shard counts', () => {
    const b = retryBudget(3);
    expect(() => b.split(0)).toThrow(InvalidBudgetError);
    expect(() => b.split(-2)).toThrow(InvalidBudgetError);
    expect(() => b.split(1.5)).toThrow(InvalidBudgetError);
  });

  it('splits an empty pool into zero-budget children rather than refusing the fanout', () => {
    const b = retryBudget(1);
    b.tryConsume();
    const children = b.split(3);
    expect(children.map((c) => c.remaining)).toEqual([0, 0, 0]);
  });
});

describe('header round trip', () => {
  it('preserves id and remaining, and increments depth at the hop', () => {
    const b = retryBudget(4, { id: ID });
    b.tryConsume();
    const parsed = parseBaton(b.toHeader());
    expect(parsed.id).toBe(ID);
    expect(parsed.granted).toBe(3);
    expect(parsed.remaining).toBe(3);
    expect(parsed.depth).toBe(1);
  });

  it('serializes the remaining at the moment of the call, not a snapshot', () => {
    const b = retryBudget(4, { id: ID });
    expect(b.toHeader()).toBe(`rl1,id=${ID},r=4,d=0`);
    b.tryConsume();
    expect(b.toHeader()).toBe(`rl1,id=${ID},r=3,d=0`);
  });

  it('tolerates transport whitespace padding around the value', () => {
    const b = retryBudget(2, { id: ID });
    expect(parseBaton(`  ${b.toHeader()} `).remaining).toBe(2);
  });
});

describe('parseBaton refuses ambiguity', () => {
  const valid = `rl1,id=${ID},r=3,d=1`;

  it('refuses non-string input instead of coercing it', () => {
    expect(() => parseBaton(42 as unknown as string)).toThrow(MalformedBatonError);
    expect(() => parseBaton(undefined as unknown as string)).toThrow(MalformedBatonError);
  });

  it('refuses an empty header', () => {
    expect(() => parseBaton('')).toThrow(MalformedBatonError);
    expect(() => parseBaton('   ')).toThrow(MalformedBatonError);
  });

  it('refuses values that are not retry-lineage headers at all', () => {
    expect(() => parseBaton('hello world')).toThrow(MalformedBatonError);
  });

  it('refuses an unknown wire version rather than guessing at its layout', () => {
    expect(() => parseBaton(`rl2,id=${ID},r=3,d=1`)).toThrow(MalformedBatonError);
  });

  it('refuses missing fields', () => {
    expect(() => parseBaton(`rl1,id=${ID},r=3`)).toThrow(MalformedBatonError);
    expect(() => parseBaton(`rl1,r=3,d=1`)).toThrow(MalformedBatonError);
  });

  it('refuses unknown fields, which a newer producer may consider load-bearing', () => {
    expect(() => parseBaton(`${valid},x=1`)).toThrow(MalformedBatonError);
  });

  it('refuses duplicate fields, which make the value ambiguous', () => {
    expect(() => parseBaton(`rl1,id=${ID},r=3,r=9,d=1`)).toThrow(MalformedBatonError);
  });

  it('refuses malformed ids', () => {
    expect(() => parseBaton('rl1,id=SHOUTING,r=3,d=1')).toThrow(MalformedBatonError);
    expect(() => parseBaton('rl1,id=abc,r=3,d=1')).toThrow(MalformedBatonError);
  });

  it('refuses budgets that are not plain non-negative integers', () => {
    expect(() => parseBaton(`rl1,id=${ID},r=-1,d=1`)).toThrow(MalformedBatonError);
    expect(() => parseBaton(`rl1,id=${ID},r=1.5,d=1`)).toThrow(MalformedBatonError);
    expect(() => parseBaton(`rl1,id=${ID},r=1e2,d=1`)).toThrow(MalformedBatonError);
    expect(() => parseBaton(`rl1,id=${ID},r=+3,d=1`)).toThrow(MalformedBatonError);
    expect(() => parseBaton(`rl1,id=${ID},r=03,d=1`)).toThrow(MalformedBatonError);
  });

  it('refuses a budget above MAX_BUDGET, closing the amplification hole', () => {
    expect(() => parseBaton(`rl1,id=${ID},r=${MAX_BUDGET + 1},d=1`)).toThrow(MalformedBatonError);
  });

  it('refuses a depth that can only mean a forwarding loop', () => {
    expect(parseBaton(`rl1,id=${ID},r=1,d=${MAX_DEPTH - 1}`).depth).toBe(MAX_DEPTH);
    expect(() => parseBaton(`rl1,id=${ID},r=1,d=${MAX_DEPTH}`)).toThrow(MalformedBatonError);
  });

  it('the hop after the deepest legal one is refused, breaking the cycle', () => {
    const deepest = parseBaton(`rl1,id=${ID},r=1,d=${MAX_DEPTH - 1}`);
    expect(() => parseBaton(deepest.toHeader())).toThrow(MalformedBatonError);
  });

  it('refuses oversized values before parsing them', () => {
    expect(() => parseBaton(`rl1,id=${ID},r=3,d=1,${'x'.repeat(300)}`)).toThrow(MalformedBatonError);
  });
});

describe('reconcile', () => {
  it('debits the pool by what the downstream reported', () => {
    const b = retryBudget(4, { id: ID });
    const downstream = parseBaton(b.toHeader());
    downstream.tryConsume();
    downstream.tryConsume();
    expect(b.reconcile(downstream.consumedHeader())).toBe(2);
    expect(b.remaining).toBe(2);
  });

  it('treats a missing header as non-participation, not an error', () => {
    const b = retryBudget(4);
    expect(b.reconcile(undefined)).toBe(0);
    expect(b.reconcile(null)).toBe(0);
    expect(b.remaining).toBe(4);
  });

  it('refuses a consumed header from a different lineage', () => {
    const a = retryBudget(4, { id: ID });
    const other = retryBudget(4, { id: '00112233aabbccdd' });
    expect(() => a.reconcile(other.consumedHeader())).toThrow(InvalidBudgetError);
    expect(a.remaining).toBe(4);
  });

  it('refuses a claim larger than what this baton could have granted', () => {
    const b = retryBudget(4, { id: ID });
    expect(() => b.reconcile(`rl1,id=${ID},used=5`)).toThrow(InvalidBudgetError);
    expect(b.remaining).toBe(4);
  });

  it('refuses malformed consumed headers', () => {
    const b = retryBudget(4, { id: ID });
    expect(() => b.reconcile('nonsense')).toThrow(MalformedBatonError);
    expect(() => b.reconcile(`rl1,id=${ID},used=-2`)).toThrow(MalformedBatonError);
  });

  it('refuses a baton header where a consumed header belongs: the two formats do not interchange', () => {
    const b = retryBudget(4, { id: ID });
    expect(() => b.reconcile(b.toHeader())).toThrow(MalformedBatonError);
  });

  it('folds downstream consumption into this baton\'s own consumed report, so accounting chains', () => {
    const gateway = parseBaton(retryBudget(4, { id: ID }).toHeader());
    gateway.tryConsume();
    gateway.reconcile(`rl1,id=${ID},used=2`);
    expect(gateway.used).toBe(3);
    expect(gateway.consumedHeader()).toBe(`rl1,id=${ID},used=3`);
  });
});
