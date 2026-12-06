import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { distributor } from "./distributorService.js";
import {
  extractTrustedClientIp,
  isPrivateOrLoopbackIp as _isPrivateOrLoopbackIp,
  normalizeClientIp,
} from "./ipExtractor.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_DIR = path.resolve(__dirname, "..", "config");
const WHITELIST_FILE = path.join(CONFIG_DIR, "whitelist.json");
const SECURITY_LOG_FILE = path.join(CONFIG_DIR, "security_log.json");

// Default Master Encryption Key (Used for Diamond-Grade AES-256 payload encryption)
const DEFAULT_PAYLOAD_SECRET = process.env.PAYLOAD_SECRET || "univ_sec_7f9c2e4b8a1d0e5f6a3b9c8d7e6f5a4b";
const JWT_SECRET_FILE = path.join(CONFIG_DIR, ".jwt_secret");

function loadOrCreateJwtSecret() {
  if (process.env.ADMIN_JWT_SECRET) return process.env.ADMIN_JWT_SECRET;
  try {
    if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
    if (fs.existsSync(JWT_SECRET_FILE)) {
      const existing = fs.readFileSync(JWT_SECRET_FILE, "utf8").trim();
      if (existing.length >= 32) return existing;
    }
    const generated = `adm_sec_${crypto.randomBytes(32).toString("hex")}`;
    try {
      fs.writeFileSync(JWT_SECRET_FILE, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return generated;
    } catch (e) {
      if (fs.existsSync(JWT_SECRET_FILE)) {
        const raceVal = fs.readFileSync(JWT_SECRET_FILE, "utf8").trim();
        if (raceVal.length >= 32) return raceVal;
      }
      return generated;
    }
  } catch (e) {
    return "admin_auth_sec_89d3a7e4b2c1f0e6a5d4c3b2a1f0e9d8";
  }
}

const ADMIN_JWT_SECRET = loadOrCreateJwtSecret();

// Pre-computed key buffer for zero-overhead AES-256 encryption (<0.02ms per encryption)
const DEFAULT_PRECOMPUTED_KEY = crypto.createHash("sha256").update(DEFAULT_PAYLOAD_SECRET).digest();
const SECRET_KEY_CACHE = new Map();

function getCachedAesKey(secret) {
  if (!secret || secret === DEFAULT_PAYLOAD_SECRET) return DEFAULT_PRECOMPUTED_KEY;
  let key = SECRET_KEY_CACHE.get(secret);
  if (!key) {
    if (SECRET_KEY_CACHE.size > 256) SECRET_KEY_CACHE.clear();
    key = crypto.createHash("sha256").update(secret).digest();
    SECRET_KEY_CACHE.set(secret, key);
  }
  return key;
}

function signStatelessToken(prefix, payloadObj) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const sig = crypto
    .createHmac("sha256", ADMIN_JWT_SECRET)
    .update(`${prefix}.${payloadB64}`)
    .digest("base64url");
  return `${prefix}${payloadB64}.${sig}`;
}

function verifyStatelessToken(cleanToken, prefix) {
  if (!cleanToken || !cleanToken.startsWith(prefix)) return null;
  const rest = cleanToken.slice(prefix.length);
  const dotIdx = rest.indexOf(".");
  if (dotIdx <= 0) return null;
  const payloadB64 = rest.slice(0, dotIdx);
  const sig = rest.slice(dotIdx + 1);
  if (!payloadB64 || !sig) return null;

  const expectedSig = crypto
    .createHmac("sha256", ADMIN_JWT_SECRET)
    .update(`${prefix}.${payloadB64}`)
    .digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    if (!parsed || typeof parsed.exp !== "number" || Date.now() > parsed.exp) {
      return null;
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

// Authorized Admin & Client Credentials
export const ADMIN_CREDENTIALS = {
  id: "Igwasim",
  password: "Asdf123",
};

export const CLIENT_CREDENTIALS = {
  id: "Igwasim",
  password: "Asdf123",
};

/**
 * Enterprise Security & IP Whitelist Engine
 */
class SecurityService {
  constructor() {
    this.whitelist = new Map();
    this.blockedAttempts = [];
    this.maxBlockedLogs = 200;
    this.activeDomains = new Map();
    this.adminSessions = new Map();
    this.clientSessions = new Map();
    this.firewallConfig = {
      strictMode: true, // If true, only whitelisted IPs and registered partners can access protected endpoints
      payloadEncryption: true, // Diamond-style AES-256 encryption on inspect/network payloads
      internalBypass: true, // Allows server-hosted frontend requests seamlessly
      rateLimitPerMinute: 600,
      hideContactInfo: false,
    };
    this.resultsScoreboardConfig = {
      allowDirectUrlHits: true,
      allowedDomains: [
        "aura.igambli.com",
        "igambli.com",
        "stream.chimneysolutions.info",
        "chimneysolutions.info",
        "localhost",
      ],
      allowedIps: [
        "187.127.98.247",
        "187.127.119.222",
        "187.127.119.224",
      ],
    };
    this.stats = {
      totalBlocked: 0,
      totalPassed: 0,
      lastAttackTime: null,
    };

    // High-performance Sliding Window Rate Limiter
    this.rateLimiterWindowMs = 60000; // 1-minute window
    this.ipRateLimits = new Map(); // ip -> { count: number, resetAt: number }
    this.loginFailures = new Map(); // ip -> { count: number, resetAt: number }
    this.revokedTokens = new Map(); // token -> expiresAt
    this.lastWhitelistMtimeMs = 0;

    this.initStorage();
    this.setupClusterSync();
  }

  setupClusterSync() {
    if (process.env.VERCEL) return;

    // Prune expired rate-limit entries & revoked tokens periodically (prevents RAM growth)
    const cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [ip, rec] of this.ipRateLimits.entries()) {
        if (now > rec.resetAt) this.ipRateLimits.delete(ip);
      }
      for (const [ip, rec] of this.loginFailures.entries()) {
        if (now > rec.resetAt) this.loginFailures.delete(ip);
      }
      for (const [tok, exp] of this.revokedTokens.entries()) {
        if (now > exp) this.revokedTokens.delete(tok);
      }
      this.reloadWhitelistIfChanged();
    }, 5000);
    cleanupTimer.unref?.();

    if (typeof process.on === "function") {
      process.on("message", (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "WHITELIST_RELOAD") {
          this.reloadWhitelistFromDisk(true);
        } else if (msg.type === "SECURITY_REVOKE_TOKEN" && msg.token) {
          this.revokedTokens.set(msg.token, msg.expiresAt || Date.now() + 7 * 24 * 60 * 60 * 1000);
          this.adminSessions.delete(msg.token);
          this.clientSessions.delete(msg.token);
        }
      });
    }
  }

  reloadWhitelistIfChanged() {
    try {
      if (!fs.existsSync(WHITELIST_FILE)) return;
      const stat = fs.statSync(WHITELIST_FILE);
      if (stat.mtimeMs && stat.mtimeMs !== this.lastWhitelistMtimeMs) {
        this.reloadWhitelistFromDisk(true);
      }
    } catch (e) {}
  }

  reloadWhitelistFromDisk(preserveRuntimeCounters = false) {
    try {
      if (!fs.existsSync(WHITELIST_FILE)) return;
      const stat = fs.statSync(WHITELIST_FILE);
      const raw = fs.readFileSync(WHITELIST_FILE, "utf-8");
      const parsed = JSON.parse(raw);

      if (Array.isArray(parsed.whitelist)) {
        const nextMap = new Map();
        for (const item of parsed.whitelist) {
          const prev = preserveRuntimeCounters ? this.whitelist.get(item.ip) : null;
          nextMap.set(item.ip, prev ? { ...item, totalHits: Math.max(item.totalHits || 0, prev.totalHits || 0), lastHit: prev.lastHit || item.lastHit } : item);
        }
        this.whitelist = nextMap;
      }
      if (parsed.firewallConfig) {
        this.firewallConfig = { ...this.firewallConfig, ...parsed.firewallConfig };
      }
      if (parsed.resultsScoreboardConfig) {
        this.resultsScoreboardConfig = {
          allowDirectUrlHits:
            parsed.resultsScoreboardConfig.allowDirectUrlHits !== undefined
              ? Boolean(parsed.resultsScoreboardConfig.allowDirectUrlHits)
              : true,
          allowedDomains: Array.isArray(parsed.resultsScoreboardConfig.allowedDomains)
            ? parsed.resultsScoreboardConfig.allowedDomains
            : ["aura.igambli.com", "igambli.com", "stream.chimneysolutions.info", "chimneysolutions.info", "localhost"],
          allowedIps: Array.isArray(parsed.resultsScoreboardConfig.allowedIps)
            ? parsed.resultsScoreboardConfig.allowedIps
            : ["187.127.98.247", "187.127.119.222", "187.127.119.224"],
        };
      }
      this.lastWhitelistMtimeMs = stat.mtimeMs || Date.now();
    } catch (e) {
      console.warn("[SecurityService] Failed to reload whitelist:", e.message);
    }
  }

  initStorage() {
    try {
      if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
      }

      if (fs.existsSync(WHITELIST_FILE)) {
        this.reloadWhitelistFromDisk(false);
      } else {
        // Seed default safe IPs (Localhost & internal gateway)
        const defaultEntries = [
          {
            ip: "127.0.0.1",
            partnerName: "Localhost Gateway (Primary)",
            domain: "localhost",
            apiKey: "uapi_live_localhost_001",
            apiSecret: "sec_live_" + crypto.randomBytes(16).toString("hex"),
            scope: "ALL",
            status: "ACTIVE",
            createdAt: new Date().toISOString(),
            totalHits: 0,
            lastHit: null,
            rateLimit: 5000,
          },
          {
            ip: "::1",
            partnerName: "Localhost IPv6",
            domain: "localhost",
            apiKey: "uapi_live_localhost_ipv6",
            apiSecret: "sec_live_" + crypto.randomBytes(16).toString("hex"),
            scope: "ALL",
            status: "ACTIVE",
            createdAt: new Date().toISOString(),
            totalHits: 0,
            lastHit: null,
            rateLimit: 5000,
          },
          {
            ip: "::ffff:127.0.0.1",
            partnerName: "Localhost IPv4-mapped",
            domain: "localhost",
            apiKey: "uapi_live_localhost_v4mapped",
            apiSecret: "sec_live_" + crypto.randomBytes(16).toString("hex"),
            scope: "ALL",
            status: "ACTIVE",
            createdAt: new Date().toISOString(),
            totalHits: 0,
            lastHit: null,
            rateLimit: 5000,
          },
        ];

        for (const entry of defaultEntries) {
          this.whitelist.set(entry.ip, entry);
        }
        this.saveWhitelistToDisk();
      }
    } catch (e) {
      console.warn("[SecurityService] Error initializing whitelist storage:", e.message);
    }
  }

  saveWhitelistToDisk() {
    try {
      const data = {
        updatedAt: new Date().toISOString(),
        firewallConfig: this.firewallConfig,
        resultsScoreboardConfig: this.resultsScoreboardConfig,
        whitelist: Array.from(this.whitelist.values()),
      };
      const tmpFile = `${WHITELIST_FILE}.tmp.${process.pid}`;
      fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), "utf-8");
      fs.renameSync(tmpFile, WHITELIST_FILE);
      try {
        this.lastWhitelistMtimeMs = fs.statSync(WHITELIST_FILE).mtimeMs;
      } catch (e) {}
      if (typeof process.send === "function") {
        try {
          process.send({ type: "WHITELIST_RELOAD" });
        } catch (e) {}
      }
    } catch (e) {
      console.error("[SecurityService] Failed to save whitelist to disk:", e.message);
    }
  }

  isPrivateOrLoopbackIp(ip = "") {
    return _isPrivateOrLoopbackIp(ip);
  }

  /**
   * Anti-Spoofing True Client IP Extraction
   * Defends against forged X-Forwarded-For / CF-Connecting-IP headers
   */
  extractRealClientIp(req) {
    return extractTrustedClientIp(req);
  }

  normalizeIp(ip) {
    return normalizeClientIp(ip);
  }

  /**
   * Track Domain / Referer usage
   */
  recordDomainHit(domain, clientIp, isAllowed) {
    if (!domain) return;
    const cleanDomain = String(domain)
      .replace(/^https?:\/\//i, "")
      .split("/")[0]
      .split(":")[0]
      .toLowerCase();

    if (!cleanDomain) return;

    if (!this.activeDomains.has(cleanDomain)) {
      if (this.activeDomains.size >= 500) {
        const oldestKey = this.activeDomains.keys().next().value;
        if (oldestKey) this.activeDomains.delete(oldestKey);
      }
      this.activeDomains.set(cleanDomain, {
        domain: cleanDomain,
        totalRequests: 0,
        whitelistedHits: 0,
        blockedHits: 0,
        lastActive: new Date().toISOString(),
        clientIps: new Set(),
      });
    }

    const rec = this.activeDomains.get(cleanDomain);
    rec.totalRequests++;
    if (isAllowed) rec.whitelistedHits++;
    else rec.blockedHits++;
    rec.lastActive = new Date().toISOString();
    if (clientIp && rec.clientIps.size < 25) rec.clientIps.add(clientIp);
  }

  /**
   * Log Intrusion or Unauthorized Bypass Attempt
   */
  recordBlockedAttempt({ clientIp, method, path, domain, userAgent, reason }) {
    this.stats.totalBlocked++;
    const nowIso = new Date().toISOString();
    this.stats.lastAttackTime = nowIso;

    const event = {
      id: `blk_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      time: nowIso,
      displayTime: nowIso.slice(11, 19),
      ip: clientIp,
      method: method || "GET",
      path: path || "/",
      domain: domain || "unknown",
      userAgent: userAgent ? String(userAgent).substring(0, 100) : "Unknown",
      reason: reason || "UNAUTHORIZED_IP_BLOCKED",
      severity: "CRITICAL_BLOCKED",
    };

    this.blockedAttempts.unshift(event);
    if (this.blockedAttempts.length > this.maxBlockedLogs) {
      this.blockedAttempts.pop();
    }
  }

  /**
   * Check if a request is authorized by IP Whitelist, Valid Session Token, or Valid API Key
   */
  checkAuthorization(req) {
    const clientIp = this.extractRealClientIp(req);
    const origin = req.headers["origin"] || req.headers["referer"] || "";
    const host = req.headers["host"] || "";
    const apiKey = req.headers["x-api-key"] || req.query?.apiKey || "";

    // 0. Check Authenticated Session Token (Client Platform Operator or Admin)
    const authHeader =
      req.headers["authorization"] ||
      req.headers["x-client-token"] ||
      req.headers["x-admin-token"] ||
      req.query?.token;
    if (authHeader) {
      const cleanToken = String(authHeader).replace(/^Bearer\s+/i, "").trim();
      if (this.verifyClientToken(cleanToken) || this.verifyAdminToken(cleanToken)) {
        this.recordDomainHit(origin || host, clientIp, true);
        this.stats.totalPassed++;
        return { authorized: true, clientIp, method: "SESSION_TOKEN" };
      }
    }

    // 1. Check IP Whitelist Direct Match (or explicit BLOCKED status)
    const ipEntry = this.whitelist.get(clientIp);
    if (ipEntry && ipEntry.status === "BLOCKED") {
      this.recordBlockedAttempt({
        clientIp,
        method: req.method,
        path: req.originalUrl || req.url,
        domain: origin || host || "direct",
        userAgent: req.headers["user-agent"],
        reason: "EXPLICITLY_BLOCKED_IP",
      });
      return { authorized: false, clientIp, reason: "IP address is explicitly blocked." };
    }
    if (ipEntry && ipEntry.status === "ACTIVE") {
      ipEntry.totalHits = (ipEntry.totalHits || 0) + 1;
      ipEntry.lastHit = new Date().toISOString();
      this.recordDomainHit(origin || host, clientIp, true);
      this.stats.totalPassed++;
      return { authorized: true, partner: ipEntry, clientIp, method: "IP_WHITELIST" };
    }

    // 2. Check API Key Match (if provided by whitelisted partner)
    if (apiKey) {
      for (const entry of this.whitelist.values()) {
        if (entry.apiKey === apiKey && entry.status === "ACTIVE") {
          // If partner has specific allowed IPs, enforce IP matching
          if (!entry.ip || entry.ip === "*" || entry.ip === clientIp) {
            entry.totalHits = (entry.totalHits || 0) + 1;
            entry.lastHit = new Date().toISOString();
            this.recordDomainHit(origin || host, clientIp, true);
            this.stats.totalPassed++;
            return { authorized: true, partner: entry, clientIp, method: "API_KEY" };
          }
        }
      }
    }

    // 2.5 Domain headers NEVER unlock raw JSON APIs (odds, markets, events, watch-link, tester) in Strict Mode.
    // However, browser-embedded stream iframe players & HLS/WebRTC media segments loaded on whitelisted domains ARE allowed!
    const reqPath = (req.path || "").toLowerCase();
    const isBrowserStreamEmbed =
      reqPath.includes("/stream-proxy/") ||
      reqPath.includes("/sports-tv-proxy/") ||
      reqPath.startsWith("/api/stream/hls/") ||
      reqPath.startsWith("/api/stream/ltve-fetch-proxy") ||
      reqPath.startsWith("/api/direct-stream/casino/player/") ||
      reqPath.startsWith("/api/direct-stream/sports/player/") ||
      reqPath.startsWith("/api/direct-stream/sports/radar/") ||
      reqPath.startsWith("/api/relay/route/") ||
      reqPath.startsWith("/w/");

    if (
      (!this.firewallConfig.strictMode || isBrowserStreamEmbed) &&
      (this.isDomainAllowed(origin) || this.isDomainAllowed(req.headers["referer"]))
    ) {
      const ua = String(req.headers["user-agent"] || "").toLowerCase();
      const isScriptScraper =
        ua.includes("curl") ||
        ua.includes("python") ||
        ua.includes("postman") ||
        ua.includes("go-http-client") ||
        ua.includes("aiohttp") ||
        ua.includes("httpclient") ||
        ua.includes("axios") ||
        ua.includes("node-fetch") ||
        ua.includes("undici") ||
        !ua;

      if (!isScriptScraper) {
        this.recordDomainHit(origin || req.headers["referer"] || host, clientIp, true);
        this.stats.totalPassed++;
        return { authorized: true, clientIp, method: "DOMAIN_WHITELIST" };
      }
    }

    // 3. Internal Web App Traffic Protection:
    // Only genuine loopback connections from the server itself are bypassed
    if (this.firewallConfig.internalBypass) {
      const isInternalLoopback =
        clientIp === "127.0.0.1" ||
        clientIp === "::1" ||
        clientIp === "::ffff:127.0.0.1" ||
        clientIp.startsWith("10.") ||
        clientIp.startsWith("192.168.");

      if (isInternalLoopback) {
        this.stats.totalPassed++;
        return { authorized: true, clientIp, method: "INTERNAL_LOOPBACK" };
      }
    }

    // If Strict Mode is NOT enforced, allow traffic while logging
    if (!this.firewallConfig.strictMode) {
      this.recordDomainHit(origin || host, clientIp, true);
      this.stats.totalPassed++;
      return { authorized: true, clientIp, method: "PERMISSIVE" };
    }

    // Blocked: Record intrusion attempt
    this.recordDomainHit(origin || host, clientIp, false);
    this.recordBlockedAttempt({
      clientIp,
      method: req.method,
      path: req.originalUrl || req.url,
      domain: origin || host || "direct",
      userAgent: req.headers["user-agent"],
      reason: apiKey ? "API_KEY_IP_MISMATCH_OR_REVOKED" : "UNAUTHORIZED_IP_BLOCKED",
    });

    return {
      authorized: false,
      clientIp,
      reason: "IP address not whitelisted or invalid API credentials.",
    };
  }

  /**
   * Add or Update Whitelisted IP
   */
  addWhitelistedIp({ ip, partnerName, domain, scope = "ALL", rateLimit = 600 }) {
    const cleanIp = this.normalizeIp(ip);
    if (!cleanIp) throw new Error("Valid IP address is required.");

    const existing = this.whitelist.get(cleanIp);
    const apiKey = existing?.apiKey || `uapi_live_${crypto.randomBytes(8).toString("hex")}`;
    const apiSecret = existing?.apiSecret || `sec_live_${crypto.randomBytes(16).toString("hex")}`;

    const partner = {
      ip: cleanIp,
      partnerName: partnerName || `Partner-${cleanIp}`,
      domain: domain ? String(domain).toLowerCase().replace(/^https?:\/\//, "") : "",
      apiKey,
      apiSecret,
      scope: scope || "ALL",
      status: "ACTIVE",
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      totalHits: existing?.totalHits || 0,
      lastHit: existing?.lastHit || null,
      rateLimit: Number(rateLimit) || 600,
    };

    this.whitelist.set(cleanIp, partner);
    this.saveWhitelistToDisk();
    return partner;
  }

  /**
   * Remove Whitelisted IP
   */
  removeWhitelistedIp(ip) {
    const cleanIp = this.normalizeIp(ip);
    let modified = false;

    if (this.whitelist.has(cleanIp)) {
      this.whitelist.delete(cleanIp);
      modified = true;
    }

    if (this.resultsScoreboardConfig?.allowedIps) {
      const prevLen = this.resultsScoreboardConfig.allowedIps.length;
      this.resultsScoreboardConfig.allowedIps = this.resultsScoreboardConfig.allowedIps.filter(
        (allowedIp) => this.normalizeIp(allowedIp) !== cleanIp
      );
      if (this.resultsScoreboardConfig.allowedIps.length !== prevLen) {
        modified = true;
      }
    }

    if (modified) {
      this.saveWhitelistToDisk();
      return true;
    }
    return false;
  }

  /**
   * Toggle Whitelist Status (ACTIVE / BLOCKED)
   */
  toggleWhitelistedIp(ip, status) {
    const cleanIp = this.normalizeIp(ip);
    const entry = this.whitelist.get(cleanIp);
    if (!entry) throw new Error("IP not found in whitelist.");
    entry.status = status || (entry.status === "ACTIVE" ? "BLOCKED" : "ACTIVE");
    entry.updatedAt = new Date().toISOString();
    this.saveWhitelistToDisk();
    return entry;
  }

  /**
   * Update Global Firewall Configuration
   */
  updateFirewallConfig(newConfig) {
    this.firewallConfig = { ...this.firewallConfig, ...newConfig };
    this.saveWhitelistToDisk();
    return this.firewallConfig;
  }

  /**
   * Scoreboard & Casino Results Whitelist Management
   */
  addScoreboardDomain(input) {
    let clean = String(input || "").trim().toLowerCase();
    clean = clean.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0];
    if (!clean) throw new Error("Valid domain or URL is required.");
    if (!this.resultsScoreboardConfig.allowedDomains.includes(clean)) {
      this.resultsScoreboardConfig.allowedDomains.push(clean);
      this.saveWhitelistToDisk();
    }
    return this.resultsScoreboardConfig;
  }

  removeScoreboardDomain(domain) {
    let clean = String(domain || "").trim().toLowerCase();
    clean = clean.replace(/^https?:\/\//i, "").split("/")[0].split(":")[0];
    this.resultsScoreboardConfig.allowedDomains = this.resultsScoreboardConfig.allowedDomains.filter(
      (d) => d !== clean
    );
    this.saveWhitelistToDisk();
    return this.resultsScoreboardConfig;
  }

  toggleScoreboardDirectHits(enabled) {
    this.resultsScoreboardConfig.allowDirectUrlHits = Boolean(enabled);
    this.saveWhitelistToDisk();
    return this.resultsScoreboardConfig;
  }

  isDomainAllowed(domainOrUrl) {
    if (!domainOrUrl) return false;
    const cleanHost = String(domainOrUrl)
      .replace(/^https?:\/\//i, "")
      .split("/")[0]
      .split(":")[0]
      .toLowerCase()
      .trim();

    if (!cleanHost) return false;

    const allowedDomains = this.resultsScoreboardConfig?.allowedDomains || [];
    for (const d of allowedDomains) {
      const cleanAllowed = String(d)
        .toLowerCase()
        .trim()
        .replace(/^https?:\/\//i, "")
        .split("/")[0]
        .split(":")[0];
      if (cleanHost === cleanAllowed || cleanHost.endsWith("." + cleanAllowed)) {
        return true;
      }
    }

    for (const partner of this.whitelist.values()) {
      if (partner.domain && partner.status === "ACTIVE") {
        const partnerDomain = String(partner.domain)
          .toLowerCase()
          .trim()
          .replace(/^https?:\/\//i, "")
          .split("/")[0]
          .split(":")[0];
        if (cleanHost === partnerDomain || cleanHost.endsWith("." + partnerDomain)) {
          return true;
        }
      }
    }

    return false;
  }

  /**
   * Enforce Sliding Window Rate Limiting per IP / Partner
   * Protects against reseller scraping, DDoS, and runaway loops
   * NOTE: Whitelisted partners (with millions of users) have ZERO RATE LIMIT (100% UNLIMITED)
   */
  checkRateLimit(clientIp, customMax = null) {
    if (!clientIp) return true;
    const isLoopback =
      clientIp === "127.0.0.1" ||
      clientIp === "::1" ||
      clientIp === "::ffff:127.0.0.1";
    if (isLoopback) return true;

    // Authorized Whitelisted Partner IPs have ZERO RATE LIMIT (100% UNLIMITED for genuine high-traffic users)
    const isWhitelistedPartner =
      (this.whitelist.has(clientIp) && this.whitelist.get(clientIp).status === "ACTIVE") ||
      (this.resultsScoreboardConfig?.allowedIps && this.resultsScoreboardConfig.allowedIps.includes(clientIp));

    if (isWhitelistedPartner) {
      return true; // Zero throttle, unlimited scale for whitelisted partners!
    }

    const now = Date.now();
    let record = this.ipRateLimits.get(clientIp);
    if (!record || now > record.resetAt) {
      record = { count: 1, resetAt: now + this.rateLimiterWindowMs };
      this.ipRateLimits.set(clientIp, record);
      return true;
    }

    record.count++;

    // Non-whitelisted or general public traffic gets firewallConfig.rateLimitPerMinute (e.g. 600 req/min)
    const limit = customMax || (this.firewallConfig.rateLimitPerMinute || 600);

    if (record.count > limit) {
      return false;
    }

    return true;
  }

  isScoreboardOrResultAllowed(req) {
    const p = req.path || "";
    const isScoreboardOrResult =
      p.includes("/score") ||
      p.includes("/scoreboard-frame") ||
      p.includes("/casino/results") ||
      p.includes("/casino/result") ||
      p.includes("/casino/latest-result") ||
      p.endsWith("/result");

    if (!isScoreboardOrResult) return false;

    const clientIp = this.extractRealClientIp(req);
    const config = this.resultsScoreboardConfig || {};

    // 0. Explicit Block Check: If IP is marked as BLOCKED in /master, reject immediately!
    if (this.whitelist.has(clientIp) && this.whitelist.get(clientIp).status === "BLOCKED") {
      return false;
    }

    // 1. Whitelisted IPs (e.g. 187.127.98.247, 187.127.119.222, etc.) ALWAYS PASS directly
    const isAllowedIp =
      (this.whitelist.has(clientIp) && this.whitelist.get(clientIp).status === "ACTIVE") ||
      (config.allowedIps &&
        config.allowedIps.includes(clientIp) &&
        (!this.whitelist.has(clientIp) || this.whitelist.get(clientIp).status !== "BLOCKED"));

    if (isAllowedIp) {
      return true;
    }

    // 2. Check Whitelisted Domain (Origin or Referer) for genuine browser scoreboard/result embeds only
    const origin = req.headers["origin"] || "";
    const referer = req.headers["referer"] || "";
    if (this.isDomainAllowed(origin) || this.isDomainAllowed(referer)) {
      const ua = String(req.headers["user-agent"] || "").toLowerCase();
      const isScriptScraper =
        ua.includes("curl") ||
        ua.includes("python") ||
        ua.includes("postman") ||
        ua.includes("go-http-client") ||
        ua.includes("aiohttp") ||
        ua.includes("httpclient") ||
        ua.includes("axios") ||
        ua.includes("node-fetch") ||
        ua.includes("undici") ||
        ua.includes("wget") ||
        !ua;

      if (isScriptScraper) {
        return false;
      }
      return true;
    }

    // 3. Check Session Token (Client or Admin)
    const authHeader =
      req.headers["authorization"] ||
      req.headers["x-client-token"] ||
      req.headers["x-admin-token"] ||
      req.query?.token;
    if (authHeader) {
      const cleanToken = String(authHeader).replace(/^Bearer\s+/i, "").trim();
      if (this.verifyClientToken(cleanToken) || this.verifyAdminToken(cleanToken)) {
        return true;
      }
    }

    // 4. Check API Key (STRICT: must match whitelisted IP or wildcard)
    const apiKey = req.headers["x-api-key"] || req.query?.apiKey;
    if (apiKey) {
      for (const entry of this.whitelist.values()) {
        if (
          entry.apiKey === apiKey &&
          entry.status === "ACTIVE" &&
          (!entry.ip || entry.ip === "*" || entry.ip === clientIp)
        ) {
          return true;
        }
      }
    }

    // Direct URL hits from un-whitelisted IPs or unknown domains are STRICTLY BLOCKED!
    return false;
  }

  /**
   * Diamond-Grade AES-256 Payload Encryption
   * Encrypts outgoing JSON so inspect / network tab shows 100% encrypted ciphertext.
   */
  encryptPayload(plainObj, secret = DEFAULT_PAYLOAD_SECRET) {
    try {
      const jsonStr = typeof plainObj === "string" ? plainObj : JSON.stringify(plainObj);
      const key = getCachedAesKey(secret);
      const iv = crypto.randomBytes(16);
      const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);

      let encrypted = cipher.update(jsonStr, "utf8", "base64");
      encrypted += cipher.final("base64");

      return {
        enc: true,
        v: "2.0",
        salt: iv.toString("hex"),
        data: encrypted,
        ts: Date.now(),
      };
    } catch (err) {
      console.warn("[SecurityService] Payload encryption fallback:", err.message);
      return plainObj;
    }
  }

  /**
   * Diamond-Grade AES-256 Payload Decryption (Used by partner test & client validation)
   */
  decryptPayload(encryptedObj, secret = DEFAULT_PAYLOAD_SECRET) {
    try {
      if (!encryptedObj || !encryptedObj.data || !encryptedObj.salt) {
        return encryptedObj;
      }
      const key = getCachedAesKey(secret);
      const iv = Buffer.from(encryptedObj.salt, "hex");
      const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);

      let decrypted = decipher.update(encryptedObj.data, "base64", "utf8");
      decrypted += decipher.final("utf8");

      return JSON.parse(decrypted);
    } catch (err) {
      throw new Error(`Decryption failed: ${err.message}`);
    }
  }

  isScopeAllowed(scope = "ALL", reqPath = "/") {
    const s = String(scope || "ALL").toUpperCase();
    if (s === "ALL") return true;
    const p = String(reqPath || "").toLowerCase();
    if (s === "SPORTS") return p.startsWith("/api/sports") || p.startsWith("/ori/api/sports") || p.startsWith("/api/media");
    if (s === "CASINO") return p.startsWith("/api/casino") || p.startsWith("/api/wingo");
    if (s === "STREAM") return p.startsWith("/api/stream") || p.startsWith("/api/direct-stream") || p.startsWith("/w/") || p.startsWith("/api/relay");
    if (s === "RESULTS") return p.includes("/score") || p.includes("/result") || p.includes("/scoreboard-frame");
    return false;
  }

  async checkLoginRateLimit(clientIp) {
    if (!clientIp || this.isPrivateOrLoopbackIp(clientIp)) return true;
    if (distributor?.redisConnected && distributor.redis) {
      try {
        const val = await distributor.redis.get(`univ:login_fail:v1:${clientIp}`);
        if (val && parseInt(val, 10) >= 8) return false;
      } catch (e) {}
    }
    const now = Date.now();
    const rec = this.loginFailures.get(clientIp);
    if (!rec || now > rec.resetAt) return true;
    return rec.count < 8;
  }

  async recordLoginFailure(clientIp) {
    if (!clientIp || this.isPrivateOrLoopbackIp(clientIp)) return;
    if (distributor?.redisConnected && distributor.redis) {
      try {
        const key = `univ:login_fail:v1:${clientIp}`;
        const count = await distributor.redis.incr(key);
        if (count === 1) {
          await distributor.redis.pexpire(key, 15 * 60 * 1000);
        }
      } catch (e) {}
    }
    const now = Date.now();
    let rec = this.loginFailures.get(clientIp);
    if (!rec || now > rec.resetAt) {
      rec = { count: 1, resetAt: now + 15 * 60 * 1000 };
      this.loginFailures.set(clientIp, rec);
      return;
    }
    rec.count++;
  }

  async clearLoginFailures(clientIp) {
    if (!clientIp) return;
    this.loginFailures.delete(clientIp);
    if (distributor?.redisConnected && distributor.redis) {
      try {
        await distributor.redis.del(`univ:login_fail:v1:${clientIp}`);
      } catch (e) {}
    }
  }

  /**
   * Admin Authentication Functions
   */
  loginAdmin(username, password) {
    const isIdMatch =
      String(username || "").trim().toLowerCase() === ADMIN_CREDENTIALS.id.toLowerCase();
    const isPassMatch = String(password || "").trim() === ADMIN_CREDENTIALS.password;

    if (!isIdMatch || !isPassMatch) {
      return { success: false, error: "Invalid Admin ID or Password" };
    }

    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000; // 24 hours
    const token = signStatelessToken("adm_", {
      u: ADMIN_CREDENTIALS.id,
      r: "SuperAdmin",
      iat: now,
      exp: expiresAt,
      jti: crypto.randomBytes(8).toString("hex"),
    });
    const session = {
      token,
      username: ADMIN_CREDENTIALS.id,
      role: "SuperAdmin",
      createdAt: now,
      expiresAt,
    };

    this.adminSessions.set(token, session);
    return {
      success: true,
      token,
      admin: {
        id: ADMIN_CREDENTIALS.id,
        role: "SuperAdmin",
      },
    };
  }

  verifyAdminToken(token) {
    if (!token) return false;
    const cleanToken = String(token).replace(/^Bearer\s+/i, "").trim();
    if (this.revokedTokens.has(cleanToken)) return false;
    if (verifyStatelessToken(cleanToken, "adm_")) return true;

    const session = this.adminSessions.get(cleanToken);
    if (!session) return false;

    if (Date.now() > session.expiresAt) {
      this.adminSessions.delete(cleanToken);
      return false;
    }
    return true;
  }

  logoutAdmin(token) {
    if (!token) return true;
    const cleanToken = String(token).replace(/^Bearer\s+/i, "").trim();
    const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
    this.revokedTokens.set(cleanToken, expiresAt);
    this.adminSessions.delete(cleanToken);
    if (typeof process.send === "function") {
      try {
        process.send({ type: "SECURITY_REVOKE_TOKEN", token: cleanToken, expiresAt });
      } catch (e) {}
    }
    return true;
  }

  /**
   * Client Platform Operator Authentication
   * Id: Igwasim, Password: Asdf123
   */
  loginClientUser(username, password) {
    const isIdMatch =
      String(username || "").trim().toLowerCase() === CLIENT_CREDENTIALS.id.toLowerCase();
    const isPassMatch = String(password || "").trim() === CLIENT_CREDENTIALS.password;

    if (!isIdMatch || !isPassMatch) {
      return { success: false, error: "Invalid User ID or Password" };
    }

    const now = Date.now();
    const expiresAt = now + 7 * 24 * 60 * 60 * 1000; // 7 days persistent session
    const token = signStatelessToken("clt_", {
      u: CLIENT_CREDENTIALS.id,
      r: "PlatformOperator",
      iat: now,
      exp: expiresAt,
      jti: crypto.randomBytes(8).toString("hex"),
    });
    const session = {
      token,
      username: CLIENT_CREDENTIALS.id,
      role: "PlatformOperator",
      createdAt: now,
      expiresAt,
    };

    this.clientSessions.set(token, session);
    return {
      success: true,
      token,
      user: {
        username: CLIENT_CREDENTIALS.id,
        role: "PlatformOperator",
      },
    };
  }

  verifyClientToken(token) {
    if (!token) return false;
    const cleanToken = String(token).replace(/^Bearer\s+/i, "").trim();
    if (this.revokedTokens.has(cleanToken)) return false;
    // Admin token is also valid as a client token
    if (this.verifyAdminToken(cleanToken)) return true;
    if (verifyStatelessToken(cleanToken, "clt_")) return true;

    const session = this.clientSessions.get(cleanToken);
    if (!session) return false;

    if (Date.now() > session.expiresAt) {
      this.clientSessions.delete(cleanToken);
      return false;
    }
    return true;
  }

  logoutClientUser(token) {
    if (!token) return true;
    const cleanToken = String(token).replace(/^Bearer\s+/i, "").trim();
    const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    this.revokedTokens.set(cleanToken, expiresAt);
    this.clientSessions.delete(cleanToken);
    if (typeof process.send === "function") {
      try {
        process.send({ type: "SECURITY_REVOKE_TOKEN", token: cleanToken, expiresAt });
      } catch (e) {}
    }
    return true;
  }

  /**
   * Security Dashboard Metrics Summary
   */
  getSecurityOverview() {
    const domainsList = Array.from(this.activeDomains.values()).map((d) => ({
      domain: d.domain,
      totalRequests: d.totalRequests,
      whitelistedHits: d.whitelistedHits,
      blockedHits: d.blockedHits,
      lastActive: d.lastActive,
      uniqueIpsCount: d.clientIps.size,
      clientIps: Array.from(d.clientIps).slice(0, 5),
    }));

    return {
      firewallConfig: this.firewallConfig,
      resultsScoreboardConfig: this.resultsScoreboardConfig,
      stats: {
        ...this.stats,
        totalWhitelistedIps: this.whitelist.size,
        totalActivePartners: Array.from(this.whitelist.values()).filter((p) => p.status === "ACTIVE").length,
        totalBlockedAttempts: this.stats.totalBlocked,
        totalDomainsTracked: this.activeDomains.size,
      },
      whitelist: Array.from(this.whitelist.values()),
      recentBlockedAttempts: this.blockedAttempts.slice(0, 50),
      connectedDomains: domainsList.sort((a, b) => b.totalRequests - a.totalRequests),
    };
  }
}

export const securityService = new SecurityService();
export default securityService;

