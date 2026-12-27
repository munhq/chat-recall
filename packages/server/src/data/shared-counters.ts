/**
 * The counters and the leases that the replicas of this server share, in Redis
 * (Dragonfly). Each key has the prefix `cr:` and a lifetime.
 *
 * Each change is one Lua script, so two replicas never read the same value and
 * then both write. The caller gives the time in milliseconds.
 */

/** The part of the Redis client that the scripts use. */
export interface ScriptRunner {
  eval(script: string, keys: number, ...args: Array<string | number>): Promise<unknown>; // desk: allow Q-SEC-3 this is the Redis command EVAL, and its scripts are constants of this file
}

/** KEYS: bucket. ARGV: capacity, tokens per second, cost, now. Gives `{allowed, tokens}`. */
const BUCKET = `
local cap, rate, cost, now = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens, ts = tonumber(b[1]), tonumber(b[2])
if not tokens or not ts then tokens, ts = cap, now end
if now < ts then now = ts end
tokens = math.min(cap, tokens + (now - ts) / 1000 * rate)
local allowed = 0
if tokens >= cost then tokens = tokens - cost; allowed = 1 end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', string.format('%d', now))
redis.call('PEXPIRE', KEYS[1], math.ceil(cap / math.max(rate, 0.000001) * 1000) + 1000)
return { allowed, tostring(tokens) }`;

/** Take `cost` tokens from a bucket. A bucket that is full again expires. */
export async function takeTokens(
  redis: ScriptRunner, key: string, capacity: number, refillPerSec: number, cost: number, now = Date.now(),
): Promise<{ allowed: boolean; tokens: number }> {
  const r = (await redis.eval(BUCKET, 1, `cr:rl:${key}`, capacity, refillPerSec, cost, now)) as [number, string];
  return { allowed: Number(r[0]) === 1, tokens: Number(r[1]) };
}

/** KEYS: window. ARGV: window in ms, max, now. Gives `{allowed, wait in ms}`. */
const WINDOW = `
local window, max, now = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local w = redis.call('HMGET', KEYS[1], 'n', 'last')
local n, last = tonumber(w[1]), tonumber(w[2])
if not n or not last or now - last >= window then n, last = 0, now end
if n >= max then return { 0, math.max(0, math.ceil(last + window - now)) } end
redis.call('HSET', KEYS[1], 'n', string.format('%d', n + 1), 'last', string.format('%d', math.max(now, last)))
redis.call('PEXPIRE', KEYS[1], math.ceil(window))
return { 1, 0 }`;

/** Count one request in a window that restarts when no permitted request came for its length. */
export async function countInWindow(
  redis: ScriptRunner, key: string, windowMs: number, max: number, now = Date.now(),
): Promise<{ allowed: boolean; retryAfterMs: number }> {
  const r = (await redis.eval(WINDOW, 1, `cr:auth-rl:${key}`, windowMs, max, now)) as [number, number];
  return { allowed: Number(r[0]) === 1, retryAfterMs: Number(r[1]) };
}

/** A set of leases with a time limit. A lease of a stopped worker ends by itself. */
export interface Leases {
  /** The ids that somebody holds now. */
  held(scope: string): Promise<string[]>;
  /** Take a lease on each id. It gives the ids that the caller got. */
  claim(scope: string, ids: string[], ttlMs: number): Promise<string[]>;
  release(scope: string, ids: string[]): Promise<void>;
}

/** KEYS: leases. ARGV: now. */
const HELD = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
return redis.call('ZRANGE', KEYS[1], 0, -1)`;

/** KEYS: leases. ARGV: now, end of the lease, lifetime, ids. */
const CLAIM = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local got = {}
for i = 4, #ARGV do
  if redis.call('ZADD', KEYS[1], 'NX', ARGV[2], ARGV[i]) == 1 then got[#got + 1] = ARGV[i] end
end
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return got`;

const RELEASE = `
for i = 1, #ARGV do redis.call('ZREM', KEYS[1], ARGV[i]) end
return 1`;

export class RedisLeases implements Leases {
  constructor(private readonly redis: ScriptRunner, private readonly name: string) {}
  private key(scope: string): string { return `cr:lease:${this.name}:${scope}`; }

  async held(scope: string): Promise<string[]> {
    return (await this.redis.eval(HELD, 1, this.key(scope), Date.now())) as string[];
  }
  async claim(scope: string, ids: string[], ttlMs: number): Promise<string[]> {
    if (!ids.length) return [];
    const now = Date.now();
    return (await this.redis.eval(CLAIM, 1, this.key(scope), now, now + ttlMs, ttlMs, ...ids)) as string[];
  }
  async release(scope: string, ids: string[]): Promise<void> {
    if (ids.length) await this.redis.eval(RELEASE, 1, this.key(scope), ...ids);
  }
}
