import axios from "axios";
import { TARGET_BASE, httpsAgent, httpAgent } from "../config/hosts.js";
import { telemetry } from "./telemetryService.js";

axios.defaults.httpsAgent = httpsAgent;
axios.defaults.httpAgent = httpAgent;

// ============================================================================
// Multi-Provider, Multi-Account Equal Load Balancer + Dedicated Odds-Only Pool
// 6 Providers (Nice444, Shan444, Boat444, Startexch99, CBTFexchange, Asstarplay)
// ============================================================================

export const SHAN444_BASE = "https://shan444.com";
export const BOAT444_BASE = "https://boat444.com";
export const STARTEXCH_BASE = "https://startexch99.com";
export const STARTEXCH_CASINO_BASE = "https://casino.startexch99.com";
export const CBTF_BASE = "https://cbtfexchange.com";
export const ASSTARPLAY_BASE = "https://asstarplay.com";
export const ASSTARPLAY_CASINO_BASE = "https://casino.asstarplay.com";

// 4 Load-Balanced Accounts per Provider (from verified Casinotv pool)
export const NICE444_ACCOUNTS = [
  { userName: "mohitk99", password: "Abcd123" },
  { userName: "sameerk77", password: "Abcd123" },
  { userName: "wasimhz", password: "Abcd123" },
  { userName: "priyamk99", password: "Abcd123" },
];

export const SHAN444_ACCOUNTS = [
  { userName: "akashi", password: "Abcd123" },
  { userName: "anshk", password: "Abcd123" },
  { userName: "kumark", password: "Abcd123" },
  { userName: "varsha", password: "Abcd123" },
];

export const BOAT444_ACCOUNTS = [
  { userName: "ahamkumar", password: "Asdf123" },
  { userName: "nikhil89", password: "Asdf123" },
  { userName: "ritukumari", password: "Asdf123" },
  { userName: "surajkumar1", password: "Asdf123" },
];

export const STARTEXCH_ACCOUNTS = [
  { userName: "smdemo", password: "Asdf12345" },
  { userName: "suraj01s", password: "Asdf12345" },
  { userName: "santosh01s", password: "Asdf12345" },
];

export const CBTF_ACCOUNTS = [
  { userName: "pridev", password: "Asdf1234", siteKey: "2" },
  { userName: "khans12", password: "Asdf1234", siteKey: "2" },
  { userName: "warsa12", password: "Asdf1234", siteKey: "2" },
];
export const CBTF_ACCOUNT = CBTF_ACCOUNTS[0];

export const ASSTARPLAY_ACCOUNTS = [
  { userName: "zak1984", password: "Asdf123" },
];

function createSessionState(acc) {
  return {
    userName: acc.userName,
    password: acc.password,
    siteKey: acc.siteKey || null,
    token: null,
    intCasino: null,
    userDetail: null,
    tokenExpiry: 0,
    lastLoginTime: 0,
    failedAttempts: 0,
    disabledUntil: 0,
    loginPromise: null,
  };
}

function createProviderPool({ key, name, base, accounts, oddsAccount = null, includeIpInfo = true }) {
  return {
    key,
    name,
    base,
    includeIpInfo,
    sessions: accounts.map(createSessionState),
    oddsSession: oddsAccount ? createSessionState(oddsAccount) : null,
    cursor: 0,
    lastRequestAt: 0,
  };
}

const PROVIDER_POOLS = {
  nice444: createProviderPool({
    key: "nice444",
    name: "Nice444",
    base: TARGET_BASE,
    accounts: NICE444_ACCOUNTS,
    // Dedicated Odds-Only account (isolated from casino/stream traffic)
    oddsAccount: { userName: "nityasingh", password: "Abcd123" },
  }),
  shan444: createProviderPool({
    key: "shan444",
    name: "Shan444",
    base: SHAN444_BASE,
    accounts: SHAN444_ACCOUNTS,
    oddsAccount: { userName: "sapank", password: "Abcd123" },
  }),
  boat444: createProviderPool({
    key: "boat444",
    name: "Boat444",
    base: BOAT444_BASE,
    accounts: BOAT444_ACCOUNTS,
    oddsAccount: { userName: "kumarsurya", password: "Asdf123" },
  }),
  startexch99: createProviderPool({
    key: "startexch99",
    name: "Startexch99",
    base: STARTEXCH_BASE,
    accounts: STARTEXCH_ACCOUNTS,
    includeIpInfo: false,
  }),
  cbtfexchange: createProviderPool({
    key: "cbtfexchange",
    name: "CBTFexchange",
    base: CBTF_BASE,
    accounts: CBTF_ACCOUNTS,
    includeIpInfo: false,
  }),
  asstarplay: createProviderPool({
    key: "asstarplay",
    name: "Asstarplay",
    base: ASSTARPLAY_BASE,
    accounts: ASSTARPLAY_ACCOUNTS,
  }),
};

async function loginPoolAccount(pool, session, forceRefresh = false) {
  if (!session) return null;
  if (session.disabledUntil && Date.now() < session.disabledUntil) {
    return null;
  }
  if (!forceRefresh && session.token && Date.now() < session.tokenExpiry) {
    return session.token;
  }
  if (session.token && Date.now() - session.lastLoginTime < 45000) {
    return session.token;
  }
  if (session.loginPromise) {
    return session.loginPromise;
  }

  session.loginPromise = (async () => {
    try {
      const payload = {
        userName: session.userName,
        password: session.password,
      };
      if (session.siteKey) payload.siteKey = session.siteKey;
      if (pool.includeIpInfo) payload.ipInfo = {};

      const res = await axios.post(
        `${pool.base}/app/users/userLogin`,
        payload,
        {
          headers: {
            "Content-Type": "application/json",
            Origin: pool.base,
            Referer: `${pool.base}/`,
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
          },
          timeout: 7000,
        },
      );

      if (res.data?.data?.accessToken) {
        session.token = res.data.data.accessToken;
        session.intCasino = res.data.data.intCasino || null;
        session.userDetail = res.data.data.userDetail || null;
        session.tokenExpiry = Date.now() + 30 * 60 * 1000;
        session.lastLoginTime = Date.now();
        session.failedAttempts = 0;
        session.disabledUntil = 0;
        telemetry.recordAuthAttempt(pool.key, true);
        telemetry.recordUpstreamHit(
          pool.name,
          `/app/users/userLogin (${session.userName})`,
          200,
          180,
        );
        return session.token;
      }
    } catch (err) {
      session.failedAttempts = (session.failedAttempts || 0) + 1;
      const status = err.response?.status;
      const msg = err.response?.data?.meta?.message || err.message;
      console.error(
        `Error logging in ${pool.name} account ${session.userName} (Status ${status}): ${msg}`,
      );

      if (status === 401 || status === 422 || session.failedAttempts >= 3) {
        session.disabledUntil = Date.now() + 5 * 60 * 1000;
        session.token = null;
      }
      telemetry.recordAuthAttempt(pool.key, false, msg);
    } finally {
      session.loginPromise = null;
    }
    return session.token;
  })();

  return session.loginPromise;
}

async function getTokenFromPool(pool, forceRefresh = false, mode = "general") {
  const now = Date.now();

  // Dedicated Odds-Only account first for odds/market requests (keeps odds isolated from casino/stream)
  if (mode === "odds" && pool.oddsSession) {
    const oddsAcc = pool.oddsSession;
    if (!oddsAcc.disabledUntil || now >= oddsAcc.disabledUntil) {
      if (!forceRefresh && oddsAcc.token && now < oddsAcc.tokenExpiry) {
        return oddsAcc.token;
      }
      const oddsTok = await loginPoolAccount(pool, oddsAcc, forceRefresh);
      if (oddsTok) return oddsTok;
    }
  }

  const active = pool.sessions.filter(
    (s) => !s.disabledUntil || now >= s.disabledUntil,
  );
  const candidates = active.length > 0 ? active : pool.sessions;
  const startIdx = pool.cursor % candidates.length;
  pool.cursor = (pool.cursor + 1) % candidates.length;

  for (let i = 0; i < candidates.length; i++) {
    const acc = candidates[(startIdx + i) % candidates.length];
    if (!forceRefresh && acc.token && now < acc.tokenExpiry) {
      return acc.token;
    }
    const tok = await loginPoolAccount(pool, acc, forceRefresh && i === 0);
    if (tok) return tok;
  }

  return null;
}

function markPoolTokenInvalid(pool, token) {
  if (!token) return;
  const all = pool.oddsSession ? [pool.oddsSession, ...pool.sessions] : pool.sessions;
  for (const s of all) {
    if (s.token === token) {
      s.token = null;
      s.tokenExpiry = 0;
    }
  }
}

let tokenRetryTimer = null;
export const scheduleTokenRetry = () => {
  if (tokenRetryTimer) return;
  tokenRetryTimer = setTimeout(async () => {
    tokenRetryTimer = null;
    for (const pool of Object.values(PROVIDER_POOLS)) {
      const s = pool.sessions[0];
      if (s && (!s.token || Date.now() >= s.tokenExpiry)) {
        await loginPoolAccount(pool, s, false);
      }
    }
  }, 5000);
};

// Public token getters (equal round-robin per provider)
export const getDemoToken = (forceRefresh = false, mode = "general") =>
  getTokenFromPool(PROVIDER_POOLS.nice444, forceRefresh, mode);

export const getShan444Token = (forceRefresh = false, mode = "general") =>
  getTokenFromPool(PROVIDER_POOLS.shan444, forceRefresh, mode);

export const getBoat444Token = (forceRefresh = false, mode = "general") =>
  getTokenFromPool(PROVIDER_POOLS.boat444, forceRefresh, mode);

export const getStartexchToken = (forceRefresh = false, mode = "general") =>
  getTokenFromPool(PROVIDER_POOLS.startexch99, forceRefresh, mode);

export const getCbtfToken = (forceRefresh = false, mode = "general") =>
  getTokenFromPool(PROVIDER_POOLS.cbtfexchange, forceRefresh, mode);

export const getAsstarplayToken = (forceRefresh = false, mode = "general") =>
  getTokenFromPool(PROVIDER_POOLS.asstarplay, forceRefresh, mode);

export const getCachedIntCasinoToken = () => {
  const active =
    PROVIDER_POOLS.nice444.sessions.find(
      (s) => s.token && Date.now() < s.tokenExpiry,
    ) || PROVIDER_POOLS.nice444.sessions[0];
  return active?.intCasino || null;
};

export const getCachedUserDetail = () => {
  const active =
    PROVIDER_POOLS.nice444.sessions.find(
      (s) => s.token && Date.now() < s.tokenExpiry,
    ) || PROVIDER_POOLS.nice444.sessions[0];
  return active?.userDetail || null;
};

export const getStealthHeaders = (customHeaders = {}) => {
  const persona = telemetry?.getCurrentPersona
    ? telemetry.getCurrentPersona()
    : {
        ip: "103.21.124.5",
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        secPlatform: '"Windows"',
      };

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9,hi;q=0.8",
    Origin: TARGET_BASE,
    Referer: `${TARGET_BASE}/`,
    "User-Agent": persona.userAgent,
    "sec-ch-ua":
      '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
    "sec-ch-ua-mobile": persona.secPlatform.includes("Android") ? "?1" : "?0",
    "sec-ch-ua-platform": persona.secPlatform,
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
    Priority: "u=1, i",
    "X-Forwarded-For": persona.ip,
    "CF-Connecting-IP": persona.ip,
    "X-Real-IP": persona.ip,
    "True-Client-IP": persona.ip,
    ...customHeaders,
  };

  // Equal round-robin across Nice444's active 4-account tokens
  const pool = PROVIDER_POOLS.nice444;
  const validSessions = pool.sessions.filter(
    (s) => s.token && Date.now() < s.tokenExpiry,
  );
  let activeToken = null;
  if (validSessions.length > 0) {
    const session = validSessions[pool.cursor % validSessions.length];
    pool.cursor = (pool.cursor + 1) % validSessions.length;
    activeToken = session.token;
  } else {
    activeToken = pool.sessions.find((s) => s.token)?.token || null;
  }

  if (activeToken && !headers["Authorization"]) {
    headers["Authorization"] = `Bearer ${activeToken}`;
  }
  return headers;
};

// 6-Way Equal Load Balancing Provider Pointer
let globalProviderIndex = 0;

// Bounded Tree Response Cache + Single-Flight Map ("Ek Tandi -> Baaki Saare Patti")
// All concurrent clients share 1 single upstream request and get served from server RAM!
const LKG_CACHE_MAX = 300;
const LKG_CACHE_TTL_MS = 15 * 60 * 1000;
const BLOCK_COOLDOWN_MS = 2 * 60 * 1000;
const PROVIDER_MIN_INTERVAL_MS = 500; // Human-paced gap per provider (spread across 6 providers = ~3s/provider)
const lkgResponseCache = new Map();
const treeResponseCache = new Map(); // cacheKey -> { result, expiresAt }
const inFlightProxyRequests = new Map(); // cacheKey -> Promise
const localProviderHealth = new Map(); // pKey -> { isBlocked, blockedAt, consecutiveErrors }

function getTreeTtlMs(endpoint = "") {
  if (endpoint.includes("allEventsList")) return 15000;
  if (endpoint.includes("getMarketsEventList")) return 500; // Sub-second live odds!
  if (endpoint.includes("exchangeNews")) return 30000;
  return 1500;
}

function getLocalHealth(pKey) {
  if (!localProviderHealth.has(pKey)) {
    localProviderHealth.set(pKey, { isBlocked: false, blockedAt: 0, consecutiveErrors: 0 });
  }
  return localProviderHealth.get(pKey);
}

function saveLkgCache(cacheKey, provider, data) {
  if (lkgResponseCache.size >= LKG_CACHE_MAX && !lkgResponseCache.has(cacheKey)) {
    const oldestKey = lkgResponseCache.keys().next().value;
    if (oldestKey) lkgResponseCache.delete(oldestKey);
  }
  lkgResponseCache.set(cacheKey, { provider, data, cachedAt: Date.now() });
}

export const proxyRequest = async (endpoint, payload = {}, method = "POST") => {
  const cacheKey = `${method}:${endpoint}:${JSON.stringify(payload || {})}`;
  const treeTtlMs = getTreeTtlMs(endpoint);

  // 1. Tree Cache: Serve all clients instantly from server RAM without hitting provider
  const treeHit = treeResponseCache.get(cacheKey);
  if (treeHit && Date.now() < treeHit.expiresAt) {
    return { ...treeHit.result, cached: true, latency: 0 };
  }

  // 2. Single-Flight Trunk: 1000 simultaneous clients = only 1 upstream request
  if (inFlightProxyRequests.has(cacheKey)) {
    return inFlightProxyRequests.get(cacheKey);
  }

  const runTask = (async () => {
  const persona = telemetry?.getCurrentPersona
    ? telemetry.getCurrentPersona()
    : {
        ip: "103.21.124.5",
        userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        secPlatform: '"Windows"',
      };

  const configured = (telemetry?.routingConfig?.sportsProvider || "AUTO").toUpperCase();
  const isOddsRequest =
    endpoint.includes("/markets/") || endpoint.includes("/matchodds/");
  const mode = isOddsRequest ? "odds" : "general";

  const makeProviderEntry = (pool, useStealth = false) => ({
    id: pool.key.toUpperCase(),
    pool,
    name: pool.name,
    base: pool.base,
    getToken: (force = false) => getTokenFromPool(pool, force, mode),
    buildHeaders: (tok) =>
      useStealth
        ? {
            ...getStealthHeaders(),
            Origin: pool.base,
            Referer: `${pool.base}/`,
            Authorization: tok ? `Bearer ${tok}` : undefined,
          }
        : {
            "Content-Type": "application/json",
            Accept: "application/json, text/plain, */*",
            Origin: pool.base,
            Referer: `${pool.base}/`,
            "User-Agent": persona.userAgent,
            "X-Forwarded-For": persona.ip,
            Authorization: tok ? `Bearer ${tok}` : undefined,
          },
    buildPayload: (p) => ({ key: "2", ...p }),
  });

  // 6 Providers in Equal Rotation: Nice444, Shan444, Boat444, Startexch99, CBTFexchange, Asstarplay
  const providers = [
    makeProviderEntry(PROVIDER_POOLS.nice444, true),
    makeProviderEntry(PROVIDER_POOLS.shan444, false),
    makeProviderEntry(PROVIDER_POOLS.boat444, false),
    makeProviderEntry(PROVIDER_POOLS.startexch99, false),
    makeProviderEntry(PROVIDER_POOLS.cbtfexchange, false),
    makeProviderEntry(PROVIDER_POOLS.asstarplay, false),
  ];

  let executionOrder = [];
  const pinnedIdx = providers.findIndex((p) => p.id === configured);
  if (pinnedIdx >= 0) {
    executionOrder = [
      providers[pinnedIdx],
      ...providers.filter((_, idx) => idx !== pinnedIdx),
    ];
  } else {
    // AUTO: 6-way equal round-robin across all provider URLs
    const startIdx = globalProviderIndex % providers.length;
    globalProviderIndex = (globalProviderIndex + 1) % providers.length;
    executionOrder = providers.map(
      (_, idx) => providers[(startIdx + idx) % providers.length],
    );

    const nowTs = Date.now();
    executionOrder.sort((a, b) => {
      const aKey = a.id.toLowerCase();
      const bKey = b.id.toLowerCase();
      const aLocal = getLocalHealth(aKey);
      const bLocal = getLocalHealth(bKey);
      const aHealth = telemetry?.providerHealth?.[aKey] || aLocal;
      const bHealth = telemetry?.providerHealth?.[bKey] || bLocal;

      for (const h of [aLocal, bLocal, telemetry?.providerHealth?.[aKey], telemetry?.providerHealth?.[bKey]]) {
        if (h?.isBlocked && h.blockedAt && nowTs - h.blockedAt > BLOCK_COOLDOWN_MS) {
          h.isBlocked = false;
          h.status = "RECOVERING";
        }
      }
      const aBlocked = aHealth?.isBlocked || aLocal.isBlocked ? 1 : 0;
      const bBlocked = bHealth?.isBlocked || bLocal.isBlocked ? 1 : 0;
      if (aBlocked !== bBlocked) return aBlocked - bBlocked;
      // Prefer providers that have rested >= PROVIDER_MIN_INTERVAL_MS (human-paced traffic)
      const aCooling = nowTs - (a.pool.lastRequestAt || 0) < PROVIDER_MIN_INTERVAL_MS ? 1 : 0;
      const bCooling = nowTs - (b.pool.lastRequestAt || 0) < PROVIDER_MIN_INTERVAL_MS ? 1 : 0;
      return aCooling - bCooling;
    });
  }

  let lastError = null;
  let lastStatus = 500;

  // Execute with Instant Auto-Failover across all 6 providers & their 4-ID pools
  for (let i = 0; i < executionOrder.length; i++) {
    const p = executionOrder[i];
    const pKey = p.id.toLowerCase();
    const startTime = Date.now();
    const localH = getLocalHealth(pKey);

    for (let authAttempt = 0; authAttempt < 2; authAttempt++) {
      let token = null;
      try {
        token = await p.getToken(authAttempt > 0);
        if (!token) {
          throw new Error(`${p.name} auth token unavailable`);
        }

        const headers = p.buildHeaders(token);
        const data = p.buildPayload(payload);
        const url = `${p.base}${endpoint}`;
        p.pool.lastRequestAt = Date.now();

        const response = await axios({
          method,
          url,
          data,
          headers,
          httpsAgent,
          timeout: 5500,
        });

        if (response.status >= 200 && response.status < 400 && response.data) {
          localH.consecutiveErrors = 0;
          localH.isBlocked = false;
          localH.blockedAt = 0;
          if (telemetry?.providerHealth?.[pKey]) {
            telemetry.providerHealth[pKey].consecutiveErrors = 0;
            telemetry.providerHealth[pKey].isBlocked = false;
            telemetry.providerHealth[pKey].blockedAt = null;
            telemetry.providerHealth[pKey].status = "HEALTHY";
          }
          saveLkgCache(cacheKey, p.name, response.data);
          telemetry.recordUpstreamHit(
            p.name,
            endpoint,
            response.status,
            Date.now() - startTime,
          );
          const okResult = {
            success: true,
            statusCode: response.status,
            latency: Date.now() - startTime,
            provider: p.name,
            data: response.data,
          };
          if (treeResponseCache.size >= LKG_CACHE_MAX) {
            const oldestTreeKey = treeResponseCache.keys().next().value;
            if (oldestTreeKey) treeResponseCache.delete(oldestTreeKey);
          }
          treeResponseCache.set(cacheKey, {
            result: okResult,
            expiresAt: Date.now() + treeTtlMs,
          });
          return okResult;
        }
        break;
      } catch (err) {
        lastStatus = err.response?.status || 500;
        lastError = err.response?.data || err.message;

        // If token expired (401), invalidate this token and rotate to next account/fresh token once
        if (lastStatus === 401 && authAttempt === 0) {
          markPoolTokenInvalid(p.pool, token);
          continue;
        }

        const isBlocked = lastStatus === 422 || lastStatus === 403 || lastStatus === 429;
        console.warn(
          `[ProxyRequest] ${p.name} failed on ${endpoint} (Status: ${lastStatus}): ${err.message}. Shifting to next provider...`,
        );

        localH.consecutiveErrors++;
        if (isBlocked || localH.consecutiveErrors >= 3) {
          localH.isBlocked = true;
          localH.blockedAt = Date.now();
        }
        if (telemetry?.providerHealth?.[pKey]) {
          telemetry.providerHealth[pKey].consecutiveErrors++;
          if (isBlocked) {
            telemetry.providerHealth[pKey].isBlocked = true;
            telemetry.providerHealth[pKey].blockedAt = Date.now();
            telemetry.providerHealth[pKey].status = "BLOCKED";
            telemetry.triggerAutoFailover(pKey, `${p.name} returned HTTP ${lastStatus}`);
          }
        }
        break;
      }
    }
  }

  // Last-Known-Good fallback if all 6 providers experienced a simultaneous transient blip
  const cachedLkg = lkgResponseCache.get(cacheKey);
  if (cachedLkg && Date.now() - cachedLkg.cachedAt < LKG_CACHE_TTL_MS) {
    return {
      success: true,
      statusCode: 200,
      latency: 1,
      provider: `${cachedLkg.provider} (Shield Cache)`,
      staleFallback: true,
      data: cachedLkg.data,
    };
  }

  return {
    success: false,
    statusCode: lastStatus,
    error: lastError || "All 6 providers timed out",
  };
  })();

  inFlightProxyRequests.set(cacheKey, runTask);
  try {
    return await runTask;
  } finally {
    inFlightProxyRequests.delete(cacheKey);
  }
};
