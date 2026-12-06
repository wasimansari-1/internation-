import { securityService } from "../services/securityService.js";

function attachEncryptionInterceptor(req, res, partner, isHtmlFrame) {
  const wantsEncryption =
    req.headers["x-payload-encryption"] === "aes-256" ||
    req.headers["x-payload-encryption"] === "true" ||
    req.query?.encrypt === "true" ||
    (Boolean(req.headers["x-api-key"]) && securityService.firewallConfig.payloadEncryption);

  if (wantsEncryption && !isHtmlFrame) {
    const originalJson = res.json.bind(res);
    res.json = (body) => {
      if (!body || body.enc === true || body.success === false) {
        return originalJson(body);
      }
      const secret = partner?.apiSecret || undefined;
      const encrypted = securityService.encryptPayload(body, secret);
      return originalJson(encrypted);
    };
  }
}

/**
 * Enterprise IP Whitelist & Firewall Guard Middleware
 * Validates real client IP against the authorized whitelist and partner API keys.
 */
export const ipWhitelistGuard = (req, res, next) => {
  const p = req.path || "";
  const isHtmlFrame =
    p.includes("/scoreboard-frame") ||
    p.includes("/embed") ||
    p.includes("/player") ||
    p.includes("/stream-proxy");

  if (p.startsWith("/api/") || p.startsWith("/ori/api/") || p.startsWith("/w/")) {
    const resolvedIp = securityService.extractRealClientIp(req);
    req.clientIp = resolvedIp;
    const wlEntry = securityService.whitelist.get(resolvedIp);
    if (wlEntry && wlEntry.status === "ACTIVE") {
      req.partner = wlEntry;
      req.authMethod = "IP_WHITELIST";
    }
  }

  // 1. Bypass public static assets, favicon, frontend pages, authentication endpoints, and UI iframe frames
  if (
    p.startsWith("/assets") ||
    p.startsWith("/stream-assets") ||
    p.startsWith("/player") ||
    p.endsWith(".js") ||
    p.endsWith(".css") ||
    p.endsWith(".png") ||
    p.endsWith(".jpg") ||
    p.endsWith(".ico") ||
    p.endsWith(".svg") ||
    p === "/" ||
    p === "/master" ||
    p === "/sports" ||
    p === "/docs" ||
    p === "/wingo" ||
    p === "/api/health" ||
    p.startsWith("/api/public/config") ||
    p.startsWith("/api/auth/client-login") ||
    p.startsWith("/api/auth/client-verify") ||
    p.startsWith("/api/auth/client-logout") ||
    p.startsWith("/api/admin/auth/login") ||
    p.startsWith("/api/admin/auth/verify") ||
    p.startsWith("/api/master/auth/login") ||
    p.startsWith("/api/master/auth/verify")
  ) {
    return next();
  }

  const clientIp = securityService.extractRealClientIp(req);
  req.clientIp = clientIp;
  const isWhitelistedIp =
    securityService.whitelist.has(clientIp) &&
    securityService.whitelist.get(clientIp).status === "ACTIVE";

  // 1.3 Dedicated Scoreboard & Casino Results Whitelist Pass-Through
  // Allows requests originating from whitelisted domains (e.g. aura.igambli.com, exchange444.com, king444.art),
  // or whitelisted partner IPs (e.g. 187.127.98.247, 23.111.15.175).
  // Any unauthorized domain or un-whitelisted IP hitting these endpoints is STRICTLY BLOCKED!
  const isScoreboardOrResult =
    p.includes("/score") ||
    p.includes("/scoreboard-frame") ||
    p.includes("/casino/results") ||
    p.includes("/casino/result") ||
    p.includes("/casino/latest-result") ||
    p.endsWith("/result");

  if (isScoreboardOrResult) {
    if (securityService.isScoreboardOrResultAllowed(req)) {
      const origin = req.headers["origin"] || req.headers["referer"] || "";
      securityService.recordDomainHit(origin || req.headers["host"] || "direct", clientIp, true);
      securityService.stats.totalPassed++;
      req.clientIp = clientIp;
      req.authMethod = isWhitelistedIp ? "IP_WHITELIST" : "SCOREBOARD_WHITELIST";
      if (isWhitelistedIp) req.partner = securityService.whitelist.get(clientIp);
      attachEncryptionInterceptor(req, res, req.partner, isHtmlFrame);
      return next();
    } else {
      req.authMethod = "BLOCKED";
      return res.status(403).json({
        success: false,
        error: "Access Denied: Domain or IP not whitelisted for Scoreboard & Results.",
        code: "ERR_IP_NOT_WHITELISTED",
        clientIp,
        contact: [
          "+63 945 146 9623",
          "+63 915 922 4695"
        ],
        whatsapp: "https://wa.me/639159224695",
        message: "Please contact administration on WhatsApp to whitelist your domain or IP: +63 945 146 9623 / +63 915 922 4695",
        documentation: "/docs"
      });
    }
  }

  // 1.4 Whitelisted Partner IP Fast-Path (Igmaster1, Partner-23.111.15.175, etc.)
  // Enforces partner API key validation (if supplied), partner scope, and AES-256 response encryption
  if (isWhitelistedIp) {
    const partner = securityService.whitelist.get(clientIp);
    const suppliedKey = req.headers["x-api-key"] || req.query?.apiKey;
    if (suppliedKey && partner.apiKey && suppliedKey !== partner.apiKey) {
      // Allow only if supplied key matches another active entry explicitly bound to this IP or wildcard
      const matchedEntry = Array.from(securityService.whitelist.values()).find(
        (e) => e.apiKey === suppliedKey && e.status === "ACTIVE" && (!e.ip || e.ip === "*" || e.ip === clientIp),
      );
      if (!matchedEntry) {
        req.authMethod = "BLOCKED";
        return res.status(403).json({
          success: false,
          error: "Access Denied: Invalid X-API-Key for this IP address.",
          code: "ERR_INVALID_API_KEY",
          clientIp,
        });
      }
      req.partner = matchedEntry;
    } else {
      req.partner = partner;
    }

    if (!securityService.isScopeAllowed(req.partner.scope, p)) {
      req.authMethod = "BLOCKED";
      return res.status(403).json({
        success: false,
        error: `Access Denied: Your plan scope (${req.partner.scope}) does not cover ${p}.`,
        code: "ERR_SCOPE_RESTRICTED",
        clientIp,
      });
    }

    req.partner.totalHits = (req.partner.totalHits || 0) + 1;
    req.partner.lastHit = new Date().toISOString();
    securityService.stats.totalPassed++;
    req.clientIp = clientIp;
    req.authMethod = "IP_WHITELIST";
    attachEncryptionInterceptor(req, res, req.partner, isHtmlFrame);
    return next();
  }

  // 1.5 Block Direct Browser Document Navigation to Raw Data APIs
  // Prevents unauthorized users or manual address bar typing from scraping raw live odds / market data in Chrome
  const isDirectBrowserDocNav =
    !isHtmlFrame &&
    (req.headers["sec-fetch-dest"] === "document" ||
      req.headers["sec-fetch-mode"] === "navigate" ||
      (req.headers["accept"] && req.headers["accept"].includes("text/html"))) &&
    !req.headers["x-requested-with"];

  const isRawDataEndpoint =
    !isHtmlFrame &&
    (p.startsWith("/api/casino") ||
      p.startsWith("/api/sports") ||
      p.startsWith("/ori/api/sports") ||
      p.startsWith("/api/stream/watch-link"));

  // Check if session token or admin auth is provided in request
  const authHeader =
    req.headers["authorization"] ||
    req.headers["x-client-token"] ||
    req.headers["x-admin-token"] ||
    req.query?.token;
  const hasValidSession =
    authHeader &&
    (securityService.verifyClientToken(String(authHeader).replace(/^Bearer\s+/i, "").trim()) ||
      securityService.verifyAdminToken(String(authHeader).replace(/^Bearer\s+/i, "").trim()));

  if (isDirectBrowserDocNav && isRawDataEndpoint && !hasValidSession) {
    return res.status(403).json({
      success: false,
      error: "Direct browser URL navigation is restricted. Protected API requires whitelisted client integration.",
      code: "ERR_DIRECT_ACCESS_RESTRICTED",
      clientIp,
      contact: [
        "+63 945 146 9623",
        "+63 915 922 4695"
      ],
      whatsapp: "https://wa.me/639159224695",
      message: "Direct URL access is blocked. Please contact administration on WhatsApp to purchase API access: +63 945 146 9623 / +63 915 922 4695",
      documentation: "/docs",
    });
  }

  // 1.6 Un-Whitelisted Public Traffic Rate Limiting (Protects server from scrapers & DDoS)
  if (!securityService.checkRateLimit(clientIp)) {
    return res.status(429).json({
      success: false,
      error: "Rate limit quota exceeded. Excessive traffic blocked to prevent server overload.",
      code: "ERR_RATE_LIMIT_EXCEEDED",
      clientIp,
      contact: [
        "+63 945 146 9623",
        "+63 915 922 4695"
      ],
      whatsapp: "https://wa.me/639159224695",
      message: "Rate limit exceeded. Please contact administration on WhatsApp to whitelist your IP: +63 945 146 9623 / +63 915 922 4695"
    });
  }

  // 3. Check IP Whitelist & Session / Partner Authorization
  const auth = securityService.checkAuthorization(req);

  if (!auth.authorized) {
    return res.status(403).json({
      success: false,
      error: "Access Denied: Your IP address is not authorized to access this API.",
      code: "ERR_IP_NOT_WHITELISTED",
      clientIp: auth.clientIp,
      contact: [
        "+63 945 146 9623",
        "+63 915 922 4695"
      ],
      whatsapp: "https://wa.me/639159224695",
      message: "Please contact administration on WhatsApp to purchase API access or whitelist your IP: +63 945 146 9623 / +63 915 922 4695",
      documentation: "/docs",
    });
  }

  req.partner = auth.partner || null;
  req.clientIp = auth.clientIp;
  req.authMethod = auth.method || "AUTHORIZED";

  if (req.partner && !securityService.isScopeAllowed(req.partner.scope, p)) {
    return res.status(403).json({
      success: false,
      error: `Access Denied: Your plan scope (${req.partner.scope}) does not cover ${p}.`,
      code: "ERR_SCOPE_RESTRICTED",
      clientIp: auth.clientIp,
    });
  }

  // 4. Diamond-Style Payload Encryption Interceptor
  attachEncryptionInterceptor(req, res, req.partner, isHtmlFrame);

  next();
};

/**
 * Enterprise Admin Authentication Middleware
 * Strictly guards `/api/admin/*` routes with cryptographic session token
 */
export const requireAdminAuth = (req, res, next) => {
  // Public admin auth check endpoints
  if (req.path === "/auth/login" || req.path === "/auth/verify") {
    return next();
  }

  const token =
    req.headers["authorization"] ||
    req.headers["x-admin-token"] ||
    req.query?.adminToken;

  if (!token || !securityService.verifyAdminToken(token)) {
    return res.status(401).json({
      success: false,
      error: "Admin Authorization Required. Please sign in with valid credentials.",
      code: "ERR_ADMIN_AUTH_REQUIRED",
      contact: [
        "+63 945 146 9623",
        "+63 915 922 4695"
      ],
      whatsapp: "https://wa.me/639159224695",
    });
  }

  next();
};

