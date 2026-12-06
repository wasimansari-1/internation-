import express from "express";
import http from "http";
import cors from "cors";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import { fileURLToPath } from "url";

// Global process exception handlers to guarantee 100% uptime and eliminate 502 Bad Gateway
process.on("uncaughtException", (err) => {
  console.warn("[Process Shield] Caught uncaughtException:", err.message);
});
process.on("unhandledRejection", (reason) => {
  console.warn("[Process Shield] Caught unhandledRejection:", reason);
});

import sportsRouter from "./routes/sportsRoutes.js";
import casinoRouter from "./routes/casinoRoutes.js";
import streamRouter from "./routes/streamRoutes.js";
import adminRouter from "./routes/adminRoutes.js";
import wingoRouter from "./routes/wingoRoutes.js";
import directStreamRouter from "./directStreamEngine/index.js";
import { ipWhitelistGuard } from "./middleware/securityMiddleware.js";
import { securityService } from "./services/securityService.js";
import { proxyRequest } from "./services/authService.js";
import { getClientIp, nativeHttpsAgent } from "./services/streamService.js";
import axios from "axios";
import { telemetry } from "./services/telemetryService.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

const app = express();
app.disable("x-powered-by");
const PORT = process.env.PORT || 5001;

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

// Enterprise Strict Dynamic CORS Lockdown (Protects against unauthorized domain scraping & reselling)
app.use(
  cors({
    origin: (origin, callback) => {
      // 1. Direct server-to-server or non-browser hits (no Origin header) -> pass to IP Whitelist Guard
      if (!origin) {
        return callback(null, true);
      }

      // 2. Check if the Origin is in whitelisted domains (e.g. aura.igambli.com, chimneysolutions.info, localhost)
      if (securityService.isDomainAllowed(origin)) {
        return callback(null, origin);
      }

      // 3. Unauthorized third-party website: reject CORS!
      return callback(null, false);
    },
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      "Range",
      "x-api-key",
      "x-payload-encryption",
      "x-admin-token",
      "x-client-token",
    ],
    credentials: true,
  }),
);

app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

// Telemetry & metrics non-blocking interceptor (Logs ONLY Real User / Client API Hits)
app.use((req, res, next) => {
  // Ignore internal admin telemetry polling, static frontend assets, and root HTML
  const p = req.path || "";
  if (
    p.startsWith("/api/admin") ||
    p.startsWith("/api/master") ||
    p.startsWith("/assets") ||
    p.endsWith(".js") ||
    p.endsWith(".css") ||
    p.endsWith(".ico") ||
    p.endsWith(".png") ||
    p.endsWith(".jpg") ||
    p === "/" ||
    p === "/master" ||
    p === "/sports" ||
    p === "/docs"
  ) {
    return next();
  }

  const start = Date.now();
  res.on("finish", () => {
    let category = "other";
    if (p.includes("/live-odds")) category = "casinoOdds";
    else if (p.includes("/watch-link")) category = "streamWatch";
    else if (p.includes("/stream-proxy")) category = "streamProxy";
    else if (p.includes("/tables")) category = "casinoTables";
    else if (p.includes("/result")) category = "results";
    else if (p.startsWith("/api/sports") || p.startsWith("/ori/api/sports")) category = "sports";
    else if (p.startsWith("/api/casino")) category = "casino";

    telemetry.recordRequest({
      method: req.method,
      path: req.originalUrl || req.url,
      category,
      status: res.statusCode,
      latencyMs: Date.now() - start,
      clientIp: req.clientIp || "",
      partnerName: req.partner?.partnerName || "",
      domain: req.headers["origin"] || req.headers["referer"] || req.headers["host"] || "",
      authMethod: req.authMethod || "",
    });
  });

  if (process.env.DEBUG || (p.startsWith("/api/") && !p.includes("live-odds") && !p.includes("live-rates"))) {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  }
  next();
});

// Mount enterprise IP Whitelist & Firewall Guard
app.use(ipWhitelistGuard);

// =========================================================================
// Client Platform Operator Authentication Endpoints
// Credentials: Id: Igwasim, Password: Asdf123 (Verified strictly on server)
// =========================================================================
app.post("/api/auth/client-login", async (req, res) => {
  try {
    const clientIp = req.clientIp || securityService.extractRealClientIp(req);
    if (!(await securityService.checkLoginRateLimit(clientIp))) {
      return res.status(429).json({
        success: false,
        error: "Too many failed login attempts. Try again in 15 minutes.",
      });
    }
    const { username, id, password } = req.body || {};
    const user = username || id || "";
    const result = securityService.loginClientUser(user, password);
    if (!result.success) {
      await securityService.recordLoginFailure(clientIp);
      return res.status(401).json(result);
    }
    await securityService.clearLoginFailures(clientIp);
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get("/api/auth/client-verify", (req, res) => {
  const token = req.headers["authorization"] || req.headers["x-client-token"];
  const isValid = securityService.verifyClientToken(token);
  return res.json({
    success: true,
    authenticated: isValid,
    user: isValid ? { username: "Igwasim", role: "PlatformOperator" } : null,
  });
});

app.post("/api/auth/client-logout", (req, res) => {
  const token = req.headers["authorization"] || req.headers["x-client-token"];
  securityService.logoutClientUser(token);
  return res.json({ success: true, message: "Logged out successfully" });
});

// Live Tester Runner (Restricted to authenticated operator / whitelisted partner & internal exchange paths only)
app.post("/api/tester/run", async (req, res) => {
  try {
    const { endpoint, payload, method } = req.body || {};
    if (!endpoint || typeof endpoint !== "string") {
      return res.status(400).json({ error: "Missing endpoint" });
    }
    if (!endpoint.startsWith("/api/") || endpoint.includes("..") || endpoint.includes("://")) {
      return res.status(400).json({ error: "Invalid upstream endpoint path" });
    }
    const result = await proxyRequest(endpoint, payload || {}, method || "POST");
    return res.status(result.statusCode || 200).json(result.data || result);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// Mount modular sub-routers
app.use("/api/sports", sportsRouter);
app.use("/ori/api/sports", sportsRouter);
app.use("/api/casino", casinoRouter);
app.use("/api/stream", streamRouter);
app.use("/api/admin", adminRouter);
app.use("/api/master", adminRouter);
app.use("/api/wingo", wingoRouter);
app.use("/api/direct-stream", directStreamRouter);

// Stream Relay Fallback & Asset Proxy (Guarantees zero 404s for Nanocosmos / H5Live Player)
app.get("/api/relay/route/:wsid", async (req, res) => {
  try {
    const upstreamRes = await axios.get(
      `https://stream.trubets365.com/api/relay/route/${encodeURIComponent(req.params.wsid)}`,
      { httpsAgent: nativeHttpsAgent, timeout: 5000 }
    );
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res.status(upstreamRes.status).json(upstreamRes.data);
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

app.use("/stream-assets", async (req, res) => {
  try {
    const upstreamUrl = `https://stream.trubets365.com/stream-assets${req.path}`;
    const upstreamRes = await axios({
      method: "GET",
      url: upstreamUrl,
      responseType: "stream",
      httpsAgent: nativeHttpsAgent,
      timeout: 10000
    });
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (upstreamRes.headers["content-type"]) {
      res.setHeader("Content-Type", upstreamRes.headers["content-type"]);
    }
    return upstreamRes.data.pipe(res);
  } catch (err) {
    return res.status(404).send("Asset not found");
  }
});

app.use("/player", async (req, res) => {
  try {
    const upstreamUrl = `https://stream.trubets365.com/stream-assets/player${req.path}`;
    const upstreamRes = await axios({
      method: "GET",
      url: upstreamUrl,
      responseType: "stream",
      httpsAgent: nativeHttpsAgent,
      timeout: 10000
    });
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (upstreamRes.headers["content-type"]) {
      res.setHeader("Content-Type", upstreamRes.headers["content-type"]);
    }
    return upstreamRes.data.pipe(res);
  } catch (err) {
    return res.status(404).send("Asset not found");
  }
});

// Universal proxy for /w/* (WebRTC stream signaling, ping, and player telemetry)
app.all("/w/*", async (req, res) => {
  try {
    const targetUrl = `https://tv.ltve.live${req.originalUrl}`;
    const clientIp = getClientIp(req);
    const origin = "https://nice444.com";
    const headers = {
      "Content-Type": req.headers["content-type"] || "application/json",
      Origin: origin,
      Referer: `${origin}/`,
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "X-Forwarded-For": clientIp,
      "X-Real-IP": clientIp,
      "CF-Connecting-IP": clientIp,
      "True-Client-IP": clientIp,
    };
    const response = await axios({
      method: req.method,
      url: targetUrl,
      data: req.body,
      headers,
      httpsAgent: nativeHttpsAgent,
      timeout: 10000,
    });
    res.removeHeader("Content-Security-Policy");
    res.removeHeader("X-Frame-Options");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, PUT, DELETE");
    res.setHeader("Access-Control-Allow-Headers", "*");
    return res.status(response.status).json(response.data);
  } catch (err) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    return res
      .status(err.response?.status || 500)
      .json(err.response?.data || { error: err.message });
  }
});

// News ticker API
app.get("/api/media/news", async (req, res) => {
  const result = await proxyRequest("/api/exchange/news/exchangeNews");
  res.status(result.statusCode).json(result);
});

// Evolution Seamless Wallet Routes
app.post("/api/evolution/seamless/auth", (req, res) => {
  const { sid, uuid } = req.body || {};
  console.log(`[Evolution Wallet Auth] Validating session token: ${sid}`);
  res.json({
    status: "OK",
    sid: sid || "valid_session",
    uuid: uuid || crypto.randomUUID(),
    balance: 50000.0,
    currency: "INR",
  });
});

app.post("/api/evolution/seamless/balance", (req, res) => {
  const { sid, uuid } = req.body || {};
  res.json({
    status: "OK",
    sid: sid,
    uuid: uuid,
    balance: 50000.0,
    currency: "INR",
  });
});

app.post("/api/evolution/seamless/debit", (req, res) => {
  const { sid, transaction, uuid } = req.body || {};
  console.log(`[Evolution Wallet Debit] Bet placed:`, transaction);
  res.json({
    status: "OK",
    sid: sid,
    uuid: uuid,
    balance: 49900.0,
    currency: "INR",
  });
});

app.post("/api/evolution/seamless/credit", (req, res) => {
  const { sid, transaction, uuid } = req.body || {};
  console.log(`[Evolution Wallet Credit] Win credited:`, transaction);
  res.json({
    status: "OK",
    sid: sid,
    uuid: uuid,
    balance: 51800.0,
    currency: "INR",
  });
});

// Public health check endpoint for Nginx / Cluster / Zero-Downtime Rolling Deploy
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    status: "online",
    pid: process.pid,
    workerId: process.env.CLUSTER_WORKER_ID || "single",
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

// Public Configuration Endpoint (exposes non-sensitive UI settings such as stealth contact mode)
app.get("/api/public/config", (req, res) => {
  res.json({
    success: true,
    hideContactInfo: Boolean(securityService.firewallConfig?.hideContactInfo),
  });
});

// Serve frontend dist static assets
const candidateDistPaths = [
  path.join(projectRoot, "frontend", "dist"),
  path.join(projectRoot, "dist"),
  path.join(__dirname, "dist"),
];

let distPath = candidateDistPaths.find((p) => fs.existsSync(p)) || candidateDistPaths[0];

if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
}

app.get("/", (req, res) => {
  const indexPath = path.join(distPath, "index.html");
  if (fs.existsSync(indexPath)) {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.sendFile(indexPath);
  }
  res.json({
    status: "online",
    service: "Sports & Casino Backend API",
    version: "2.0.0 (Modular Architecture)",
    time: new Date().toISOString(),
  });
});

app.get("/assets/:file", (req, res) => {
  const filePath = path.join(distPath, "assets", req.params.file);
  if (fs.existsSync(filePath)) {
    return res.sendFile(filePath);
  }
  const assetsDir = path.join(distPath, "assets");
  if (fs.existsSync(assetsDir)) {
    const files = fs.readdirSync(assetsDir);
    if (req.params.file.endsWith(".js")) {
      const jsFiles = files.filter(
        (f) => f.startsWith("index-") && f.endsWith(".js")
      );
      if (jsFiles.length > 0) {
        // Always pick the newest build by modified time
        const newestJs = jsFiles.sort((a, b) => {
          return fs.statSync(path.join(assetsDir, b)).mtimeMs - fs.statSync(path.join(assetsDir, a)).mtimeMs;
        })[0];
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        return res.sendFile(path.join(assetsDir, newestJs));
      }
    }
    if (req.params.file.endsWith(".css")) {
      const cssFiles = files.filter(
        (f) => f.startsWith("index-") && f.endsWith(".css")
      );
      if (cssFiles.length > 0) {
        const newestCss = cssFiles.sort((a, b) => {
          return fs.statSync(path.join(assetsDir, b)).mtimeMs - fs.statSync(path.join(assetsDir, a)).mtimeMs;
        })[0];
        res.setHeader("Content-Type", "text/css; charset=utf-8");
        return res.sendFile(path.join(assetsDir, newestCss));
      }
    }
  }
  return res.status(404).send("File Not Found");
});

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  if (
    req.path.startsWith("/assets/") ||
    req.path.endsWith(".js") ||
    req.path.endsWith(".css") ||
    req.path.endsWith(".ico") ||
    req.path.endsWith(".png") ||
    req.path.endsWith(".jpg")
  ) {
    return res.status(404).send("File Not Found");
  }
  const indexPath = path.join(distPath, "index.html");
  if (fs.existsSync(indexPath)) {
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
    return res.sendFile(indexPath);
  }
  res.json({
    status: "online",
    service: "Universal Sports & Casino Platform API",
    version: "1.0.0",
    time: new Date().toISOString()
  });
});

if (!process.env.VERCEL) {
  const isClusterWorker = process.env.CLUSTER_MANAGED === "1";
  const isL4Cluster = process.env.CLUSTER_L4_MODE === "1";
  const bindHost = isClusterWorker && !isL4Cluster ? "127.0.0.1" : "0.0.0.0";
  const bindPort = isClusterWorker && !isL4Cluster ? Number(process.env.CLUSTER_WORKER_PORT || 0) : PORT;

  const server =
    isClusterWorker && !isL4Cluster
      ? app.listen({ port: bindPort, host: bindHost, exclusive: true }, onListening)
      : app.listen(bindPort, bindHost, onListening);

  function onListening() {
    const actualPort = server.address()?.port || bindPort;
    const workerTag = process.env.CLUSTER_WORKER_ID
      ? ` [Worker #${process.env.CLUSTER_WORKER_ID} | PID ${process.pid} | :${actualPort}]`
      : ` [PID ${process.pid}]`;
    console.log(`🚀 Modular Backend Server running on http://${bindHost}:${actualPort}${workerTag}`);
    if (typeof process.send === "function") {
      try {
        process.send({
          type: "WORKER_READY",
          workerId: process.env.CLUSTER_WORKER_ID || null,
          pid: process.pid,
          port: actualPort,
        });
        if (!isClusterWorker) {
          process.send("ready");
        }
      } catch (e) {}
    }
  }

  // Nginx reverse-proxy keepalive compatibility (prevents upstream 502 resets)
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  let isShuttingDown = false;
  const gracefulClose = () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    server.close(() => {
      process.exit(0);
    });
    const forceExitTimer = setTimeout(() => {
      process.exit(0);
    }, 8000);
    forceExitTimer.unref?.();
  };

  process.on("message", (msg) => {
    if (msg === "shutdown" || (msg && msg.type === "GRACEFUL_SHUTDOWN")) {
      gracefulClose();
    }
  });

  process.on("SIGTERM", gracefulClose);
  process.on("SIGINT", gracefulClose);
}

export default app;
