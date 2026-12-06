import os from "os";
import Redis from "ioredis";

const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const CACHE_PREFIX = "univ:dist:v1:";
const LOCK_PREFIX = "univ:lock:v1:";
const PUBSUB_CHANNEL = "univ:pub:updates:v1";
const HOT_CHANNEL = "univ:pub:hot:v1";
const AUTH_CHANNEL = "univ:pub:auth:v1";

/**
 * Real-Time Redis + Pub/Sub Single-Origin Distributor
 *
 * Architecture:
 * - L1 In-Worker RAM Cache (<0.05ms read latency, zero JSON parse on read)
 * - Redis Shared Store + Pub/Sub (<0.5ms broadcast across all 8 Node workers)
 * - Distributed Single-Flight Lock (Redis SET NX + Pub/Sub waiter -> only 1 request goes upstream)
 * - Leader-Only Real-Time Background Streamer (keeps active matches/tables fresh before clients ask -> zero 0.1s delay)
 */
class DistributorService {
  constructor() {
    this.l1Cache = new Map(); // key -> { data, updatedAt, expiresAt }
    this.localInFlight = new Map();
    this.pubSubWaiters = new Map(); // key -> Set<resolveFn>
    this.hotStreams = new Map(); // key -> { streamIntervalMs, ttlMs, fetcher, lastActiveAt, running, lastRefreshAt }
    this.streamFactories = []; // [{ prefix, factoryFn }]
    this.authListeners = new Set();
    this.hotTouchThrottle = new Map(); // key -> lastSentTs
    this.l1MaxEntries = 500;

    this.redisConnected = false;
    this.pubSubReady = false;
    this.redis = null;
    this.sub = null;

    this.stats = {
      l1Hits: 0,
      redisHits: 0,
      coalescedHits: 0,
      upstreamFetches: 0,
      pubSubPublished: 0,
      pubSubReceived: 0,
      leaderRefreshes: 0,
    };

    this.isLeader =
      process.env.CLUSTER_MANAGED !== "1" || process.env.CLUSTER_SOCKET_LEADER === "1";

    if (!process.env.VERCEL) {
      this._initRedis();
      this._initClusterLeadershipListener();
      this._startLeaderStreamLoop();
      this._startCleanupLoop();
    }
  }

  _initRedis() {
    try {
      const commonOpts = {
        lazyConnect: false,
        maxRetriesPerRequest: 1,
        enableReadyCheck: true,
        connectTimeout: 2000,
        retryStrategy: (times) => Math.min(times * 500, 5000),
      };

      this.redis = new Redis(REDIS_URL, commonOpts);
      this.sub = new Redis(REDIS_URL, commonOpts);

      this.redis.on("ready", () => {
        this.redisConnected = true;
      });
      this.redis.on("error", () => {
        this.redisConnected = false;
      });
      this.redis.on("close", () => {
        this.redisConnected = false;
      });

      this.sub.on("ready", async () => {
        try {
          await this.sub.subscribe(PUBSUB_CHANNEL, HOT_CHANNEL, AUTH_CHANNEL);
          this.pubSubReady = true;
        } catch (e) {
          this.pubSubReady = false;
        }
      });
      this.sub.on("error", () => {
        this.pubSubReady = false;
      });
      this.sub.on("close", () => {
        this.pubSubReady = false;
      });

      this.sub.on("message", (channel, rawMsg) => {
        if (channel === PUBSUB_CHANNEL) {
          this._handlePubSubUpdate(rawMsg);
        } else if (channel === HOT_CHANNEL && this.isLeader) {
          this._handleRemoteHotTouch(rawMsg);
        } else if (channel === AUTH_CHANNEL) {
          this._handleAuthUpdateRaw(rawMsg);
        }
      });
    } catch (e) {
      this.redisConnected = false;
      this.pubSubReady = false;
    }
  }

  _initClusterLeadershipListener() {
    if (typeof process.on !== "function") return;
    process.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "CLUSTER_ROLE") {
        this.isLeader = Boolean(msg.leader);
      } else if (msg.type === "DIST_STATE_SYNC" && msg.key) {
        this._applyL1Cache(msg.key, msg.data, msg.ttlMs, msg.ts);
        this._resolveWaiters(msg.key, msg.data);
      } else if (msg.type === "AUTH_TOKEN_SYNC" && msg.key) {
        this._notifyAuthListeners(msg.key, msg.value);
      }
    });
  }

  registerStreamFactory(prefix, factoryFn) {
    if (!prefix || typeof factoryFn !== "function") return;
    if (!this.streamFactories.some((f) => f.prefix === prefix)) {
      this.streamFactories.push({ prefix, factoryFn });
    }
  }

  _resolveFactoryForKey(key) {
    for (const item of this.streamFactories) {
      if (key.startsWith(item.prefix)) {
        return item.factoryFn(key);
      }
    }
    return null;
  }

  onAuthUpdate(listener) {
    if (typeof listener === "function") {
      this.authListeners.add(listener);
    }
  }

  _notifyAuthListeners(key, value) {
    for (const fn of this.authListeners) {
      try {
        fn(key, value);
      } catch (e) {}
    }
  }

  _handleAuthUpdateRaw(rawMsg) {
    try {
      const parsed = JSON.parse(rawMsg);
      if (parsed?.key && parsed.value) {
        this._notifyAuthListeners(parsed.key, parsed.value);
      }
    } catch (e) {}
  }

  async publishAuthSession(key, value, ttlMs = 1500000) {
    this._notifyAuthListeners(key, value);
    if (this.redisConnected && this.redis) {
      try {
        const envelope = JSON.stringify({ key, value, ts: Date.now() });
        await Promise.all([
          this.redis.set(`${CACHE_PREFIX}${key}`, JSON.stringify(value), "PX", ttlMs),
          this.redis.publish(AUTH_CHANNEL, envelope),
        ]);
        return true;
      } catch (e) {}
    }
    if (typeof process.send === "function" && process.env.CLUSTER_MANAGED === "1") {
      try {
        process.send({ type: "AUTH_TOKEN_SYNC", key, value });
      } catch (e) {}
    }
    return false;
  }

  _applyL1Cache(key, data, ttlMs, ts = Date.now()) {
    if (!this.l1Cache.has(key) && this.l1Cache.size >= this.l1MaxEntries) {
      const oldestKey = this.l1Cache.keys().next().value;
      if (oldestKey !== undefined) this.l1Cache.delete(oldestKey);
    }
    this.l1Cache.set(key, {
      data,
      updatedAt: ts,
      expiresAt: ts + Math.max(100, ttlMs),
    });
  }

  _resolveWaiters(key, data) {
    const waiters = this.pubSubWaiters.get(key);
    if (!waiters || waiters.size === 0) return;
    for (const resolveFn of waiters) {
      try {
        resolveFn(data);
      } catch (e) {}
    }
    waiters.clear();
    this.pubSubWaiters.delete(key);
  }

  _handlePubSubUpdate(rawMsg) {
    try {
      const parsed = JSON.parse(rawMsg);
      if (!parsed || !parsed.key) return;
      this.stats.pubSubReceived++;
      this._applyL1Cache(parsed.key, parsed.data, parsed.ttlMs || 1000, parsed.ts || Date.now());
      this._resolveWaiters(parsed.key, parsed.data);
    } catch (e) {}
  }

  _handleRemoteHotTouch(rawMsg) {
    try {
      const parsed = JSON.parse(rawMsg);
      if (!parsed || !parsed.key) return;
      const now = Date.now();
      const stream = this.hotStreams.get(parsed.key);
      if (stream) {
        stream.lastActiveAt = Math.max(stream.lastActiveAt || 0, parsed.ts || now);
        if (parsed.ttlMs) stream.ttlMs = parsed.ttlMs;
        if (parsed.streamIntervalMs) stream.streamIntervalMs = parsed.streamIntervalMs;
      } else if (parsed.streamIntervalMs > 0) {
        const factoryFetcher = this._resolveFactoryForKey(parsed.key);
        if (factoryFetcher) {
          this.hotStreams.set(parsed.key, {
            key: parsed.key,
            ttlMs: parsed.ttlMs || 1000,
            streamIntervalMs: parsed.streamIntervalMs,
            fetcher: factoryFetcher,
            lastActiveAt: parsed.ts || now,
            lastRefreshAt: now,
            running: false,
          });
        }
      }
    } catch (e) {}
  }

  _touchHotStream(key, ttlMs, streamIntervalMs, fetcher) {
    if (!streamIntervalMs || streamIntervalMs <= 0) return;
    const now = Date.now();
    const existing = this.hotStreams.get(key);
    if (existing) {
      existing.lastActiveAt = now;
      if (fetcher) existing.fetcher = fetcher;
      existing.ttlMs = ttlMs;
      existing.streamIntervalMs = streamIntervalMs;
    } else if (this.isLeader) {
      const effectiveFetcher = fetcher || this._resolveFactoryForKey(key);
      if (effectiveFetcher) {
        this.hotStreams.set(key, {
          key,
          ttlMs,
          streamIntervalMs,
          fetcher: effectiveFetcher,
          lastActiveAt: now,
          lastRefreshAt: now,
          running: false,
        });
      }
    }

    // Tell leader across Redis Pub/Sub (throttled every 3s) so stream starts/stays active even if first hit landed on a non-leader worker
    if (!this.isLeader && this.redisConnected && this.redis) {
      const lastPing = this.hotTouchThrottle.get(key) || 0;
      if (now - lastPing > 3000) {
        this.hotTouchThrottle.set(key, now);
        this.redis
          .publish(HOT_CHANNEL, JSON.stringify({ key, ttlMs, streamIntervalMs, ts: now }))
          .catch(() => {});
      }
    }
  }

  _startLeaderStreamLoop() {
    const loop = setInterval(async () => {
      if (!this.isLeader || this.hotStreams.size === 0) return;
      const now = Date.now();
      for (const [key, stream] of this.hotStreams.entries()) {
        // Stop auto-refreshing idle streams after 20 seconds with no client traffic
        if (now - stream.lastActiveAt > 20000) {
          this.hotStreams.delete(key);
          continue;
        }
        if (stream.running || now - stream.lastRefreshAt < stream.streamIntervalMs) {
          continue;
        }
        stream.running = true;
        stream.lastRefreshAt = now;
        Promise.resolve()
          .then(() => stream.fetcher())
          .then(async (freshData) => {
            if (freshData !== undefined && freshData !== null) {
              this.stats.leaderRefreshes++;
              await this.publishResult(key, freshData, stream.ttlMs);
            }
          })
          .catch(() => {})
          .finally(() => {
            stream.running = false;
          });
      }
    }, 200);
    loop.unref?.();
  }

  _startCleanupLoop() {
    const cleanup = setInterval(() => {
      const now = Date.now();
      for (const [k, v] of this.l1Cache.entries()) {
        if (now - v.expiresAt > 120000) {
          this.l1Cache.delete(k);
        }
      }
      for (const [k, ts] of this.hotTouchThrottle.entries()) {
        if (now - ts > 60000) this.hotTouchThrottle.delete(k);
      }
    }, 30000);
    cleanup.unref?.();
  }

  async publishResult(key, data, ttlMs = 1000) {
    const ts = Date.now();
    this._applyL1Cache(key, data, ttlMs, ts);
    this._resolveWaiters(key, data);

    const envelope = JSON.stringify({ key, data, ttlMs, ts, expiresAt: ts + ttlMs });

    if (this.redisConnected && this.redis) {
      try {
        const redisExpireMs = Math.max(ttlMs * 4, 15000);
        await Promise.all([
          this.redis.set(`${CACHE_PREFIX}${key}`, envelope, "PX", redisExpireMs),
          this.redis.publish(PUBSUB_CHANNEL, envelope),
        ]);
        this.stats.pubSubPublished++;
        return;
      } catch (e) {}
    }

    // IPC fallback if Redis is temporarily unavailable
    if (typeof process.send === "function" && process.env.CLUSTER_MANAGED === "1") {
      try {
        process.send({ type: "DIST_STATE_SYNC", key, data, ttlMs, ts });
      } catch (e) {}
    }
  }

  _waitForPubSubOrTimeout(key, timeoutMs = 3000) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const set = this.pubSubWaiters.get(key);
        if (set) {
          set.delete(done);
          if (set.size === 0) this.pubSubWaiters.delete(key);
        }
        resolve(val);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      timer.unref?.();

      let set = this.pubSubWaiters.get(key);
      if (!set) {
        set = new Set();
        this.pubSubWaiters.set(key, set);
      }
      set.add(done);
    });
  }

  /**
   * Primary Single-Origin Distributed Fetch:
   * - Serves from L1 RAM (<0.05ms) when fresh
   * - Falls back to Redis shared cache (<0.5ms)
   * - Coalesces concurrent requests across ALL 8 workers using Redis SET NX lock + Pub/Sub broadcast
   */
  async fetchOrDistribute(
    key,
    ttlMs,
    fetcher,
    { streamIntervalMs = 0, allowStaleOnError = true } = {},
  ) {
    const now = Date.now();

    // 1. Hot L1 RAM Hit (<0.05ms, zero Redis roundtrip)
    const l1 = this.l1Cache.get(key);
    if (l1 && now < l1.expiresAt) {
      this.stats.l1Hits++;
      if (streamIntervalMs > 0) {
        this._touchHotStream(key, ttlMs, streamIntervalMs, fetcher);
      }
      return l1.data;
    }

    // 2. Same-worker in-flight deduplication
    if (this.localInFlight.has(key)) {
      this.stats.coalescedHits++;
      return this.localInFlight.get(key);
    }

    const promise = (async () => {
      try {
        // 3. Check Redis shared cache before hitting provider
        if (this.redisConnected && this.redis) {
          try {
            const raw = await this.redis.get(`${CACHE_PREFIX}${key}`);
            if (raw) {
              const parsed = JSON.parse(raw);
              if (parsed && parsed.data !== undefined && Date.now() < (parsed.expiresAt || 0)) {
                this.stats.redisHits++;
                this._applyL1Cache(key, parsed.data, ttlMs, parsed.ts || Date.now());
                if (streamIntervalMs > 0) {
                  this._touchHotStream(key, ttlMs, streamIntervalMs, fetcher);
                }
                return parsed.data;
              }
            }
          } catch (e) {}
        }

        // 4. Global Single-Flight Lock across all 8 workers via Redis
        let lockAcquired = true;
        const lockKey = `${LOCK_PREFIX}${key}`;
        if (this.redisConnected && this.redis && this.pubSubReady) {
          try {
            const lockRes = await this.redis.set(lockKey, String(process.pid), "PX", 4500, "NX");
            lockAcquired = lockRes === "OK";
          } catch (e) {
            lockAcquired = true;
          }
        }

        if (!lockAcquired) {
          // Another worker is ALREADY fetching this key from provider right now -> wait via Pub/Sub!
          this.stats.coalescedHits++;
          const pubResult = await this._waitForPubSubOrTimeout(key, 3500);
          if (pubResult !== null && pubResult !== undefined) {
            if (streamIntervalMs > 0) {
              this._touchHotStream(key, ttlMs, streamIntervalMs, fetcher);
            }
            return pubResult;
          }
          // Check Redis directly once before falling through
          try {
            const rawRetry = await this.redis.get(`${CACHE_PREFIX}${key}`);
            if (rawRetry) {
              const parsed = JSON.parse(rawRetry);
              if (parsed?.data !== undefined) {
                this._applyL1Cache(key, parsed.data, ttlMs, parsed.ts || Date.now());
                return parsed.data;
              }
            }
          } catch (e) {}
        }

        // 5. Execute upstream fetch ONCE and broadcast to all workers via Redis Pub/Sub
        this.stats.upstreamFetches++;
        try {
          const freshData = await fetcher();
          await this.publishResult(key, freshData, ttlMs);
          if (streamIntervalMs > 0) {
            this._touchHotStream(key, ttlMs, streamIntervalMs, fetcher);
          }
          return freshData;
        } catch (err) {
          if (allowStaleOnError && l1?.data !== undefined) {
            return l1.data;
          }
          throw err;
        } finally {
          if (this.redisConnected && this.redis) {
            this.redis.del(lockKey).catch(() => {});
          }
        }
      } finally {
        this.localInFlight.delete(key);
      }
    })();

    this.localInFlight.set(key, promise);
    return promise;
  }

  /**
   * Direct Redis JSON helper for shared provider auth sessions & persona sync
   */
  async getSharedJson(key) {
    if (!this.redisConnected || !this.redis) return null;
    try {
      const raw = await this.redis.get(`${CACHE_PREFIX}${key}`);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  async setSharedJson(key, value, ttlMs = 1500000) {
    if (!this.redisConnected || !this.redis) return false;
    try {
      await this.redis.set(`${CACHE_PREFIX}${key}`, JSON.stringify(value), "PX", ttlMs);
      return true;
    } catch (e) {
      return false;
    }
  }

  async acquireLock(key, ttlMs = 6000) {
    if (!this.redisConnected || !this.redis) return true;
    try {
      const res = await this.redis.set(`${LOCK_PREFIX}${key}`, String(process.pid), "PX", ttlMs, "NX");
      return res === "OK";
    } catch (e) {
      return true;
    }
  }

  async releaseLock(key) {
    if (!this.redisConnected || !this.redis) return;
    try {
      await this.redis.del(`${LOCK_PREFIX}${key}`);
    } catch (e) {}
  }

  resetStats() {
    this.stats.l1Hits = 0;
    this.stats.redisHits = 0;
    this.stats.coalescedHits = 0;
    this.stats.upstreamFetches = 0;
    this.stats.pubSubPublished = 0;
    this.stats.pubSubReceived = 0;
    this.stats.leaderRefreshes = 0;
  }

  getStatus() {
    return {
      redisConnected: this.redisConnected,
      pubSubReady: this.pubSubReady,
      redisUrl: REDIS_URL.replace(/\/\/([^@]+)@/, "//***@"),
      hostname: os.hostname(),
      l1Entries: this.l1Cache.size,
      activeHotStreams: this.hotStreams.size,
      ...this.stats,
    };
  }
}

export const distributor = new DistributorService();
export default distributor;
