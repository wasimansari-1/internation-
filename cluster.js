/**
 * Sports & Casino Universal API Server — 8-Worker Node Cluster & Zero-Downtime Manager
 *
 * Features:
 * - Native Node cluster round-robin load balancing across CLUSTER_WORKERS (default: 8)
 * - Designated single Socket/DNS Leader worker + IPC cache replication (eliminates 8x duplicate upstream sockets)
 * - Zero-downtime rolling worker replacement on SIGUSR2 / SIGHUP (forks replacement -> waits ready -> drains old)
 * - Automatic crash recovery & graceful shutdown on SIGTERM / SIGINT
 */
import cluster from "node:cluster";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KNOWN_API_ENDPOINTS } from "./backend/config/endpointCatalog.js";
import { extractTrustedClientIp } from "./backend/services/ipExtractor.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PID_FILE = path.join(__dirname, ".cluster.pid");

const PUBLIC_PORT = parseInt(process.env.PORT || "5001", 10) || 5001;
const WORKER_COUNT = Math.max(1, parseInt(process.env.CLUSTER_WORKERS || "8", 10) || 8);
const READY_TIMEOUT_MS = parseInt(process.env.CLUSTER_READY_TIMEOUT_MS || "15000", 10);
const DRAIN_TIMEOUT_MS = parseInt(process.env.CLUSTER_DRAIN_TIMEOUT_MS || "8000", 10);
const INTERNAL_SECRET =
  process.env.CLUSTER_INTERNAL_SECRET || crypto.randomBytes(24).toString("hex");

if (cluster.isPrimary) {
  process.on("uncaughtException", (err) => {
    console.warn("[Cluster Primary Shield] uncaughtException:", err?.message || err);
  });
  process.on("unhandledRejection", (reason) => {
    console.warn("[Cluster Primary Shield] unhandledRejection:", reason);
  });

  cluster.schedulingPolicy = cluster.SCHED_RR;
  const USE_L7_BALANCER = process.env.CLUSTER_L4_MODE !== "1";

  console.log(
    `[Cluster Primary PID ${process.pid}] Starting ${WORKER_COUNT} workers (Host CPUs: ${os.cpus().length})`,
  );

  try {
    fs.writeFileSync(PID_FILE, String(process.pid), "utf-8");
  } catch (e) {}

  let shuttingDown = false;
  let isReloading = false;
  let pendingReload = false;
  let leaderWorkerId = null;
  let initialReadyEmitted = false;
  let nextSlotNumber = 1;
  const recentCrashTimestamps = [];
  const workerMeta = new Map(); // clusterWorker.id -> { slot, ready, retiring, port, agent }
  const workerSnapshots = new Map(); // clusterWorker.id -> snapshot
  const pendingLoadPolls = new Map(); // pollReqId -> { expectedCount, responded, finish }
  const pendingLeaderHandovers = new Map(); // worker.id -> resolveFn
  let activeBalancerPool = [];
  let apiRrCursor = 0;
  let infraRrCursor = 0;

  function rebuildBalancerPool() {
    activeBalancerPool = Array.from(workerMeta.entries())
      .filter(([, meta]) => meta.ready && !meta.retiring && meta.port)
      .sort((a, b) => a[1].slot - b[1].slot)
      .map(([workerId, meta]) => ({
        workerId,
        slot: meta.slot,
        port: meta.port,
        agent: meta.agent,
      }));
  }

  function isCountedApiRoute(rawUrl = "/") {
    const p = String(rawUrl || "/").split("?")[0] || "/";
    if (
      p.startsWith("/api/admin") ||
      p.startsWith("/api/master") ||
      p === "/api/health" ||
      p.startsWith("/assets") ||
      p.startsWith("/stream-assets") ||
      p.startsWith("/player") ||
      p === "/" ||
      p === "/master" ||
      p === "/sports" ||
      p === "/docs" ||
      p === "/wingo" ||
      /\.(js|css|ico|png|jpg|svg)$/i.test(p)
    ) {
      return false;
    }
    return true;
  }

  function pickNextWorkerBackend(rawUrl = "/") {
    if (activeBalancerPool.length === 0) return null;
    if (isCountedApiRoute(rawUrl)) {
      const idx = apiRrCursor % activeBalancerPool.length;
      apiRrCursor = (apiRrCursor + 1) % 1000000007;
      return activeBalancerPool[idx];
    }
    const idx = infraRrCursor % activeBalancerPool.length;
    infraRrCursor = (infraRrCursor + 1) % 1000000007;
    return activeBalancerPool[idx];
  }

  // Shared anti-spoofing client IP extraction (handles direct sockets, Nginx, and verified Cloudflare edges)
  const extractClientIpForProxy = extractTrustedClientIp;

  // Per-Request L7 Round-Robin Load Balancer on Public PORT
  // Guarantees strictly equal per-request distribution across all 8 workers even over HTTP/1.1 Keep-Alive
  const balancerServer = http.createServer((req, res) => {
    const target = pickNextWorkerBackend(req.url);
    if (!target) {
      res.writeHead(503, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ success: false, error: "Cluster workers starting up, retry briefly." }));
    }

    const fwdHeaders = { ...req.headers };
    delete fwdHeaders["connection"];
    delete fwdHeaders["keep-alive"];
    fwdHeaders["x-cluster-secret"] = INTERNAL_SECRET;
    fwdHeaders["x-cluster-client-ip"] = extractClientIpForProxy(req);

    const proxyReq = http.request(
      {
        hostname: "127.0.0.1",
        port: target.port,
        path: req.url,
        method: req.method,
        headers: fwdHeaders,
        agent: target.agent,
        timeout: 30000,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
        proxyRes.pipe(res);
      },
    );

    proxyReq.on("timeout", () => {
      proxyReq.destroy(new Error("Worker upstream timeout"));
    });

    proxyReq.on("error", (err) => {
      // One fast retry onto next healthy worker if target just exited (idempotent GET/HEAD only)
      const fallback = pickNextWorkerBackend(req.url);
      if (
        fallback &&
        fallback.workerId !== target.workerId &&
        !res.headersSent &&
        (req.method === "GET" || req.method === "HEAD")
      ) {
        const retryReq = http.request(
          {
            hostname: "127.0.0.1",
            port: fallback.port,
            path: req.url,
            method: req.method,
            headers: fwdHeaders,
            agent: fallback.agent,
            timeout: 30000,
          },
          (retryRes) => {
            res.writeHead(retryRes.statusCode || 200, retryRes.headers);
            retryRes.pipe(res);
          },
        );
        retryReq.on("timeout", () => retryReq.destroy(new Error("Worker retry timeout")));
        retryReq.on("error", () => {
          if (!res.headersSent) {
            res.writeHead(502, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ success: false, error: err.message }));
          }
        });
        retryReq.end();
        return;
      }
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });

    req.on("aborted", () => {
      try {
        proxyReq.destroy();
      } catch (e) {}
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        try {
          proxyReq.destroy();
        } catch (e) {}
      }
    });

    req.pipe(proxyReq);
  });

  balancerServer.keepAliveTimeout = 65000;
  balancerServer.headersTimeout = 66000;
  balancerServer.on("connection", (socket) => {
    try {
      socket.setNoDelay(true);
    } catch (e) {}
  });
  balancerServer.on("clientError", (err, socket) => {
    try {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    } catch (e) {}
  });

  balancerServer.on("upgrade", (req, clientSocket, head) => {
    const target = pickNextWorkerBackend(req.url);
    if (!target) {
      clientSocket.destroy();
      return;
    }
    const upstreamSocket = net.connect(target.port, "127.0.0.1", () => {
      const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) {
          for (const item of v) headerLines.push(`${k}: ${item}`);
        } else if (v !== undefined) {
          headerLines.push(`${k}: ${v}`);
        }
      }
      headerLines.push(`x-cluster-secret: ${INTERNAL_SECRET}`);
      headerLines.push(`x-cluster-client-ip: ${extractClientIpForProxy(req)}`);
      upstreamSocket.write(headerLines.join("\r\n") + "\r\n\r\n");
      if (head && head.length > 0) upstreamSocket.write(head);
      clientSocket.pipe(upstreamSocket);
      upstreamSocket.pipe(clientSocket);
    });
    upstreamSocket.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstreamSocket.destroy());
  });

  let balancerListening = !USE_L7_BALANCER;
  if (USE_L7_BALANCER) {
    balancerServer.listen(PUBLIC_PORT, "0.0.0.0", () => {
      balancerListening = true;
      console.log(`[Cluster Primary] L7 Round-Robin Load Balancer listening on http://0.0.0.0:${PUBLIC_PORT}`);
      checkInitialClusterReady();
    });
  } else {
    console.log(`[Cluster Primary] Kernel L4 Mode enabled on port ${PUBLIC_PORT}`);
  }

  function buildAggregatedLoadAnalytics() {
    const snapshots = Array.from(workerSnapshots.values());
    const ipMap = new Map();
    const domMap = new Map();
    const epMap = new Map();
    const catMap = new Map();

    let totalRequests = 0;
    let reqPerMinute = 0;
    let upstreamTotalHits = 0;
    let upstreamRpm = 0;
    let totalWorkerRssMb = 0;
    let cpuSum = 0;
    const byStatus = { "2xx": 0, "4xx": 0, "5xx": 0 };

    const workers = snapshots
      .map((s) => {
        totalRequests += s.totalRequests || 0;
        reqPerMinute += s.reqPerMinute || 0;
        upstreamTotalHits += s.upstreamTotalHits || 0;
        upstreamRpm += s.upstreamRpm || 0;
        totalWorkerRssMb += s.memoryRssMb || 0;
        cpuSum += s.cpuPercent || 0;
        if (s.byStatus) {
          byStatus["2xx"] += s.byStatus["2xx"] || 0;
          byStatus["4xx"] += s.byStatus["4xx"] || 0;
          byStatus["5xx"] += s.byStatus["5xx"] || 0;
        }

        for (const r of s.byIp || []) {
          const prev = ipMap.get(r.ip) || {
            ip: r.ip,
            partnerName: "",
            authMethod: "",
            totalHits: 0,
            rpm: 0,
            blockedHits: 0,
            errorHits: 0,
            totalLatencyMs: 0,
            lastEndpoint: r.lastEndpoint || "",
            lastDomain: r.lastDomain || "direct",
            lastSeen: 0,
          };
          prev.totalHits += r.totalHits || 0;
          prev.rpm += r.rpm || 0;
          prev.blockedHits += r.blockedHits || 0;
          prev.errorHits += r.errorHits || 0;
          prev.totalLatencyMs += r.totalLatencyMs || 0;
          if (r.partnerName) prev.partnerName = r.partnerName;
          if (r.authMethod) prev.authMethod = r.authMethod;
          if ((r.lastSeen || 0) >= prev.lastSeen) {
            prev.lastSeen = r.lastSeen || prev.lastSeen;
            if (r.lastEndpoint) prev.lastEndpoint = r.lastEndpoint;
            if (r.lastDomain && r.lastDomain !== "direct") prev.lastDomain = r.lastDomain;
          }
          ipMap.set(r.ip, prev);
        }

        for (const d of s.byDomain || []) {
          const prev = domMap.get(d.domain) || {
            domain: d.domain,
            totalHits: 0,
            rpm: 0,
            blockedHits: 0,
            errorHits: 0,
            totalLatencyMs: 0,
            uniqueIps: new Set(),
            lastSeen: 0,
          };
          prev.totalHits += d.totalHits || 0;
          prev.rpm += d.rpm || 0;
          prev.blockedHits += d.blockedHits || 0;
          prev.errorHits += d.errorHits || 0;
          prev.totalLatencyMs += d.totalLatencyMs || 0;
          for (const ip of d.uniqueIps || []) {
            if (prev.uniqueIps.size < 100) prev.uniqueIps.add(ip);
          }
          if ((d.lastSeen || 0) > prev.lastSeen) prev.lastSeen = d.lastSeen;
          domMap.set(d.domain, prev);
        }

        for (const e of s.byEndpoint || []) {
          const k = `${e.method} ${e.endpoint}`;
          const prev = epMap.get(k) || {
            method: e.method,
            endpoint: e.endpoint,
            category: e.category,
            totalHits: 0,
            rpm: 0,
            errorHits: 0,
            totalLatencyMs: 0,
            maxLatencyMs: 0,
            sourcesMap: new Map(),
            lastSeen: 0,
          };
          prev.totalHits += e.totalHits || 0;
          prev.rpm += e.rpm || 0;
          prev.errorHits += e.errorHits || 0;
          prev.totalLatencyMs += e.totalLatencyMs || 0;
          if ((e.maxLatencyMs || 0) > prev.maxLatencyMs) prev.maxLatencyMs = e.maxLatencyMs;
          if ((e.lastSeen || 0) > prev.lastSeen) prev.lastSeen = e.lastSeen;
          for (const src of e.sources || []) {
            const sk = `${src.ip}|${src.domain}`;
            const pSrc = prev.sourcesMap.get(sk) || {
              ip: src.ip,
              partnerName: src.partnerName || "",
              domain: src.domain || "direct",
              hits: 0,
            };
            pSrc.hits += src.hits || 0;
            if (src.partnerName) pSrc.partnerName = src.partnerName;
            prev.sourcesMap.set(sk, pSrc);
          }
          epMap.set(k, prev);
        }

        for (const c of s.byCategory || []) {
          const prev = catMap.get(c.category) || {
            category: c.category,
            totalHits: 0,
            rpm: 0,
            errorHits: 0,
            totalLatencyMs: 0,
          };
          prev.totalHits += c.totalHits || 0;
          prev.rpm += c.rpm || 0;
          prev.errorHits += c.errorHits || 0;
          prev.totalLatencyMs += c.totalLatencyMs || 0;
          catMap.set(c.category, prev);
        }

        return {
          workerId: s.workerId,
          pid: s.pid,
          isLeader: Boolean(s.isLeader),
          cpuPercent: s.cpuPercent || 0,
          memoryRssMb: s.memoryRssMb || 0,
          memoryHeapMb: s.memoryHeapMb || 0,
          uptimeSeconds: s.uptimeSeconds || 0,
          reqPerMinute: s.reqPerMinute || 0,
          totalRequests: s.totalRequests || 0,
        };
      })
      .sort((a, b) => Number(a.workerId) - Number(b.workerId));

    const denom = Math.max(1, totalRequests);
    const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
    const freeMemMb = Math.round(os.freemem() / (1024 * 1024));

    const distAgg = {
      redisConnected: false,
      pubSubReady: false,
      l1Hits: 0,
      redisHits: 0,
      coalescedHits: 0,
      upstreamFetches: 0,
      pubSubPublished: 0,
      pubSubReceived: 0,
      leaderRefreshes: 0,
      activeHotStreams: 0,
    };
    for (const s of snapshots) {
      const d = s.distributor;
      if (!d) continue;
      if (d.redisConnected) distAgg.redisConnected = true;
      if (d.pubSubReady) distAgg.pubSubReady = true;
      distAgg.l1Hits += d.l1Hits || 0;
      distAgg.redisHits += d.redisHits || 0;
      distAgg.coalescedHits += d.coalescedHits || 0;
      distAgg.upstreamFetches += d.upstreamFetches || 0;
      distAgg.pubSubPublished += d.pubSubPublished || 0;
      distAgg.pubSubReceived += d.pubSubReceived || 0;
      distAgg.leaderRefreshes += d.leaderRefreshes || 0;
      if (s.isLeader) distAgg.activeHotStreams = d.activeHotStreams || 0;
    }

    const fullEndpointMap = new Map();
    for (const def of KNOWN_API_ENDPOINTS) {
      const k = `${def.method} ${def.endpoint}`;
      fullEndpointMap.set(k, {
        method: def.method,
        endpoint: def.endpoint,
        category: def.category,
        totalHits: 0,
        rpm: 0,
        errorHits: 0,
        avgLatencyMs: 0,
        maxLatencyMs: 0,
        sharePercent: 0,
        sources: [],
        lastSeen: 0,
      });
    }
    for (const [k, e] of epMap.entries()) {
      fullEndpointMap.set(k, {
        method: e.method,
        endpoint: e.endpoint,
        category: e.category,
        totalHits: e.totalHits,
        rpm: e.rpm,
        errorHits: e.errorHits,
        avgLatencyMs: e.totalHits > 0 ? Math.round(e.totalLatencyMs / e.totalHits) : 0,
        maxLatencyMs: e.maxLatencyMs,
        sharePercent: totalRequests > 0 ? Math.round((e.totalHits / denom) * 1000) / 10 : 0,
        sources: e.sourcesMap
          ? Array.from(e.sourcesMap.values()).sort((a, b) => b.hits - a.hits)
          : [],
        lastSeen: e.lastSeen,
      });
    }

    return {
      success: true,
      clusterMode: true,
      workerCount: workers.length || WORKER_COUNT,
      distributor: distAgg,
      host: {
        cpuCount: os.cpus().length,
        loadAvg: os.loadavg().map((n) => Math.round(n * 100) / 100),
        totalMemMb,
        freeMemMb,
        usedMemPercent: Math.round(((totalMemMb - freeMemMb) / totalMemMb) * 100),
        platform: os.platform(),
        nodeVersion: process.version,
      },
      totals: {
        totalRequests,
        reqPerMinute,
        upstreamTotalHits,
        upstreamRpm,
        totalWorkerRssMb,
        avgWorkerCpuPercent: workers.length > 0 ? Math.round((cpuSum / workers.length) * 10) / 10 : 0,
        byStatus,
      },
      workers,
      byIp: Array.from(ipMap.values())
        .map((r) => ({
          ...r,
          avgLatencyMs: r.totalHits > 0 ? Math.round(r.totalLatencyMs / r.totalHits) : 0,
          sharePercent: totalRequests > 0 ? Math.round((r.totalHits / denom) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.rpm - a.rpm || b.totalHits - a.totalHits)
        .slice(0, 40),
      byDomain: Array.from(domMap.values())
        .map((d) => ({
          domain: d.domain,
          totalHits: d.totalHits,
          rpm: d.rpm,
          blockedHits: d.blockedHits,
          errorHits: d.errorHits,
          uniqueIpCount: d.uniqueIps.size,
          avgLatencyMs: d.totalHits > 0 ? Math.round(d.totalLatencyMs / d.totalHits) : 0,
          sharePercent: totalRequests > 0 ? Math.round((d.totalHits / denom) * 1000) / 10 : 0,
          lastSeen: d.lastSeen,
        }))
        .sort((a, b) => b.rpm - a.rpm || b.totalHits - a.totalHits)
        .slice(0, 30),
      byEndpoint: Array.from(fullEndpointMap.values())
        .sort((a, b) => b.rpm - a.rpm || b.totalHits - a.totalHits || a.endpoint.localeCompare(b.endpoint))
        .slice(0, 120),
      byCategory: Array.from(catMap.values())
        .map((c) => ({
          ...c,
          avgLatencyMs: c.totalHits > 0 ? Math.round(c.totalLatencyMs / c.totalHits) : 0,
          sharePercent: totalRequests > 0 ? Math.round((c.totalHits / denom) * 1000) / 10 : 0,
        }))
        .sort((a, b) => b.totalHits - a.totalHits),
      timestamp: Date.now(),
    };
  }

  function getAliveWorkerList() {
    return Object.values(cluster.workers || {}).filter((w) => w && !w.isDead());
  }

  function assignNewLeaderIfNeeded() {
    if (shuttingDown) return;
    if (leaderWorkerId && cluster.workers[leaderWorkerId] && !workerMeta.get(leaderWorkerId)?.retiring) {
      return;
    }
    const candidates = getAliveWorkerList().filter((w) => !workerMeta.get(w.id)?.retiring);
    if (candidates.length === 0) {
      leaderWorkerId = null;
      return;
    }
    const chosen = candidates[0];
    leaderWorkerId = chosen.id;
    try {
      chosen.send({ type: "CLUSTER_ROLE", leader: true });
    } catch (e) {}
    console.log(`[Cluster Primary] Promoted Worker #${chosen.id} (PID ${chosen.process?.pid}) as Socket/DNS Leader`);
  }

  function broadcastToWorkers(msg, excludeWorkerId = null, onlyLeader = false) {
    for (const w of getAliveWorkerList()) {
      if (excludeWorkerId && w.id === excludeWorkerId) continue;
      if (onlyLeader && w.id !== leaderWorkerId) continue;
      try {
        w.send(msg);
      } catch (e) {}
    }
  }

  function checkInitialClusterReady() {
    if (initialReadyEmitted || !balancerListening) return;
    const readyCount = Array.from(workerMeta.values()).filter((m) => m.ready).length;
    if (readyCount >= WORKER_COUNT || (readyCount >= 1 && getAliveWorkerList().length === readyCount)) {
      if (readyCount >= WORKER_COUNT) {
        initialReadyEmitted = true;
        console.log(`[Cluster Primary] All ${readyCount}/${WORKER_COUNT} workers online & L7 round-robin balanced.`);
        if (typeof process.send === "function") {
          try {
            process.send("ready");
          } catch (e) {}
        }
      }
    }
  }

  function spawnWorker({ slot, isLeader = false, onReady = null } = {}) {
    const assignedSlot = slot || nextSlotNumber++;
    const worker = cluster.fork({
      ...process.env,
      CLUSTER_MANAGED: "1",
      CLUSTER_L4_MODE: USE_L7_BALANCER ? "0" : "1",
      CLUSTER_WORKERS: String(WORKER_COUNT),
      CLUSTER_WORKER_ID: String(assignedSlot),
      CLUSTER_WORKER_PORT: USE_L7_BALANCER ? "0" : String(PUBLIC_PORT),
      CLUSTER_INTERNAL_SECRET: INTERNAL_SECRET,
      CLUSTER_SOCKET_LEADER: isLeader ? "1" : "0",
    });

    const agent = USE_L7_BALANCER
      ? new http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 64, keepAliveMsecs: 60000 })
      : null;
    workerMeta.set(worker.id, { slot: assignedSlot, ready: false, retiring: false, port: 0, agent });
    if (isLeader) {
      leaderWorkerId = worker.id;
    }

    let readyResolved = false;
    let readyTimer = null;
    if (onReady) {
      readyTimer = setTimeout(() => {
        if (!readyResolved) {
          readyResolved = true;
          onReady(false, worker);
        }
      }, READY_TIMEOUT_MS);
      readyTimer.unref?.();
    }

    worker.on("message", (msg) => {
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "WORKER_READY") {
        const meta = workerMeta.get(worker.id);
        if (meta) {
          meta.ready = true;
          if (msg.port) meta.port = msg.port;
        }
        rebuildBalancerPool();
        checkInitialClusterReady();
        if (onReady && !readyResolved) {
          readyResolved = true;
          if (readyTimer) clearTimeout(readyTimer);
          onReady(true, worker);
        }
      } else if (msg.type === "CASINO_STATE_SYNC" || msg.type === "DNS_POOL_SYNC") {
        broadcastToWorkers(msg, worker.id, false);
      } else if (msg.type === "CASINO_SUBSCRIBE") {
        broadcastToWorkers(msg, worker.id, true);
      } else if (
        msg.type === "WHITELIST_RELOAD" ||
        msg.type === "SECURITY_REVOKE_TOKEN" ||
        msg.type === "PERSONA_SYNC" ||
        msg.type === "AUTH_TOKEN_SYNC"
      ) {
        broadcastToWorkers(msg, worker.id, false);
      } else if (msg.type === "LEADER_SOCKETS_READY") {
        const waiter = pendingLeaderHandovers.get(worker.id);
        if (waiter) {
          pendingLeaderHandovers.delete(worker.id);
          waiter();
        }
      } else if (msg.type === "CLUSTER_LOAD_SNAPSHOT" && msg.snapshot) {
        workerSnapshots.set(worker.id, msg.snapshot);
        if (msg.pollReqId) {
          const waiter = pendingLoadPolls.get(msg.pollReqId);
          if (waiter) {
            waiter.responded.add(worker.id);
            if (waiter.responded.size >= waiter.expectedCount) {
              waiter.finish();
            }
          }
        }
      } else if (msg.type === "CLUSTER_LOAD_RESET") {
        workerSnapshots.clear();
        broadcastToWorkers({ type: "CLUSTER_LOAD_RESET_WORKER" }, worker.id, false);
      } else if (msg.type === "GET_CLUSTER_LOAD_ANALYTICS" && msg.reqId) {
        if (msg.localSnapshot) {
          workerSnapshots.set(worker.id, msg.localSnapshot);
        }
        const pollReqId = msg.reqId;
        const aliveOthers = getAliveWorkerList().filter((w) => w.id !== worker.id);
        if (aliveOthers.length === 0) {
          try {
            worker.send({
              type: "CLUSTER_LOAD_ANALYTICS_RES",
              reqId: msg.reqId,
              data: buildAggregatedLoadAnalytics(),
            });
          } catch (e) {}
        } else {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            clearTimeout(pollTimer);
            pendingLoadPolls.delete(pollReqId);
            try {
              worker.send({
                type: "CLUSTER_LOAD_ANALYTICS_RES",
                reqId: msg.reqId,
                data: buildAggregatedLoadAnalytics(),
              });
            } catch (e) {}
          };
          const pollTimer = setTimeout(finish, 150);
          pollTimer.unref?.();
          pendingLoadPolls.set(pollReqId, {
            expectedCount: aliveOthers.length,
            responded: new Set(),
            finish,
          });
          for (const w of aliveOthers) {
            try {
              w.send({ type: "CLUSTER_LOAD_POLL", pollReqId });
            } catch (e) {}
          }
        }
      }
    });

    return worker;
  }

  cluster.on("exit", (worker, code, signal) => {
    const meta = workerMeta.get(worker.id);
    if (meta?.agent) {
      try {
        meta.agent.destroy();
      } catch (e) {}
    }
    workerMeta.delete(worker.id);
    workerSnapshots.delete(worker.id);
    rebuildBalancerPool();

    const wasLeader = worker.id === leaderWorkerId;
    if (wasLeader) {
      leaderWorkerId = null;
      assignNewLeaderIfNeeded();
    }

    if (shuttingDown || meta?.retiring) {
      return;
    }

    console.warn(
      `[Cluster Primary] Worker #${worker.id} (slot ${meta?.slot || "?"}, PID ${worker.process?.pid}) exited (code=${code}, signal=${signal}). Respawning...`,
    );

    const now = Date.now();
    recentCrashTimestamps.push(now);
    while (recentCrashTimestamps.length > 0 && now - recentCrashTimestamps[0] > 10000) {
      recentCrashTimestamps.shift();
    }
    const delayMs = recentCrashTimestamps.length > 16 ? 2000 : 250;

    setTimeout(() => {
      if (shuttingDown) return;
      const needLeader = !leaderWorkerId;
      spawnWorker({ slot: meta?.slot, isLeader: needLeader });
    }, delayMs);
  });

  function waitForWorkerSpawnReady(slot, isLeader) {
    return new Promise((resolve) => {
      spawnWorker({
        slot,
        isLeader,
        onReady: (ok, worker) => resolve({ ok, worker }),
      });
    });
  }

  function retireWorkerGracefully(worker) {
    return new Promise((resolve) => {
      if (!worker || worker.isDead()) return resolve();
      const meta = workerMeta.get(worker.id);
      if (meta) {
        meta.retiring = true;
        rebuildBalancerPool();
      }

      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      worker.once("exit", done);

      try {
        worker.send({ type: "GRACEFUL_SHUTDOWN" });
      } catch (e) {}
      try {
        worker.disconnect();
      } catch (e) {}

      const killTimer = setTimeout(() => {
        if (!worker.isDead()) {
          try {
            worker.kill("SIGTERM");
          } catch (e) {}
          setTimeout(() => {
            if (!worker.isDead()) {
              try {
                worker.kill("SIGKILL");
              } catch (e) {}
            }
            done();
          }, 1500).unref?.();
        } else {
          done();
        }
      }, DRAIN_TIMEOUT_MS);
      killTimer.unref?.();
    });
  }

  async function rollingZeroDowntimeReload(signalName = "SIGUSR2") {
    if (shuttingDown) return;
    if (isReloading) {
      pendingReload = true;
      return;
    }
    isReloading = true;
    console.log(`[Cluster Primary] ${signalName} received -> starting zero-downtime rolling reload across workers...`);

    try {
      const snapshotWorkers = getAliveWorkerList();
      for (const oldWorker of snapshotWorkers) {
        if (shuttingDown) break;
        const oldMeta = workerMeta.get(oldWorker.id);
        const slot = oldMeta?.slot;
        const wasLeader = oldWorker.id === leaderWorkerId;

        // 1. Spawn replacement worker first while old worker keeps serving live traffic
        const { worker: newWorker } = await waitForWorkerSpawnReady(slot, false);

        // 2. If old worker was leader, hand over leadership & pre-warm upstream sockets BEFORE retiring old worker
        if (wasLeader && newWorker && !newWorker.isDead()) {
          leaderWorkerId = newWorker.id;
          await new Promise((resolve) => {
            let done = false;
            const finishHandover = () => {
              if (done) return;
              done = true;
              clearTimeout(handoverTimer);
              pendingLeaderHandovers.delete(newWorker.id);
              resolve();
            };
            const handoverTimer = setTimeout(finishHandover, 2200);
            handoverTimer.unref?.();
            pendingLeaderHandovers.set(newWorker.id, finishHandover);
            try {
              newWorker.send({ type: "CLUSTER_ROLE", leader: true });
            } catch (e) {
              finishHandover();
            }
          });
          if (oldMeta) oldMeta.retiring = true;
          try {
            oldWorker.send({ type: "CLUSTER_ROLE", leader: false });
          } catch (e) {}
        }

        // 3. Gracefully drain & retire old worker only after replacement is ready
        await retireWorkerGracefully(oldWorker);
      }

      // Ensure exact worker count
      const aliveCount = getAliveWorkerList().length;
      for (let i = aliveCount; i < WORKER_COUNT; i++) {
        await waitForWorkerSpawnReady(undefined, !leaderWorkerId);
      }
      assignNewLeaderIfNeeded();
      console.log(`[Cluster Primary] Zero-downtime rolling reload complete (${getAliveWorkerList().length} active workers).`);
    } finally {
      isReloading = false;
      if (pendingReload && !shuttingDown) {
        pendingReload = false;
        setImmediate(() => rollingZeroDowntimeReload("QUEUED_RELOAD"));
      }
    }
  }

  async function shutdownAll(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[Cluster Primary] Received ${signal}, draining balancer & all workers cleanly...`);
    try {
      balancerServer.close();
    } catch (e) {}
    const workers = getAliveWorkerList();
    await Promise.all(workers.map((w) => retireWorkerGracefully(w)));
    try {
      if (fs.existsSync(PID_FILE)) fs.unlinkSync(PID_FILE);
    } catch (e) {}
    process.exit(0);
  }

  process.on("SIGUSR2", () => rollingZeroDowntimeReload("SIGUSR2"));
  process.on("SIGHUP", () => rollingZeroDowntimeReload("SIGHUP"));
  process.on("SIGTERM", () => shutdownAll("SIGTERM"));
  process.on("SIGINT", () => shutdownAll("SIGINT"));

  // Boot initial worker pool (Worker slot 1 starts as Socket/DNS Leader)
  for (let i = 0; i < WORKER_COUNT; i++) {
    spawnWorker({ slot: i + 1, isLeader: i === 0 });
  }
} else {
  // Worker process executes the modular Express backend server
  await import("./backend/server.js");
}
