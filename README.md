# retry-lineage

Cap total retries across a whole call chain, so stacked per-layer retry policies cannot multiply into a retry storm.

```ts
import { retryBudget, attempt } from 'retry-lineage';

const budget = retryBudget(4); // the whole request tree gets 4 retries, total
const user = await attempt(budget, () => fetchUser(id), {
  retryOn: (e) => e instanceof HttpError && e.status >= 500,
});
```

Zero dependencies, zero builtin imports. Runs on Node 18+, browsers, workers, Deno, Bun.

## Every layer is correct and the system is wrong

Edge retries 3x. Gateway retries 3x. Data service retries 3x. Each limit is individually respected, each layer's unit tests assert "at most 3 attempts" and pass, and one user click becomes 27 backend calls during a 30 second outage, because the multiplication only exists across layers. The backend was sized for 3x load. It cannot come back up under 27x, so the retries that were supposed to ride out the outage are now the outage.

The fix is an attempt baton threaded through the chain. The root grants a total budget of retries. Every retry, at any layer, for any operation in the tree, consumes one unit from that shared allowance. A layer holding an exhausted baton fails fast instead of retrying: the request header carries the remaining budget downstream, and a response header carries consumption back up.

The unit of account is a retry, not a call. First attempts are never charged, because they are the irreducible work of serving the request. What the budget bounds is amplification: the calls that exist only because something failed. With a budget of 4, the tree above makes at most 5 backend calls instead of 27, and the test suite pins both numbers exactly.

```ts
// Edge (root of the request):
const budget = retryBudget(4);
await attempt(budget, async () => {
  const res = await fetch(url, { headers: { [HEADER_NAME]: budget.toHeader() } });
  budget.reconcile(res.headers.get(CONSUMED_HEADER_NAME));
  if (!res.ok) throw new Upstream5xx(res);
  return res;
}, { retryOn: (e) => e instanceof Upstream5xx, retries: 2 });

// Any downstream service:
const baton = header ? parseBaton(header) : retryBudget(2); // explicit fallback, never implicit
// ... use attempt(baton, ...) exactly as above, and on the way out:
res.setHeader(CONSUMED_HEADER_NAME, baton.consumedHeader());
```

`toHeader()` serializes the remaining budget at the moment of the call, so when it is invoked inside the attempt, each retry naturally advertises the post-consumption remainder rather than a stale snapshot.

## A counter in a header is not a budget

The obvious implementation is an `x-retry-count` header: increment on retry, refuse above a limit. It fails silently, in both directions, because a counter has no notion of which logical operation it is counting.

- A retry that lands on a different replica or URL looks like a new request. If the counter is keyed by target, it resets, and the storm is back with better camouflage.
- A genuinely new child operation (the gateway calls the auth service and then the data service) is not a retry of anything. If one counter covers the whole request, the auth call's retries eat the data call's allowance, and a child operation can arrive pre-exhausted having never been tried once.

retry-lineage refuses to infer identity from transport details. Identity is structural: a retry is a re-execution inside one `attempt()` call, no matter where it lands; a new operation is a new `attempt()` call, whose first execution is always free. New operations never get a fresh budget either. They share the pool they were born into, or receive an explicit slice:

```ts
const enrichment = budget.carve(1);  // this optional call may retry once, at most
try {
  await attempt(enrichment, () => fetchRecommendations(id), { retryOn: isTransient });
} finally {
  enrichment.release();              // hand the unspent remainder back
}
```

`carve` debits the parent the moment it grants, because a unit promised to two owners is the double-spend that turns a bounded budget back into a storm.

## Fanout re-multiplies what the chain just fixed

A gateway fanning one request out to 5 shards writes 5 headers before any shard has failed. Sending each shard the full remainder promises the same retries five times over: 5 shards times 3 local retries is 15 retries from a baton that said 4. Every shard behaved; the fanout lied.

`split()` is the honest version. It divides the remainder so every unit belongs to exactly one shard, with an optional reserve the gateway keeps for retrying the whole fanout:

```ts
const slices = budget.split(5, { reserve: 1 });
// remaining 4, reserve 1 -> slices of [1, 1, 1, 0, 0], gateway keeps 1
await Promise.all(slices.map((slice, i) => callShard(i, slice.toHeader())));
```

The remainder of an uneven division goes to the earliest children, deterministically, so an incident reproduces the same way twice.

## The response path carries what the request path cannot

At the moment an attempt is issued, the upstream cannot know how many retries the downstream will burn while handling it. That information only exists later, so it travels on the response: `consumedHeader()` reports everything charged to a baton, including everything its own downstreams reported, and `reconcile()` debits the caller's pool by it. With reconciliation wired, the bound is strict: total retries in the tree never exceed the root grant, and the accounting chains through any depth.

Without it, the module still works, but the bound weakens: each hop re-grants budget its downstream already spent, and stacked local caps creep back toward their product. The test suite pins the exact numbers for a three-layer outage with a budget of 4 and local caps of 3 attempts: 5 backend calls with reconciliation, 23 without, 27 naive. If you cannot touch response headers, carve explicit slices per hop instead; if you can, wire the one header.

A missing consumed header is not an error (the downstream simply does not participate), but a present one is verified: the lineage id must match, and a claim larger than what the baton could have granted is refused, because either means a response was wired to the wrong request.

## Refusing ambiguity

A guessed budget re-enables the storm at the worst possible moment, so this module does not guess:

- `parseBaton` validates every field, refuses unknown fields, duplicate fields, non-integer numbers, out-of-range budgets, and unknown wire versions, each with an error saying what to fix.
- A depth counter increments at every hop and is refused past 64, which turns a mesh forwarding loop into a loud failure at the hop that closed the cycle.
- `retryOn` has no default. "Retry everything" retries your own TypeErrors and possibly-landed writes; "retry nothing" makes the budget decorative. The classifier must also return a literal boolean: truthiness coercion would turn a forgotten return statement into "never retry".
- `RetryBudget` cannot be constructed directly. Budget exists only because a root granted it or a parent was debited for it; the exhaustion guarantee rests on there being no mint.

Exhaustion itself is a distinct type, `RetryBudgetExhaustedError`, with the underlying failure attached as `cause`. The distinction matters: the correct reaction to it is to stop retrying at every layer, not to try harder.

## Known limitations

**The strict bound requires the response header.** The request baton alone cannot see downstream consumption, so without `reconcile()` the guarantee degrades as quantified above. This is a property of the information flow, not of this implementation; no request-only scheme can do better without pessimistic pre-splitting, which `carve` and `split` provide.

**Reconciling the same response twice double-debits.** The consumed header carries no nonce, so `reconcile()` cannot distinguish a replayed report from a new one. The failure direction is safe (the pool shrinks, never grows), but keep the call in exactly one place per response.

**The header is advisory, not authenticated.** A compromised or buggy hop can write any budget it likes into the header it forwards. `MAX_BUDGET` caps the damage at parse time, but the mechanism assumes cooperating services inside one system, not mutually distrusting parties.

**This is a per-request budget, not a global rate limiter.** It bounds amplification within one request tree. A thousand independent requests each carry their own budget, so it complements, rather than replaces, service-level retry throttling and circuit breakers.

**In-process sharing relies on the single-threaded event loop.** `tryConsume` is atomic because check and decrement happen in one synchronous step. Sharing one baton across worker threads is not supported; serialize across the boundary with `toHeader()` like any other boundary.

## Test

```bash
npm install
npm test   # 82 tests: the 27-call storm, fanout re-multiplication, wire strictness, exhaustion semantics
```

## License

MIT
