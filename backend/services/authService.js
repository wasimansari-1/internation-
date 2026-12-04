import axios from "axios";
import { TARGET_BASE, httpsAgent, httpAgent } from "../config/hosts.js";
import { telemetry } from "./telemetryService.js";

axios.defaults.httpsAgent = httpsAgent;
axios.defaults.httpAgent = httpAgent;

// Multi-account load balancing pool for Nice444 (19 verified accounts with single-flight mutex & auto-isolation)
export const NICE444_ACCOUNTS = [
  { userName: "mohitk99", password: "Abcd123" },
  { userName: "sameerk77", password: "Abcd123" },
  { userName: "wasimhz", password: "Abcd123" },
  { userName: "priyamk99", password: "Abcd123" },
  { userName: "nityasingh", password: "Abcd123" },
  { userName: "taniyamirza", password: "Abcd123" },
  { userName: "sanjayk990", password: "Abcd123" },
  { userName: "maheshrana77", password: "Abcd123" },
  { userName: "rahulkumar0", password: "Abcd123" },
  { userName: "rajababu99", password: "Abcd123" },
  { userName: "riyanparag", password: "Abcd123" },
  { userName: "nityaig", password: "Abcd123" },
  { userName: "yasnaya09", password: "Abcd123" },
  { userName: "taniyax7", password: "Abcd123" },
  { userName: "mrsujan", password: "Abcd123" },
  { userName: "ronysingh11", password: "Abcd123" },
  { userName: "harishbabu", password: "Abcd123" },
  { userName: "wasimansari99", password: "Abcd123" },
  { userName: "umeshk55", password: "Abcd123" },
];

const nice444Sessions = NICE444_ACCOUNTS.map((acc) => ({
  userName: acc.userName,
  password: acc.password,
  token: null,
  intCasino: null,
  userDetail: null,
  tokenExpiry: 0,
  lastLoginTime: 0,
  failedAttempts: 0,
  disabledUntil: 0,
  loginPromise: null,
}));

let currentNiceAccountIndex = 0;
let tokenRetryTimer = null;

// Helper to log in a specific Nice444 user session with single-flight lock & auto-isolation
async function loginNiceAccount(session, forceRefresh = false) {
  if (session.disabledUntil && Date.now() < session.disabledUntil) {
    return null;
  }
  if (!forceRefresh && session.token && Date.now() < session.tokenExpiry) {
    return session.token;
  }
  if (session.token && Date.now() - session.lastLoginTime < 60000) {
    return session.token;
  }
  if (session.loginPromise) {
    return session.loginPromise;
  }

  session.loginPromise = (async () => {
    try {
      const res = await axios.post(
        `${TARGET_BASE}/app/users/userLogin`,
        {
          userName: session.userName,
          password: session.password,
          ipInfo: {},
        },
        {
          headers: {
            "Content-Type": "application/json",
            Origin: TARGET_BASE,
            Referer: `${TARGET_BASE}/`,
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
          },
          timeout: 6000,
        },
      );
      if (res.data?.data?.accessToken) {
        session.token = res.data.data.accessToken;
        session.intCasino = res.data.data.intCasino || null;
        session.userDetail = res.data.data.userDetail || null;
        session.tokenExpiry = Date.now() + 60 * 60 * 1000;
        session.lastLoginTime = Date.now();
        session.failedAttempts = 0;
        session.disabledUntil = 0;
        telemetry.recordAuthAttempt("nice444", true);
        telemetry.recordUpstreamHit("Nice444", `/app/users/userLogin (${session.userName})`, 200, 180);
        return session.token;
      }
    } catch (err) {
      session.failedAttempts = (session.failedAttempts || 0) + 1;
      const status = err.response?.status;
      const msg = err.response?.data?.meta?.message || err.message;
      console.error(`Error getting Nice444 token for ${session.userName}:`, msg);
      if (status === 401 || status === 422 || session.failedAttempts >= 3) {
        session.disabledUntil = Date.now() + 15 * 60 * 1000;
        session.token = null;
      }
      telemetry.recordAuthAttempt("nice444", false, msg);
    } finally {
      session.loginPromise = null;
    }
    return session.token;
  })();

  return session.loginPromise;
}

export const scheduleTokenRetry = () => {
  if (tokenRetryTimer) return;
  tokenRetryTimer = setTimeout(async () => {
    tokenRetryTimer = null;
    for (const session of nice444Sessions.slice(0, 3)) {
      if ((!session.disabledUntil || Date.now() >= session.disabledUntil) && (!session.token || Date.now() >= session.tokenExpiry)) {
        await loginNiceAccount(session);
      }
    }
  }, 5000);
};

// Load balanced getDemoToken across healthy Nice444 accounts (reuses warm tokens first!)
export const getDemoToken = async (forceRefresh = false) => {
  const now = Date.now();
  const activePool = nice444Sessions.filter(
    (s) => !s.disabledUntil || now >= s.disabledUntil,
  );
  const pool = activePool.length > 0 ? activePool : nice444Sessions;

  // Prefer already-authenticated warm sessions so we don't fire 19 parallel logins
  if (!forceRefresh) {
    const warmPool = pool.filter((s) => s.token && now < s.tokenExpiry);
    if (warmPool.length > 0) {
      const pick = warmPool[currentNiceAccountIndex % warmPool.length];
      currentNiceAccountIndex = (currentNiceAccountIndex + 1) % warmPool.length;
      return pick.token;
    }
  }

  const primaryIdx = currentNiceAccountIndex % pool.length;
  currentNiceAccountIndex = (currentNiceAccountIndex + 1) % pool.length;
  const primary = pool[primaryIdx];

  const token = await loginNiceAccount(primary, forceRefresh);
  if (token) return token;

  for (let i = 1; i < Math.min(pool.length, 4); i++) {
    const backup = pool[(primaryIdx + i) % pool.length];
    if (!forceRefresh && backup.token && Date.now() < backup.tokenExpiry) {
      return backup.token;
    }
    const backupToken = await loginNiceAccount(backup, false);
    if (backupToken) return backupToken;
  }

  scheduleTokenRetry();
  return primary.token || null;
};

export const getCachedIntCasinoToken = () => {
  const active = nice444Sessions.find((s) => s.token && Date.now() < s.tokenExpiry) || nice444Sessions[0];
  return active?.intCasino || null;
};

export const getCachedUserDetail = () => {
  const active = nice444Sessions.find((s) => s.token && Date.now() < s.tokenExpiry) || nice444Sessions[0];
  return active?.userDetail || null;
};

export const getStealthHeaders = (customHeaders = {}) => {
  const persona = telemetry?.getCurrentPersona ? telemetry.getCurrentPersona() : {
    ip: "103.21.124.5",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    secPlatform: '"Windows"',
  };

  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9,hi;q=0.8",
    "Origin": TARGET_BASE,
    "Referer": `${TARGET_BASE}/`,
    "User-Agent": persona.userAgent,
    "sec-ch-ua": '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
    "sec-ch-ua-mobile": persona.secPlatform.includes("Android") ? "?1" : "?0",
    "sec-ch-ua-platform": persona.secPlatform,
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-origin",
    "Priority": "u=1, i",
    "X-Forwarded-For": persona.ip,
    "CF-Connecting-IP": persona.ip,
    "X-Real-IP": persona.ip,
    "True-Client-IP": persona.ip,
    ...customHeaders,
  };

  // Rotate between available tokens for 50/50 outbound traffic distribution
  const validSessions = nice444Sessions.filter((s) => s.token && Date.now() < s.tokenExpiry);
  let activeToken = null;
  if (validSessions.length > 0) {
    const session = validSessions[currentNiceAccountIndex % validSessions.length];
    currentNiceAccountIndex = (currentNiceAccountIndex + 1) % validSessions.length;
    activeToken = session.token;
  } else {
    activeToken = nice444Sessions[0]?.token || nice444Sessions[1]?.token || null;
  }

  if (activeToken && !headers["Authorization"]) {
    headers["Authorization"] = `Bearer ${activeToken}`;
  }
  return headers;
};

// Startexch99 Multi-Account Pool (Load Balanced across 3 accounts)
export const STARTEXCH_BASE = "https://startexch99.com";
export const STARTEXCH_CASINO_BASE = "https://casino.startexch99.com";

export const STARTEXCH_ACCOUNTS = [
  { userName: "smdemo", password: "Asdf12345" },
  { userName: "suraj01s", password: "Asdf12345" },
  { userName: "santosh01s", password: "Asdf12345" },
];

const startexchSessions = STARTEXCH_ACCOUNTS.map((acc) => ({
  userName: acc.userName,
  password: acc.password,
  token: null,
  tokenExpiry: 0,
  lastLoginTime: 0,
  failedAttempts: 0,
  loginPromise: null,
}));

let currentStartexchAccountIndex = 0;

// Helper to log in a specific Startexch session with 60s cooldown and promise lock
async function loginStartexchAccount(session, forceRefresh = false) {
  // If account was disabled due to password change or ban, check if cooldown passed
  if (session.disabledUntil && Date.now() < session.disabledUntil) {
    return null;
  }
  if (!forceRefresh && session.token && Date.now() < session.tokenExpiry) {
    return session.token;
  }
  // Cooldown: if logged in within 60s, reuse token
  if (session.token && Date.now() - session.lastLoginTime < 60000) {
    return session.token;
  }
  if (session.loginPromise) {
    return session.loginPromise;
  }

  session.loginPromise = (async () => {
    try {
      const res = await axios.post(
        `${STARTEXCH_BASE}/app/users/userLogin`,
        {
          userName: session.userName,
          password: session.password,
        },
        {
          headers: {
            "Content-Type": "application/json",
            Origin: STARTEXCH_BASE,
            Referer: `${STARTEXCH_BASE}/`,
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
          },
          timeout: 8000,
        },
      );
      if (res.data?.data?.accessToken) {
        session.token = res.data.data.accessToken;
        session.tokenExpiry = Date.now() + 30 * 60 * 1000;
        session.lastLoginTime = Date.now();
        session.failedAttempts = 0;
        session.disabledUntil = 0;
        telemetry.recordAuthAttempt("startexch99", true);
        telemetry.recordUpstreamHit("Startexch99", `/app/users/userLogin (${session.userName})`, 200, 180);
        return session.token;
      }
    } catch (err) {
      session.failedAttempts = (session.failedAttempts || 0) + 1;
      const status = err.response?.status;
      const msg = err.response?.data?.meta?.message || err.message;
      console.error(`Error logging in Startexch account ${session.userName} (Status ${status}): ${msg}`);
      
      // If password changed (401/422) or banned, isolate this account for 15 minutes
      if (status === 401 || status === 422 || session.failedAttempts >= 3) {
        session.disabledUntil = Date.now() + 15 * 60 * 1000;
        session.token = null;
        console.warn(`[Auto-Isolation] Startexch account ${session.userName} disabled for 15 mins (password change/ban detected). Switching to backup accounts.`);
        if (telemetry?.addBrainAlert) {
          telemetry.addBrainAlert({
            level: "WARNING",
            title: `Account Isolated: ${session.userName}`,
            message: `Startexch login failed (${msg}). Auto-failover using remaining healthy accounts!`,
            timestamp: Date.now(),
          });
        }
      }
      telemetry.recordAuthAttempt("startexch99", false, msg);
    } finally {
      session.loginPromise = null;
    }
    return session.token;
  })();

  return session.loginPromise;
}

// 3-Way Round-Robin Load Balanced getStartexchToken with Auto-Banned Account Skip
export const getStartexchToken = async (forceRefresh = false) => {
  // 1. Get currently active (non-disabled) accounts
  const activeSessions = startexchSessions.filter(
    (s) => !s.disabledUntil || Date.now() >= s.disabledUntil
  );

  const pool = activeSessions.length > 0 ? activeSessions : startexchSessions;
  const primaryIdx = currentStartexchAccountIndex % pool.length;
  currentStartexchAccountIndex = (currentStartexchAccountIndex + 1) % pool.length;

  const primary = pool[primaryIdx];
  // 2. If primary account has an active unexpired token and no forceRefresh
  if (!forceRefresh && primary.token && Date.now() < primary.tokenExpiry) {
    return primary.token;
  }

  // 3. Perform login for primary account
  const token = await loginStartexchAccount(primary, forceRefresh);
  if (token) {
    return token;
  }

  // 4. Fallback: If primary failed/banned, immediately try remaining accounts in pool
  for (let i = 1; i < pool.length; i++) {
    const backup = pool[(primaryIdx + i) % pool.length];
    if (backup.token && Date.now() < backup.tokenExpiry) {
      return backup.token;
    }
    const backupToken = await loginStartexchAccount(backup, false);
    if (backupToken) {
      return backupToken;
    }
  }

  return primary.token || null;
};

// CBTFexchange Integration (3rd Provider in Multi-Provider Mesh - using verified fresh accounts)
export const CBTF_BASE = "https://cbtfexchange.com";
export const CBTF_ACCOUNTS = [
  { userName: "pridev", password: "Asdf1234", siteKey: "2" },
  { userName: "khans12", password: "Asdf1234", siteKey: "2" },
  { userName: "warsa12", password: "Asdf1234", siteKey: "2" },
];
export const CBTF_ACCOUNT = CBTF_ACCOUNTS[0];

const cbtfSessions = CBTF_ACCOUNTS.map((acc) => ({
  ...acc,
  token: null,
  tokenExpiry: 0,
  lastLoginTime: 0,
  failedAttempts: 0,
  disabledUntil: 0,
  loginPromise: null,
}));
let currentCbtfAccountIndex = 0;

async function loginCbtfAccount(session, forceRefresh = false) {
  if (session.disabledUntil && Date.now() < session.disabledUntil) {
    return null;
  }
  if (!forceRefresh && session.token && Date.now() < session.tokenExpiry) {
    return session.token;
  }
  if (session.token && Date.now() - session.lastLoginTime < 60000) {
    return session.token;
  }
  if (session.loginPromise) {
    return session.loginPromise;
  }

  session.loginPromise = (async () => {
    try {
      const res = await axios.post(
        `${CBTF_BASE}/app/users/userLogin`,
        {
          userName: session.userName,
          password: session.password,
          siteKey: session.siteKey,
        },
        {
          headers: {
            "Content-Type": "application/json",
            Origin: CBTF_BASE,
            Referer: `${CBTF_BASE}/`,
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
          },
          timeout: 6000,
        },
      );
      if (res.data?.data?.accessToken) {
        session.token = res.data.data.accessToken;
        session.tokenExpiry = Date.now() + 60 * 60 * 1000;
        session.lastLoginTime = Date.now();
        session.failedAttempts = 0;
        session.disabledUntil = 0;
        telemetry.recordAuthAttempt("cbtfexchange", true);
        telemetry.recordUpstreamHit("CBTFexchange", `/app/users/userLogin (${session.userName})`, 200, 180);
        return session.token;
      }
    } catch (err) {
      session.failedAttempts = (session.failedAttempts || 0) + 1;
      const status = err.response?.status;
      const msg = err.response?.data?.meta?.message || err.message;
      console.error(`Error getting CBTFexchange token (${session.userName}):`, msg);
      if (status === 401 || status === 422 || session.failedAttempts >= 3) {
        session.disabledUntil = Date.now() + 15 * 60 * 1000;
        session.token = null;
      }
      telemetry.recordAuthAttempt("cbtfexchange", false, msg);
    } finally {
      session.loginPromise = null;
    }
    return session.token;
  })();

  return session.loginPromise;
}

export const getCbtfToken = async (forceRefresh = false) => {
  const activePool = cbtfSessions.filter(
    (s) => !s.disabledUntil || Date.now() >= s.disabledUntil,
  );
  const pool = activePool.length > 0 ? activePool : cbtfSessions;
  const primaryIdx = currentCbtfAccountIndex % pool.length;
  currentCbtfAccountIndex = (currentCbtfAccountIndex + 1) % pool.length;

  const primary = pool[primaryIdx];
  const token = await loginCbtfAccount(primary, forceRefresh);
  if (token) return token;

  for (let i = 1; i < pool.length; i++) {
    const backup = pool[(primaryIdx + i) % pool.length];
    const backupToken = await loginCbtfAccount(backup, false);
    if (backupToken) return backupToken;
  }
  return primary.token || null;
};

// Asstarplay Integration (4th Provider in Multi-Provider Mesh)
export const ASSTARPLAY_BASE = "https://asstarplay.com";
export const ASSTARPLAY_CASINO_BASE = "https://casino.asstarplay.com";

export const ASSTARPLAY_ACCOUNTS = [
  { userName: "zak1984", password: "Asdf123" },
];

const asstarplaySessions = ASSTARPLAY_ACCOUNTS.map((acc) => ({
  userName: acc.userName,
  password: acc.password,
  token: null,
  tokenExpiry: 0,
  lastLoginTime: 0,
  failedAttempts: 0,
  disabledUntil: 0,
  loginPromise: null,
}));

export const getAsstarplayToken = async (forceRefresh = false) => {
  const session = asstarplaySessions[0];
  if (session.disabledUntil && Date.now() < session.disabledUntil) {
    return null;
  }
  if (!forceRefresh && session.token && Date.now() < session.tokenExpiry) {
    return session.token;
  }
  // Enforce 60s login cooldown even on forceRefresh (matches Startexch99) to prevent disconnect-loop login storms
  if (session.token && Date.now() - session.lastLoginTime < 60000) {
    return session.token;
  }
  if (session.loginPromise) {
    return session.loginPromise;
  }

  session.loginPromise = (async () => {
    try {
      const res = await axios.post(
        `${ASSTARPLAY_BASE}/app/users/userLogin`,
        {
          userName: session.userName,
          password: session.password,
          ipInfo: {},
        },
        {
          headers: {
            "Content-Type": "application/json",
            Origin: ASSTARPLAY_BASE,
            Referer: `${ASSTARPLAY_BASE}/`,
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
          },
          timeout: 8000,
        },
      );
      if (res.data?.data?.accessToken) {
        session.token = res.data.data.accessToken;
        session.tokenExpiry = Date.now() + 30 * 60 * 1000;
        session.lastLoginTime = Date.now();
        session.failedAttempts = 0;
        session.disabledUntil = 0;
        telemetry.recordAuthAttempt("asstarplay", true);
        telemetry.recordUpstreamHit("Asstarplay", `/app/users/userLogin (${session.userName})`, 200, 180);
        return session.token;
      }
    } catch (err) {
      session.failedAttempts = (session.failedAttempts || 0) + 1;
      const status = err.response?.status;
      const msg = err.response?.data?.meta?.message || err.message;
      console.error(`Error getting Asstarplay token (${session.userName}, Status ${status}):`, msg);
      if (status === 401 || status === 422 || session.failedAttempts >= 3) {
        session.disabledUntil = Date.now() + 15 * 60 * 1000;
        session.token = null;
      }
      telemetry.recordAuthAttempt("asstarplay", false, msg);
    } finally {
      session.loginPromise = null;
    }
    return session.token;
  })();

  return session.loginPromise;
};

// 4-Way Load Balancing Provider Pointer (Nice444, Startexch99, CBTFexchange, Asstarplay)
let globalProviderIndex = 0;

// Bounded Last-Known-Good (LKG) stale fallback cache so brief simultaneous upstream blips never show API errors
const LKG_CACHE_MAX = 300;
const LKG_CACHE_TTL_MS = 15 * 60 * 1000;
const BLOCK_COOLDOWN_MS = 90 * 1000;
const lkgResponseCache = new Map();
const inFlightProxyRequests = new Map(); // Single-flight deduplication across concurrent users

function saveLkgCache(cacheKey, provider, data) {
  if (lkgResponseCache.size >= LKG_CACHE_MAX && !lkgResponseCache.has(cacheKey)) {
    const oldestKey = lkgResponseCache.keys().next().value;
    if (oldestKey) lkgResponseCache.delete(oldestKey);
  }
  lkgResponseCache.set(cacheKey, { provider, data, cachedAt: Date.now() });
}

export const proxyRequest = async (endpoint, payload = {}, method = "POST") => {
  const cacheKey = `${method}:${endpoint}:${JSON.stringify(payload || {})}`;

  // Single-flight deduplication: 10,000 concurrent callers share 1 upstream request
  if (inFlightProxyRequests.has(cacheKey)) {
    return inFlightProxyRequests.get(cacheKey);
  }

  const task = (async () => {
  const persona = telemetry?.getCurrentPersona ? telemetry.getCurrentPersona() : {
    ip: "103.21.124.5",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    secPlatform: '"Windows"',
  };

  const configured = (telemetry?.routingConfig?.sportsProvider || "AUTO").toUpperCase();

  // Define the 4 providers
  const providers = [
    {
      id: "NICE444",
      name: "Nice444",
      base: TARGET_BASE,
      getToken: (force = false) => getDemoToken(force),
      buildHeaders: (tok) => ({
        ...getStealthHeaders(),
        Origin: TARGET_BASE,
        Referer: `${TARGET_BASE}/`,
        Authorization: tok ? `Bearer ${tok}` : undefined,
      }),
      buildPayload: (p) => ({ key: "2", ...p }),
    },
    {
      id: "STARTEXCH99",
      name: "Startexch99",
      base: STARTEXCH_BASE,
      getToken: (force = false) => getStartexchToken(force),
      buildHeaders: (tok) => ({
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        Origin: STARTEXCH_BASE,
        Referer: `${STARTEXCH_BASE}/`,
        "User-Agent": persona.userAgent,
        "X-Forwarded-For": persona.ip,
        Authorization: tok ? `Bearer ${tok}` : undefined,
      }),
      buildPayload: (p) => ({ key: "2", ...p }),
    },
    {
      id: "CBTFEXCHANGE",
      name: "CBTFexchange",
      base: CBTF_BASE,
      getToken: (force = false) => getCbtfToken(force),
      buildHeaders: (tok) => ({
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        Origin: CBTF_BASE,
        Referer: `${CBTF_BASE}/`,
        "User-Agent": persona.userAgent,
        "X-Forwarded-For": persona.ip,
        Authorization: tok ? `Bearer ${tok}` : undefined,
      }),
      buildPayload: (p) => ({ key: "2", ...p }),
    },
    {
      id: "ASSTARPLAY",
      name: "Asstarplay",
      base: ASSTARPLAY_BASE,
      getToken: (force = false) => getAsstarplayToken(force),
      buildHeaders: (tok) => ({
        "Content-Type": "application/json",
        Accept: "application/json, text/plain, */*",
        Origin: ASSTARPLAY_BASE,
        Referer: `${ASSTARPLAY_BASE}/`,
        "User-Agent": persona.userAgent,
        "X-Forwarded-For": persona.ip,
        Authorization: tok ? `Bearer ${tok}` : undefined,
      }),
      buildPayload: (p) => ({ key: "2", ...p }),
    },
  ];

  // Determine provider execution order based on routing config & health
  let executionOrder = [];
  if (configured === "ASSTARPLAY") {
    executionOrder = [providers[3], providers[1], providers[0], providers[2]];
  } else if (configured === "CBTFEXCHANGE") {
    executionOrder = [providers[2], providers[3], providers[1], providers[0]];
  } else if (configured === "STARTEXCH99") {
    executionOrder = [providers[1], providers[3], providers[2], providers[0]];
  } else if (configured === "NICE444") {
    executionOrder = [providers[0], providers[3], providers[2], providers[1]];
  } else {
    // AUTO: 4-way smooth round-robin distribution
    const startIdx = globalProviderIndex % providers.length;
    globalProviderIndex = (globalProviderIndex + 1) % providers.length;

    executionOrder = providers.map((_, idx) => providers[(startIdx + idx) % providers.length]);

    // Auto-expire stale block flags after cooldown & push blocked providers to the back of the queue
    const nowTs = Date.now();
    executionOrder.sort((a, b) => {
      const aHealth = telemetry?.providerHealth?.[a.id.toLowerCase()];
      const bHealth = telemetry?.providerHealth?.[b.id.toLowerCase()];
      if (aHealth?.isBlocked && aHealth.blockedAt && nowTs - aHealth.blockedAt > BLOCK_COOLDOWN_MS) {
        aHealth.isBlocked = false;
        aHealth.status = "RECOVERING";
      }
      if (bHealth?.isBlocked && bHealth.blockedAt && nowTs - bHealth.blockedAt > BLOCK_COOLDOWN_MS) {
        bHealth.isBlocked = false;
        bHealth.status = "RECOVERING";
      }
      return (aHealth?.isBlocked ? 1 : 0) - (bHealth?.isBlocked ? 1 : 0);
    });
  }

  let lastError = null;
  let lastStatus = 500;

  // Execute with Instant Auto-Failover across all 4 providers
  for (let i = 0; i < executionOrder.length; i++) {
    const p = executionOrder[i];
    const pKey = p.id.toLowerCase();
    const startTime = Date.now();

    for (let authAttempt = 0; authAttempt < 2; authAttempt++) {
      try {
        const token = await p.getToken(authAttempt > 0);
        if (!token) {
          throw new Error(`${p.name} auth token unavailable`);
        }

        const headers = p.buildHeaders(token);
        const data = p.buildPayload(payload);
        const url = `${p.base}${endpoint}`;

        const response = await axios({
          method,
          url,
          data,
          headers,
          httpsAgent,
          timeout: 3200,
        });

        if (response.status >= 200 && response.status < 400 && response.data) {
          if (telemetry?.providerHealth?.[pKey]) {
            telemetry.providerHealth[pKey].consecutiveErrors = 0;
            telemetry.providerHealth[pKey].isBlocked = false;
            telemetry.providerHealth[pKey].blockedAt = null;
            telemetry.providerHealth[pKey].status = "HEALTHY";
          }
          saveLkgCache(cacheKey, p.name, response.data);
          telemetry.recordUpstreamHit(p.name, endpoint, response.status, Date.now() - startTime);
          return {
            success: true,
            statusCode: response.status,
            latency: Date.now() - startTime,
            provider: p.name,
            data: response.data,
          };
        }
        break;
      } catch (err) {
        lastStatus = err.response?.status || 500;
        lastError = err.response?.data || err.message;

        // If upstream rejected an expired session token, force-refresh once before moving on
        if (lastStatus === 401 && authAttempt === 0) {
          continue;
        }

        const isBlocked = lastStatus === 422 || lastStatus === 403;
        console.warn(`[ProxyRequest] ${p.name} failed on ${endpoint} (Status: ${lastStatus}): ${err.message}. Trying next provider...`);

        if (telemetry?.providerHealth?.[pKey]) {
          telemetry.providerHealth[pKey].consecutiveErrors++;
          if (isBlocked || telemetry.providerHealth[pKey].consecutiveErrors >= 3) {
            telemetry.providerHealth[pKey].isBlocked = true;
            telemetry.providerHealth[pKey].blockedAt = Date.now();
            telemetry.providerHealth[pKey].status = isBlocked ? "BLOCKED" : "DEGRADED";
            telemetry.triggerAutoFailover(pKey, `${p.name} failed (${lastStatus}: ${err.message})`);
          }
        }
        break;
      }
    }
  }

  // Last-Known-Good fallback if all 4 providers experienced a simultaneous transient blip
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

  // If all providers failed and no LKG cache exists
  return {
    success: false,
    statusCode: lastStatus,
    error: lastError || "All providers (Nice444, Startexch99, CBTFexchange, Asstarplay) timed out",
  };
  })();

  inFlightProxyRequests.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inFlightProxyRequests.delete(cacheKey);
  }
};

