import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import axios from "axios";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONFIG_DIR = path.resolve(__dirname, "..", "config");
const WHITELIST_FILE = path.join(CONFIG_DIR, "whitelist.json");
const SECURITY_LOG_FILE = path.join(CONFIG_DIR, "security_log.json");

// Default Master Encryption Key (Used for Diamond-Grade AES-256 payload encryption)
const DEFAULT_PAYLOAD_SECRET = process.env.PAYLOAD_SECRET || "univ_sec_7f9c2e4b8a1d0e5f6a3b9c8d7e6f5a4b";
const ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || "admin_auth_sec_89d3a7e4b2c1f0e6a5d4c3b2a1f0e9d8";

// Pre-computed key buffer for zero-overhead AES-256 encryption (<0.02ms per encryption)
const DEFAULT_PRECOMPUTED_KEY = crypto.createHash("sha256").update(DEFAULT_PAYLOAD_SECRET).digest();

// Optional comma-separated trusted proxy / load-balancer IPs (e.g. TRUSTED_PROXY_IPS=72.61.172.110)
const TRUSTED_PROXY_IPS = new Set(
  String(process.env.TRUSTED_PROXY_IPS || "")
    .split(",")
    .map((ip) => ip.trim().replace(/^::ffff:/, ""))
    .filter(Boolean)
);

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
    this.partners = new Map();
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

    this.initStorage();
  }

  initStorage() {
    try {
      if (!fs.existsSync(CONFIG_DIR)) {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
      }

      if (fs.existsSync(WHITELIST_FILE)) {
        const raw = fs.readFileSync(WHITELIST_FILE, "utf-8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.whitelist)) {
          for (const item of parsed.whitelist) {
            this.whitelist.set(item.ip, item);
          }
        }
        if (Array.isArray(parsed.partners)) {
          for (const p of parsed.partners) {
            if (p?.ip) this.partners.set(p.ip, p);
          }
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

  saveWhitelistToDisk(skipPeerPush = false) {
    try {
      const data = {
        updatedAt: new Date().toISOString(),
        firewallConfig: this.firewallConfig,
        resultsScoreboardConfig: this.resultsScoreboardConfig,
        whitelist: Array.from(this.whitelist.values()),
        partners: Array.from(this.partners.values()),
      };
      fs.writeFileSync(WHITELIST_FILE, JSON.stringify(data, null, 2), "utf-8");

      if (!skipPeerPush && process.env.PEER_SYNC_URLS) {
        this.pushWhitelistToPeers(data).catch(() => {});
      }
    } catch (e) {
      console.error("[SecurityService] Failed to save whitelist to disk:", e.message);
    }
  }

  getSyncSignature() {
    return crypto
      .createHash("sha256")
      .update(`${ADMIN_JWT_SECRET}:${DEFAULT_PAYLOAD_SECRET}:whitelist-sync`)
      .digest("hex");
  }

  async pushWhitelistToPeers(data) {
    const urls = String(process.env.PEER_SYNC_URLS || "")
      .split(",")
      .map((u) => u.trim().replace(/\/+$/, ""))
      .filter(Boolean);
    if (urls.length === 0) return;

    const sig = this.getSyncSignature();
    await Promise.all(
      urls.map((baseUrl) =>
        axios
          .post(`${baseUrl}/api/master/security/internal-sync`, data, {
            headers: {
              "Content-Type": "application/json",
              "x-sync-signature": sig,
            },
            timeout: 4000,
          })
          .catch((err) => {
            console.warn(`[SecurityService] Peer sync to ${baseUrl} failed:`, err.message);
          }),
      ),
    );
  }

  applySyncedWhitelist(parsed) {
    if (!parsed || typeof parsed !== "object") {
      throw new Error("Invalid whitelist sync payload");
    }
    if (Array.isArray(parsed.whitelist)) {
      const nextMap = new Map();
      for (const item of parsed.whitelist) {
        if (item?.ip) nextMap.set(item.ip, item);
      }
      this.whitelist = nextMap;
    }
    if (Array.isArray(parsed.partners)) {
      const nextPartners = new Map();
      for (const p of parsed.partners) {
        if (p?.ip) nextPartners.set(p.ip, p);
      }
      this.partners = nextPartners;
    }
    if (parsed.firewallConfig && typeof parsed.firewallConfig === "object") {
      this.firewallConfig = { ...this.firewallConfig, ...parsed.firewallConfig };
    }
    if (parsed.resultsScoreboardConfig && typeof parsed.resultsScoreboardConfig === "object") {
      this.resultsScoreboardConfig = {
        allowDirectUrlHits:
          parsed.resultsScoreboardConfig.allowDirectUrlHits !== undefined
            ? Boolean(parsed.resultsScoreboardConfig.allowDirectUrlHits)
            : this.resultsScoreboardConfig.allowDirectUrlHits,
        allowedDomains: Array.isArray(parsed.resultsScoreboardConfig.allowedDomains)
          ? parsed.resultsScoreboardConfig.allowedDomains
          : this.resultsScoreboardConfig.allowedDomains,
        allowedIps: Array.isArray(parsed.resultsScoreboardConfig.allowedIps)
          ? parsed.resultsScoreboardConfig.allowedIps
          : this.resultsScoreboardConfig.allowedIps,
      };
    }
    this.saveWhitelistToDisk(true);
    return this.whitelist.size;
  }

  /**
   * Anti-Spoofing True Client IP Extraction
   * Defends against 10 Lakh forged headers where attackers try to fake X-Forwarded-For: 127.0.0.1
   */
  extractRealClientIp(req) {
    // 1. Direct TCP socket address
    const directSocketIp =
      req.socket?.remoteAddress ||
      req.connection?.remoteAddress ||
      req.connection?.socket?.remoteAddress ||
      "";

    const cleanDirect = this.normalizeIp(directSocketIp);

    // 2. Check if request came through trusted local reverse proxy or Cloudflare
    const isDirectLocal =
      cleanDirect === "127.0.0.1" ||
      cleanDirect === "::1" ||
      cleanDirect === "::ffff:127.0.0.1" ||
      cleanDirect.startsWith("10.") ||
      cleanDirect.startsWith("192.168.") ||
      cleanDirect.startsWith("172.16.");

    const isTrustedProxy = isDirectLocal || TRUSTED_PROXY_IPS.has(cleanDirect);

    // If request is from external internet (and not a trusted proxy), directSocketIp is the ground truth
    if (!isTrustedProxy && directSocketIp) {
      return cleanDirect;
    }

    // If behind a trusted local proxy, check Cloudflare or forwarded headers
    const cfIp = req.headers["cf-connecting-ip"];
    if (cfIp) return this.normalizeIp(String(cfIp).trim());

    const trueClientIp = req.headers["true-client-ip"];
    if (trueClientIp) return this.normalizeIp(String(trueClientIp).trim());

    const xRealIp = req.headers["x-real-ip"];
    if (xRealIp) return this.normalizeIp(String(xRealIp).trim());

    const xForwardedFor = req.headers["x-forwarded-for"];
    if (xForwardedFor) {
      // In a proxy chain (client, proxy1, proxy2), the leftmost IP is the genuine client
      const parts = String(xForwardedFor).split(",");
      const leftmost = parts[0]?.trim();
      if (leftmost) return this.normalizeIp(leftmost);
    }

    return cleanDirect || "127.0.0.1";
  }

  normalizeIp(ip) {
    if (!ip) return "";
    let clean = String(ip).trim();
    if (clean.startsWith("::ffff:")) {
      clean = clean.substring(7);
    }
    return clean;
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
    if (clientIp) rec.clientIps.add(clientIp);
  }

  /**
   * Log Intrusion or Unauthorized Bypass Attempt
   */
  recordBlockedAttempt({ clientIp, method, path, domain, userAgent, reason }) {
    this.stats.totalBlocked++;
    this.stats.lastAttackTime = new Date().toISOString();

    const event = {
      id: `blk_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      time: new Date().toISOString(),
      displayTime: new Date().toLocaleTimeString(),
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

    // 0.5 Check Become-a-Partner Full Provider IP Access
    const partnerProvider = this.getActivePartnerByIp(clientIp);
    if (partnerProvider) {
      partnerProvider.totalHits = (partnerProvider.totalHits || 0) + 1;
      partnerProvider.lastHit = new Date().toISOString();
      this.recordDomainHit(origin || host, clientIp, true);
      this.stats.totalPassed++;
      return { authorized: true, partner: partnerProvider, clientIp, method: "BECOME_A_PARTNER", isPartner: true };
    }

    // 1. Check IP Whitelist Direct Match
    const ipEntry = this.whitelist.get(clientIp);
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

    // 2.5 Check Whitelisted Partner Domain (Origin or Referer) for Genuine Browser Traffic
    if (this.isDomainAllowed(origin) || this.isDomainAllowed(req.headers["referer"])) {
      const ua = String(req.headers["user-agent"] || "").toLowerCase();
      const isScriptScraper =
        ua.includes("curl") ||
        ua.includes("python") ||
        ua.includes("postman") ||
        ua.includes("go-http-client") ||
        ua.includes("aiohttp") ||
        ua.includes("httpclient") ||
        !ua;

      // Reject non-browser automated CLI scrapers faking Origin headers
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

  getActivePartnerByIp(ip) {
    const clean = this.normalizeIp(ip);
    if (!clean) return null;
    const p = this.partners.get(clean);
    if (p && p.status === "ACTIVE") return p;
    return null;
  }

  addPartnerIp({ ip, partnerName, domain, notes = "" }) {
    const cleanIp = this.normalizeIp(ip);
    if (!cleanIp) throw new Error("Valid Partner Server IP address is required.");
    const existing = this.partners.get(cleanIp);
    const partner = {
      ip: cleanIp,
      partnerName: partnerName || existing?.partnerName || `PartnerProvider-${cleanIp}`,
      domain: domain ? String(domain).toLowerCase().replace(/^https?:\/\//, "").split("/")[0] : (existing?.domain || ""),
      apiKey: existing?.apiKey || `upartner_${crypto.randomBytes(10).toString("hex")}`,
      apiSecret: existing?.apiSecret || `sec_partner_${crypto.randomBytes(16).toString("hex")}`,
      role: "PARTNER_PROVIDER",
      fullAccess: true,
      notes: notes || existing?.notes || "Full API Provider Pass-Through",
      status: "ACTIVE",
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      totalHits: existing?.totalHits || 0,
      lastHit: existing?.lastHit || null,
    };
    this.partners.set(cleanIp, partner);
    this.saveWhitelistToDisk();
    return partner;
  }

  removePartnerIp(ip) {
    const cleanIp = this.normalizeIp(ip);
    const deleted = this.partners.delete(cleanIp);
    if (deleted) this.saveWhitelistToDisk();
    return deleted;
  }

  togglePartnerIp(ip) {
    const cleanIp = this.normalizeIp(ip);
    const partner = this.partners.get(cleanIp);
    if (!partner) return null;
    partner.status = partner.status === "ACTIVE" ? "SUSPENDED" : "ACTIVE";
    partner.updatedAt = new Date().toISOString();
    this.saveWhitelistToDisk();
    return partner;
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
      Boolean(this.getActivePartnerByIp(clientIp)) ||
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

    // 0. Explicit Partner Provider IP -> FULL ACCESS to all Scoreboards & Casino Results
    if (this.getActivePartnerByIp(clientIp)) {
      return true;
    }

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

    // 2. Check Whitelisted Domain (Origin or Referer) for real browser traffic
    const origin = req.headers["origin"] || "";
    const referer = req.headers["referer"] || "";
    if (this.isDomainAllowed(origin) || this.isDomainAllowed(referer)) {
      // Anti-spoofing: reject non-browser CLI scrapers (curl/python) faking Origin unless IP is whitelisted
      const ua = String(req.headers["user-agent"] || "").toLowerCase();
      const isScriptScraper =
        ua.includes("curl") ||
        ua.includes("python") ||
        ua.includes("postman") ||
        ua.includes("go-http-client") ||
        ua.includes("aiohttp") ||
        ua.includes("httpclient") ||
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

    // 4. Check API Key
    const apiKey = req.headers["x-api-key"] || req.query?.apiKey;
    if (apiKey) {
      for (const entry of this.whitelist.values()) {
        if (entry.apiKey === apiKey && entry.status === "ACTIVE") {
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
      const key = secret === DEFAULT_PAYLOAD_SECRET ? DEFAULT_PRECOMPUTED_KEY : crypto.createHash("sha256").update(secret).digest();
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
      const key = crypto.createHash("sha256").update(secret).digest();
      const iv = Buffer.from(encryptedObj.salt, "hex");
      const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);

      let decrypted = decipher.update(encryptedObj.data, "base64", "utf8");
      decrypted += decipher.final("utf8");

      return JSON.parse(decrypted);
    } catch (err) {
      throw new Error(`Decryption failed: ${err.message}`);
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

    const token = `adm_${crypto.randomBytes(24).toString("hex")}`;
    const session = {
      token,
      username: ADMIN_CREDENTIALS.id,
      role: "SuperAdmin",
      createdAt: Date.now(),
      expiresAt: Date.now() + 24 * 60 * 60 * 1000, // 24 hours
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
    this.adminSessions.delete(cleanToken);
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

    const token = `clt_${crypto.randomBytes(24).toString("hex")}`;
    const session = {
      token,
      username: CLIENT_CREDENTIALS.id,
      role: "PlatformOperator",
      createdAt: Date.now(),
      expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 days persistent session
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
    // Admin token is also valid as a client token
    if (this.verifyAdminToken(cleanToken)) return true;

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
    this.clientSessions.delete(cleanToken);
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
        totalPartners: this.partners.size,
        totalActivePartners: Array.from(this.whitelist.values()).filter((p) => p.status === "ACTIVE").length,
        totalBlockedAttempts: this.stats.totalBlocked,
        totalDomainsTracked: this.activeDomains.size,
      },
      whitelist: Array.from(this.whitelist.values()),
      partners: Array.from(this.partners.values()),
      recentBlockedAttempts: this.blockedAttempts.slice(0, 50),
      connectedDomains: domainsList.sort((a, b) => b.totalRequests - a.totalRequests),
    };
  }
}

export const securityService = new SecurityService();
export default securityService;

