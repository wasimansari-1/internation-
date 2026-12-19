import axios from "axios";
import { httpsAgent, refreshHostIps } from "../config/hosts.js";
import {
  getDemoToken,
  getStartexchToken,
  getAsstarplayToken,
  getShan444Token,
  SHAN444_BASE,
  SHAN444_CASINO_BASE,
  SHAN444_ACCOUNTS,
  proxyRequest,
} from "./authService.js";
import { telemetry } from "./telemetryService.js";

let ioClient = null;
try {
  const socketIoModule = await import("socket.io-client");
  ioClient = socketIoModule.io || socketIoModule.default?.io || socketIoModule.default;
} catch (e) {
  console.warn("Notice: socket.io-client not installed yet in node_modules. Running in resilient fallback mode.");
}

export const activeCasinoSubscribers = new Set([
  "99.0010", // 20-20 TEEN PATTI
  "99.0030", // LUCKY 7 - A
  "99.0013", // 1DAY TEEN PATTI
  "99.0016", // JOKER TEEN PATTI
  "99.0018", // DRAGON TIGER
  "99.0019", // 20-20 DRAGON TIGER
  "99.0020", // FAST DRAGON TIGER
  "99.0021", // 1 DAY DRAGON TIGER
  "99.0001", // BACCARAT
  "99.0002", // BACCARAT - A
  "99.0025", // ANDAR BAHAR - A
  "99.0034", // ANDAR BAHAR - C
  "99.0022", // 32 CARDS - A
  "99.0023", // 32 CARDS - B
  "99.0007", // 20-20 POKER - A
  "99.0008", // 20-20 POKER - B
  "99.0041", // DTL - A
  "99.0004", // DTL TEENPATTI
  "99.0014", // MUFLIS TEEN PATTI
  "99.0015", // POINT TEEN PATTI
  "99.0046", // 20-20 CARD RACE
  "99.0005", // AMAR AKBAR ANTHONY
  "99.0031", // LUCKY 7 - B
  "99.0032", // FAST LUCKY - 7
  "99.0040", // 3 CARD JUDGEMENT - A
  "99.0027", // CASINO WAR
  "99.0009", // INSTANT WORLI
  "99.0050", // BOLLYWOOD CASINO
  "99.0006", // INA MINA DIKA
  "88.0021", // HEADS & TAILS
  "88.0019", // LUCKY 0 TO 9
]);
export const casinoOddsCache = new Map();
export const casinoLatestResultCache = new Map();
export const casinoResultsHistoryCache = new Map();
export const lastCelebratedWinnerCache = new Map();

/**
 * Extracts declared winner runner from Universe casino resultsArr
 * Works for Lucky 7, 32 Cards, Dragon Tiger, Baccarat, Amar Akbar Anthony, etc.
 */
export function extractWinnerFromResultsArr(resultsArr) {
  if (!Array.isArray(resultsArr) || resultsArr.length === 0) return null;
  const winnerMarket = resultsArr.find((m) => m.marketName === "WINNER" || m.index === 0) || resultsArr[0];
  if (!winnerMarket || !winnerMarket.runners) return null;

  if (Array.isArray(winnerMarket.runners)) {
    // 1. Check if TIE won on any table
    const tieWin = winnerMarket.runners.find(
      (r) =>
        (String(r.name || r.runnerName || "").toUpperCase().includes("TIE")) &&
        (r.result === "WINNER" || r.status === "WINNER" || r.result === "TIE" || r.status === "TIE")
    );
    if (tieWin) return "TIE";

    const allTie = winnerMarket.runners.every((r) => r.result === "TIE" || r.status === "TIE");
    if (winnerMarket.runners.length > 0 && allTie) return "TIE";

    const winRn = winnerMarket.runners.find((r) => r.result === "WINNER" || r.status === "WINNER");
    if (winRn) return winRn.name || winRn.runnerName || winRn.selectionId;
  } else if (typeof winnerMarket.runners === "object") {
    for (const [selectionId, status] of Object.entries(winnerMarket.runners)) {
      const runnerName = String(winnerMarket.runnersName?.[selectionId] || selectionId).toUpperCase();
      if ((status === "WINNER" || status === "TIE") && runnerName.includes("TIE")) {
        return "TIE";
      }
      if (status === "TIE") {
        return "TIE";
      }
      if (status === "WINNER") {
        return winnerMarket.runnersName?.[selectionId] || selectionId;
      }
    }
    const runnerStatuses = Object.values(winnerMarket.runners);
    if (runnerStatuses.length > 0 && runnerStatuses.every((s) => s === "TIE")) {
      return "TIE";
    }
  }
  return null;
}

export function resolveWinnerLabel(winner, runnerName, eventName = "", eventId = "") {
  const ev = (eventName || "").toUpperCase();
  const id = String(eventId || "");
  const w = String(winner || "").trim().toUpperCase();
  const rn = String(runnerName || "").trim().toUpperCase();

  // UNIVERSAL TIE: If any table has a Tie result, return "TIE" for badge display
  if (
    w === "TIE" ||
    w.includes("TIE") ||
    rn === "TIE" ||
    rn.includes("TIE") ||
    (w === "T" && (ev.includes("BACCARAT") || ev.includes("WAR") || ev.includes("TEEN")))
  ) {
    return "TIE";
  }

  // 1. Table specific overrides
  if (
    id === "88.0019" ||
    ev.includes("LUCKY 0 TO 9") ||
    ev.includes("LUCKY 0-9") ||
    ev.includes("LUCKY09")
  ) {
    const rawCandidate =
      winner === 0 || winner === "0"
        ? "0"
        : w !== ""
          ? w
          : runnerName === 0 || runnerName === "0"
            ? "0"
            : rn;
    const exactDigit = rawCandidate.match(/^[0-9]$/);
    if (exactDigit) return exactDigit[0];
    const wordMatch = rawCandidate.match(/(?:NUMBER|NO\.?|NUM)\s*([0-9])\b/);
    if (wordMatch) return wordMatch[1];
  }
  if (
    id === "88.0021" ||
    ev.includes("HEADS & TAILS") ||
    ev.includes("HEAD & TAIL") ||
    ev.includes("HEADTAILS")
  ) {
    if (
      w === "H" ||
      w === "1" ||
      w === "HEAD" ||
      w === "HEADS" ||
      w.startsWith("HEAD") ||
      rn.startsWith("HEAD")
    ) {
      return "HEAD";
    }
    if (
      w === "T" ||
      w === "2" ||
      w === "TAIL" ||
      w === "TAILS" ||
      w.startsWith("TAIL") ||
      rn.startsWith("TAIL")
    ) {
      return "TAIL";
    }
  }
  if (ev.includes("ANDAR") || id === "99.0025" || id === "99.0034") {
    if (w === "A" || w === "ANDAR") return "ANDAR";
    if (w === "B" || w === "BAHAR") return "BAHAR";
  }
  if (ev.includes("LUCKY") || id === "99.0030" || id === "99.0031" || id === "99.0032") {
    if (w === "L" || w === "LOW" || w === "LOW CARD") return "LOW CARD";
    if (w === "H" || w === "HIGH" || w === "HIGH CARD") return "HIGH CARD";
    if (w === "7" || w === "TIE" || w === "LUCKY 7") return "TIE";
  }
  if (ev.includes("BACCARAT") || id === "99.0001" || id === "99.0002") {
    if (w === "P" || w === "PLAYER") return "PLAYER";
    if (w === "B" || w === "BANKER") return "BANKER";
    if (w === "T" || w === "TIE") return "TIE";
  }
  if (ev.includes("AMAR") || id === "99.0005") {
    if (w === "A" || w === "AMAR") return "AMAR";
    if (w === "B" || w === "AKBAR") return "AKBAR";
    if (w === "C" || w === "ANTHONY") return "ANTHONY";
  }
  if (ev.includes("DRAGON") || id === "99.0018" || id === "99.0019" || id === "99.0020" || id === "99.0021") {
    if (w === "TIE") return "TIE";
    if (w === "D" || w === "DRAGON") return "DRAGON";
    if (w === "T" || w === "TIGER") return "TIGER";
  }
  if (ev.includes("DTL") || id === "99.0041" || id === "99.0004") {
    if (w === "TIE") return "TIE";
    if (w === "D" || w === "DRAGON") return "DRAGON";
    if (w === "T" || w === "TIGER") return "TIGER";
    if (w === "L" || w === "LION") return "LION";
  }
  if (ev.includes("32") || id === "99.0022" || id === "99.0023") {
    if (w.includes("TIE")) return "TIE";
    if (w.includes("8")) return "PLAYER 8";
    if (w.includes("9")) return "PLAYER 9";
    if (w.includes("10")) return "PLAYER 10";
    if (w.includes("11")) return "PLAYER 11";
  }
  if (ev.includes("WAR") || id === "99.0027") {
    if (w === "T" || w === "TIE") return "TIE";
    if (w === "R" || w.includes("RED")) return "RED";
    if (w === "B" || w.includes("BLACK")) return "BLACK";
  }

  // 2. Generic winner mappings
  if (w === "TIE" || w.includes("TIE")) return "TIE";
  if (w === "A" || w === "PLAYER_A" || w === "PLAYER A") return "PLAYER A";
  if (w === "B" || w === "PLAYER_B" || w === "PLAYER B") return "PLAYER B";
  if (w === "D" || w === "DRAGON") return "DRAGON";
  if (w === "T" || w === "TIGER") return "TIGER";
  if (w === "L" || w === "LOW" || w === "LOW CARD") return "LOW CARD";
  if (w === "H" || w === "HIGH" || w === "HIGH CARD") return "HIGH CARD";
  if (w === "7" || w === "LUCKY 7") return "LUCKY 7";

  if (runnerName) {
    const clean = runnerName.replace(/\(.*?\)/g, "").trim();
    if (clean.toUpperCase().includes("TIE")) return "TIE";
    if (clean) return clean;
  }

  if (w && w !== "WINNER" && w !== "DECLARED" && w !== "NULL" && w !== "UNDEFINED") {
    return String(winner).replace(/_/g, " ").trim();
  }
  return null;
}

const SHAN_ACCOUNT_COUNT = SHAN444_ACCOUNTS.length; // 18 dedicated Shan444 accounts

// First 18 primary tables get strict 1-to-1 account mapping; extra tables distribute evenly across 0..17
const PRIMARY_SHARD_TABLES = [
  "99.0010", // 0 -> akashi
  "99.0030", // 1 -> anshk
  "99.0013", // 2 -> kumark
  "99.0016", // 3 -> varsha
  "99.0018", // 4 -> sapank
  "99.0019", // 5 -> rajuk321
  "99.0020", // 6 -> kirti01
  "99.0021", // 7 -> umar07
  "99.0001", // 8 -> taniya07
  "99.0002", // 9 -> pujal
  "99.0025", // 10 -> tinakumari
  "99.0034", // 11 -> pritikumari
  "99.0022", // 12 -> soni07
  "99.0023", // 13 -> kumari123
  "99.0007", // 14 -> pankajk09
  "99.0008", // 15 -> prince897
  "99.0041", // 16 -> gedeg
  "99.0004", // 17 -> khushi077
];

const shardMapCache = new Map(PRIMARY_SHARD_TABLES.map((id, idx) => [id, idx]));

/**
 * Deterministic 1-to-1 shard resolver: ensures each table uses ONE dedicated Shan444 account
 * (never overloads a single ID and eliminates multi-socket state collisions).
 */
export function getShanShardForGame(gameId) {
  const gId = String(gameId || "").trim();
  if (!gId) return 0;
  if (shardMapCache.has(gId)) return shardMapCache.get(gId);

  let hash = 0;
  for (let i = 0; i < gId.length; i++) {
    hash = (hash * 31 + gId.charCodeAt(i)) >>> 0;
  }
  const shardIdx = hash % SHAN_ACCOUNT_COUNT;
  shardMapCache.set(gId, shardIdx);
  return shardIdx;
}

const shanSockets = new Array(SHAN_ACCOUNT_COUNT).fill(null);
const shanSocketPromises = new Array(SHAN_ACCOUNT_COUNT).fill(null);
const lastShardPacketAt = new Array(SHAN_ACCOUNT_COUNT).fill(0);
const lastShardForceReconnectAt = new Array(SHAN_ACCOUNT_COUNT).fill(0);
let casinoSocketConnecting = false;
let casinoHeartbeatInterval = null;
let casinoWatchdogInterval = null;

function getTablesForShard(shardIdx) {
  const list = [];
  for (const gId of activeCasinoSubscribers) {
    if (getShanShardForGame(gId) === shardIdx) {
      list.push(String(gId));
    }
  }
  return list;
}

function subscribeShardTables(shardIdx) {
  const sock = shanSockets[shardIdx];
  if (!sock || !sock.connected) return;
  for (const gId of getTablesForShard(shardIdx)) {
    sock.emit("SCSN", { eventId: gId });
  }
}

function getActiveCasinoSocket(targetGameId = null) {
  if (targetGameId) {
    const s = shanSockets[getShanShardForGame(targetGameId)];
    if (s && s.connected) return s;
  }
  return shanSockets.find((s) => s && s.connected) || null;
}

/**
 * Creates one dedicated Shan444 Socket.IO client bound to account shardIdx (0..17).
 * Auto-refreshes tokens on ping timeout/error/io server disconnect with 8s max backoff.
 */
function createShanShardSocket(shardIdx, token) {
  const accUser = SHAN444_ACCOUNTS[shardIdx]?.user || `shard_${shardIdx}`;
  const sock = ioClient(SHAN444_CASINO_BASE, {
    path: "/universecasino",
    transports: ["websocket", "polling"],
    transportOptions: {
      websocket: { agent: httpsAgent },
      polling: { agent: httpsAgent },
    },
    extraHeaders: {
      Origin: SHAN444_CASINO_BASE,
      Referer: `${SHAN444_CASINO_BASE}/`,
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    },
    reconnection: true,
    reconnectionDelay: 2000,
    reconnectionDelayMax: 8000,
    reconnectionAttempts: Infinity,
    timeout: 12000,
    auth: { token, uType: "usr" },
  });

  let lastConnectTime = 0;
  let shortDisconnectStreak = 0;
  let reconnectTimer = null;

  sock.on("connect", () => {
    lastConnectTime = Date.now();
    lastShardPacketAt[shardIdx] = Date.now();
    const tables = getTablesForShard(shardIdx);
    console.log(`Connected Shan444 Shard #${shardIdx + 1} (${accUser}) -> tables: [${tables.join(", ")}]`);
    subscribeShardTables(shardIdx);
  });

  sock.on("disconnect", async (reason) => {
    const aliveMs = lastConnectTime ? Date.now() - lastConnectTime : 0;
    if (aliveMs > 30000) {
      shortDisconnectStreak = 0;
    } else {
      shortDisconnectStreak = Math.min(shortDisconnectStreak + 1, 4);
    }
    console.warn(`[Shan444 #${shardIdx + 1} (${accUser})] Disconnected:`, reason);

    try {
      const forceFresh = shortDisconnectStreak >= 3;
      const freshToken = await getShan444Token(shardIdx, forceFresh);
      if (freshToken) {
        sock.auth = { token: freshToken, uType: "usr" };
      }
    } catch (e) {}

    if (!reconnectTimer) {
      const backoffMs =
        shortDisconnectStreak <= 1
          ? 2000
          : Math.min(2000 * Math.pow(2, shortDisconnectStreak - 1), 8000);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!sock.connected) {
          sock.connect();
        }
      }, backoffMs);
    }
  });

  sock.on("connect_error", async (err) => {
    console.warn(`[Shan444 #${shardIdx + 1} (${accUser})] Socket error:`, err.message);
    if (
      err.message &&
      (err.message.includes("TOKEN") ||
        err.message.includes("AUTH") ||
        err.message === "INVALID_TOKEN" ||
        err.message.includes("401") ||
        err.message.includes("403"))
    ) {
      try {
        const freshToken = await getShan444Token(shardIdx, true);
        if (freshToken) {
          sock.auth = { token: freshToken, uType: "usr" };
          setTimeout(() => {
            if (!sock.connected) sock.connect();
          }, 1000);
        }
      } catch (e) {}
    }
    refreshHostIps("casino.shan444.com").catch(() => {});
  });

  const onInbound = (pkt) => {
    lastShardPacketAt[shardIdx] = Date.now();
    handleCasinoPacket(pkt, shardIdx);
  };

  sock.on("casino_odds", onInbound);
  sock.on("message", onInbound);
  return sock;
}

/**
 * Fetches upstream casinoEventResults from Shan444 FIRST (using table's dedicated shard account),
 * with Nice444 / Startexch99 / Asstarplay as automatic failover backups.
 */
async function fetchCasinoEventResultsWithFailover(eventId) {
  const shardIdx = getShanShardForGame(eventId);
  const providers = [
    { name: "Shan444", origin: SHAN444_CASINO_BASE, getTokenFn: () => getShan444Token(shardIdx) },
    { name: "Nice444", origin: "https://casino.nice444.com", getTokenFn: getDemoToken },
    { name: "Startexch99", origin: "https://casino.startexch99.com", getTokenFn: getStartexchToken },
    { name: "Asstarplay", origin: "https://casino.asstarplay.com", getTokenFn: getAsstarplayToken },
  ];

  for (const p of providers) {
    try {
      const token = await p.getTokenFn();
      if (!token) continue;
      const upstreamRes = await axios.post(
        `${p.origin}/casinoapp/users/casino/casinoEventResults`,
        { eventId: String(eventId) },
        {
          httpsAgent,
          headers: {
            Origin: p.origin,
            Referer: `${p.origin}/`,
            Authorization: `Bearer ${token}`,
            "User-Agent":
              "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
          },
          timeout: 4000,
        },
      );
      const data = upstreamRes.data?.data;
      if (Array.isArray(data) && data.length > 0) {
        return { data, provider: p.name };
      }
    } catch (e) {}
  }
  return { data: [], provider: null };
}

// Fallback table cache to guarantee 200 OK even if network/upstream is momentarily unreachable
let cachedTableList = null;

// Template layout generator so every game always has cards face-down ('0') even before socket packets arrive
export function getDefaultCardsForTable(eventId = "", eventName = "") {
  const name = String(eventName || "").toUpperCase();
  const id = String(eventId || "");

  if (
    name.includes("DTL") ||
    id === "99.0041" ||
    id === "99.0004"
  ) {
    return {
      DRAGON: { card_1: "0" },
      TIGER: { card_1: "0" },
      LION: { card_1: "0" },
    };
  }
  if (
    name.includes("TEEN PATTI") ||
    id === "99.0010" ||
    id === "99.0013" ||
    id === "99.0014" ||
    id === "99.0015" ||
    id === "99.0016"
  ) {
    return {
      PLAYER_A: { card_1: "0", card_2: "0", card_3: "0" },
      PLAYER_B: { card_1: "0", card_2: "0", card_3: "0" },
    };
  }
  if (
    name.includes("DRAGON") ||
    id === "99.0018" ||
    id === "99.0019" ||
    id === "99.0020" ||
    id === "99.0021"
  ) {
    return {
      DRAGON: { card_1: "0" },
      TIGER: { card_1: "0" },
    };
  }
  if (
    name.includes("LUCKY") ||
    id === "99.0030" ||
    id === "99.0031" ||
    id === "99.0032"
  ) {
    return {
      CARD: { card_1: "0" },
    };
  }
  if (
    name.includes("32 CARDS") ||
    id === "99.0022" ||
    id === "99.0023"
  ) {
    return {
      PLAYER_8: { card_1: "0" },
      PLAYER_9: { card_1: "0" },
      PLAYER_10: { card_1: "0" },
      PLAYER_11: { card_1: "0" },
    };
  }
  if (
    name.includes("ANDAR") ||
    id === "99.0025" ||
    id === "99.0034"
  ) {
    return {
      ANDAR: { card_1: "0" },
      BAHAR: { card_1: "0" },
    };
  }
  if (
    name.includes("BACCARAT") ||
    id === "99.0001" ||
    id === "99.0002"
  ) {
    return {
      PLAYER: { card_1: "0", card_2: "0" },
      BANKER: { card_1: "0", card_2: "0" },
    };
  }
  return {
    PLAYER_A: { card_1: "0" },
    PLAYER_B: { card_1: "0" },
  };
}

/**
 * Checks whether all cards on the table are closed ('0' / face-down)
 * Returns true if all cards are closed or uninitialized.
 */
export function areCardsClosed(cardsArr) {
  if (!cardsArr || typeof cardsArr !== "object") return true;
  for (const group of Object.values(cardsArr)) {
    if (typeof group === "object" && group !== null) {
      for (const cardVal of Object.values(group)) {
        if (
          cardVal &&
          cardVal !== "0" &&
          cardVal !== "null" &&
          cardVal !== "-" &&
          cardVal !== "undefined"
        ) {
          return false; // Found an open dealt card
        }
      }
    } else if (typeof group === "string") {
      if (
        group &&
        group !== "0" &&
        group !== "null" &&
        group !== "-" &&
        group !== "undefined"
      ) {
        return false;
      }
    }
  }
  return true; // All cards are face down ('0') / closed
}

let lastSocketConnectAttempt = 0;

async function ensureShanShardSocket(shardIdx, forceReconnect = false) {
  if (process.env.DISABLE_CASINO_SOCKETS === "true") return null;
  const idx = ((shardIdx % SHAN_ACCOUNT_COUNT) + SHAN_ACCOUNT_COUNT) % SHAN_ACCOUNT_COUNT;
  const existing = shanSockets[idx];
  if (!forceReconnect && existing && existing.connected) {
    return existing;
  }
  if (shanSocketPromises[idx]) {
    return shanSocketPromises[idx];
  }

  shanSocketPromises[idx] = (async () => {
    try {
      if (!ioClient) {
        const socketIoModule = await import("socket.io-client");
        ioClient = socketIoModule.io || socketIoModule.default?.io || socketIoModule.default;
      }

      if (forceReconnect && shanSockets[idx] && !shanSockets[idx].connected) {
        try {
          shanSockets[idx].removeAllListeners();
          shanSockets[idx].disconnect();
        } catch (e) {}
        shanSockets[idx] = null;
      }

      const token = await getShan444Token(idx, forceReconnect);
      if (!token) return null;

      if (!shanSockets[idx]) {
        shanSockets[idx] = createShanShardSocket(idx, token);
      } else {
        shanSockets[idx].auth = { token, uType: "usr" };
        if (!shanSockets[idx].connected) {
          shanSockets[idx].connect();
        }
      }

      for (let i = 0; i < 20; i++) {
        if (shanSockets[idx]?.connected) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      return shanSockets[idx];
    } catch (e) {
      return null;
    } finally {
      shanSocketPromises[idx] = null;
    }
  })();

  return shanSocketPromises[idx];
}

function startCasinoTimers() {
  if (!casinoHeartbeatInterval) {
    casinoHeartbeatInterval = setInterval(() => {
      for (let i = 0; i < SHAN_ACCOUNT_COUNT; i++) {
        subscribeShardTables(i);
      }
    }, 8000);
  }

  if (!casinoWatchdogInterval) {
    casinoWatchdogInterval = setInterval(async () => {
      const nowTs = Date.now();
      for (let i = 0; i < SHAN_ACCOUNT_COUNT; i++) {
        const tables = getTablesForShard(i);
        if (tables.length === 0) continue;

        const sock = shanSockets[i];
        if (!sock) {
          ensureShanShardSocket(i, false).catch(() => {});
          continue;
        }
        const silentMs = nowTs - (lastShardPacketAt[i] || 0);
        if (!sock.connected) {
          try {
            const tok = await getShan444Token(i, false);
            if (tok) sock.auth = { token: tok, uType: "usr" };
            sock.connect();
          } catch (e) {}
        } else if (silentMs > 45000) {
          lastShardPacketAt[i] = nowTs;
          try {
            const tok = await getShan444Token(i, true);
            if (tok) sock.auth = { token: tok, uType: "usr" };
            sock.disconnect();
            setTimeout(() => sock.connect(), 400);
          } catch (e) {}
        }
      }
    }, 6000);
  }
}

export async function ensureNiceCasinoSocket(forceReconnect = false, targetGameId = null) {
  if (process.env.DISABLE_CASINO_SOCKETS === "true") return null;
  startCasinoTimers();

  if (targetGameId) {
    return ensureShanShardSocket(getShanShardForGame(targetGameId), forceReconnect);
  }

  const existingActive = getActiveCasinoSocket();
  if (!forceReconnect && existingActive) {
    return existingActive;
  }

  const now = Date.now();
  if (casinoSocketConnecting || (!forceReconnect && now - lastSocketConnectAttempt < 5000)) {
    for (let i = 0; i < 20; i++) {
      const ready = getActiveCasinoSocket();
      if (ready) return ready;
      await new Promise((r) => setTimeout(r, 100));
    }
    return getActiveCasinoSocket();
  }

  casinoSocketConnecting = true;
  lastSocketConnectAttempt = now;

  try {
    if (forceReconnect) {
      await refreshHostIps("casino.shan444.com").catch(() => {});
      await refreshHostIps("shan444.com").catch(() => {});
    }

    // Stagger all 18 dedicated Shan444 shards smoothly (100ms apart = ~1.8s total, zero burst)
    const tasks = [];
    for (let i = 0; i < SHAN_ACCOUNT_COUNT; i++) {
      tasks.push(
        new Promise((resolve) => {
          setTimeout(() => {
            ensureShanShardSocket(i, forceReconnect).then(resolve).catch(() => resolve(null));
          }, i * 100);
        }),
      );
    }
    await Promise.all(tasks);
  } finally {
    casinoSocketConnecting = false;
  }

  return getActiveCasinoSocket();
}

function handleCasinoPacket(raw, shardIdx = 0) {
  try {
    let packet = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!packet) return;

    if (Array.isArray(packet)) {
      packet = packet[0] || {};
    }

    let payload = packet.data;
    if (Array.isArray(payload)) {
      payload = payload[0] || {};
    }

    const eventId = String(
      packet.eventId || payload?.eventId || payload?._id || packet._id || "",
    );

    if (!eventId) return;

    // Strict shard ownership: only this table's assigned Shan444 shard writes its cache
    if (getShanShardForGame(eventId) !== shardIdx) {
      return;
    }

    const existing = casinoOddsCache.get(eventId) || {
      eventId,
      marketArr: [],
      cardsArr: getDefaultCardsForTable(eventId),
      leftSec: 45,
      initialLeftSec: 45,
      leftSecReceivedAt: Date.now(),
      roundId: "",
      status: "ONLINE",
      roundStatus: "PLACE_THE_BET",
    };

    const incomingRoundId = payload?.roundId || packet.roundId;
    if (
      incomingRoundId &&
      existing.roundId &&
      /^\d+$/.test(String(incomingRoundId)) &&
      /^\d+$/.test(String(existing.roundId)) &&
      BigInt(String(incomingRoundId)) < BigInt(String(existing.roundId))
    ) {
      return;
    }

    const isNewRound = Boolean(
      incomingRoundId &&
        existing.roundId &&
        String(incomingRoundId) !== String(existing.roundId),
    );

    const roundId = incomingRoundId || existing.roundId;
    const eventName =
      payload?.eventName || packet.eventName || existing.eventName;

    // Status & RoundStatus management
    let status = existing.status || "ONLINE";
    let roundStatus = existing.roundStatus || "PLACE_THE_BET";
    let gameResult = existing.gameResult || null;

    if (isNewRound) {
      status = payload?.status || "ONLINE";
      roundStatus = payload?.roundStatus || "PLACE_THE_BET";
      gameResult = null;
      existing.winner = null;
      existing.gameResult = null;
      existing.badgeresult = null;
      existing.badgeResult = null;
      lastCelebratedWinnerCache.delete(eventId);
    } else {
      if (payload?.status !== undefined && payload?.status !== null) status = payload.status;
      if (packet?.status !== undefined && packet?.status !== null) status = packet.status;
      if (payload?.roundStatus !== undefined && payload?.roundStatus !== null) roundStatus = payload.roundStatus;
      if (packet?.roundStatus !== undefined && packet?.roundStatus !== null) roundStatus = packet.roundStatus;
      if (payload?.gameResult !== undefined) gameResult = payload.gameResult;
      if (packet?.gameResult !== undefined) gameResult = packet.gameResult;
    }

    // Timer management (strictly monotonic on same round so repeated ticks never freeze countdown)
    let initialLeftSec = existing.initialLeftSec ?? 45;
    let leftSecReceivedAt = existing.leftSecReceivedAt || Date.now();

    const incomingLeftSec =
      payload?.leftSec !== undefined ? payload.leftSec : packet?.leftSec;

    if (isNewRound) {
      initialLeftSec = Number(payload?.leftSec ?? payload?.seconds ?? 45);
      leftSecReceivedAt = Date.now();
    } else if (incomingLeftSec !== undefined && incomingLeftSec !== null) {
      const nextSec = Number(incomingLeftSec);
      const curRem = Math.max(
        0,
        (existing.initialLeftSec ?? 45) -
          Math.floor((Date.now() - (existing.leftSecReceivedAt || Date.now())) / 1000),
      );
      if (!existing.roundId || nextSec < curRem) {
        initialLeftSec = nextSec;
        leftSecReceivedAt = Date.now();
      }
    }

    const isSuspended =
      status === "SUSPEND" ||
      status === "SUSPENDED" ||
      roundStatus === "SUSPEND" ||
      roundStatus === "SUSPENDED" ||
      roundStatus === "CARD_SCAN" ||
      roundStatus === "RESULT_DECLARED";

    const elapsedSec = Math.floor((Date.now() - leftSecReceivedAt) / 1000);
    const computedLeftSec = isSuspended
      ? 0
      : Math.max(0, initialLeftSec - elapsedSec);

          // Cards management (Case-insensitive merge for all table layouts)
          let currentCards;
          if (isNewRound || !existing.cardsArr || Object.keys(existing.cardsArr).length === 0) {
            currentCards = getDefaultCardsForTable(eventId, eventName);
          } else {
            currentCards = JSON.parse(JSON.stringify(existing.cardsArr));
          }

          const incomingCards =
            payload?.cardsArr || payload?.cards || packet.cardsArr || packet.cards;
          if (incomingCards && typeof incomingCards === "object") {
            for (const [rawK, v] of Object.entries(incomingCards)) {
              const k = rawK.toUpperCase();
              if (typeof v === "object" && v !== null && !Array.isArray(v)) {
                if (!currentCards[k] || typeof currentCards[k] !== "object") {
                  currentCards[k] = {};
                }
                Object.assign(currentCards[k], v);
              } else if (typeof v === "string") {
                if (!currentCards[k] || typeof currentCards[k] !== "object") {
                  currentCards[k] = { card_1: v };
                } else {
                  currentCards[k].card_1 = v;
                }
              } else if (Array.isArray(v)) {
                if (!currentCards[k] || typeof currentCards[k] !== "object") {
                  currentCards[k] = {};
                }
                v.forEach((val, idx) => {
                  currentCards[k][`card_${idx + 1}`] = val || "0";
                });
              }
            }
          }

          // Markets & Live Odds Updates
          let currentMarketArr = existing.marketArr
            ? JSON.parse(JSON.stringify(existing.marketArr))
            : [];

          if (Array.isArray(payload?.marketArr) && payload.marketArr.length > 0) {
            currentMarketArr = payload.marketArr;
          } else if (Array.isArray(packet?.marketArr) && packet.marketArr.length > 0) {
            currentMarketArr = packet.marketArr;
          }

          // Apply dotted live odds & status updates (e.g. marketArr.0.runners.1.price.back.0.size)
          const targetObj = payload && typeof payload === "object" ? payload : packet;
          if (targetObj && typeof targetObj === "object" && !Array.isArray(targetObj)) {
            for (const [key, val] of Object.entries(targetObj)) {
              if (key === "status" && val !== undefined && val !== null) {
                status = val;
              } else if (key === "roundStatus" && val !== undefined && val !== null) {
                roundStatus = val;
              } else if (key === "gameResult" && val !== undefined) {
                gameResult = val;
              } else if (key.startsWith("cardsArr.") || key.startsWith("cards.")) {
                const parts = key.split(".");
                if (parts.length === 3) {
                  const k = parts[1].toUpperCase();
                  if (!currentCards[k] || typeof currentCards[k] !== "object") {
                    currentCards[k] = {};
                  }
                  currentCards[k][parts[2]] = val;
                } else if (parts.length === 2) {
                  const k = parts[1].toUpperCase();
                  if (!currentCards[k] || typeof currentCards[k] !== "object") {
                    currentCards[k] = { card_1: val };
                  } else {
                    currentCards[k].card_1 = val;
                  }
                }
              } else if (key.startsWith("marketArr.")) {
                const parts = key.split(".");
                const mIdx = parseInt(parts[1], 10);
                if (currentMarketArr[mIdx]) {
                  if (parts.length === 3 && parts[2] === "status") {
                    currentMarketArr[mIdx].status = val;
                  } else if (parts[2] === "runners") {
                    const rIdx = parseInt(parts[3], 10);
                    if (
                      currentMarketArr[mIdx].runners &&
                      currentMarketArr[mIdx].runners[rIdx]
                    ) {
                      const runner = currentMarketArr[mIdx].runners[rIdx];
                      if (parts.length === 5 && parts[4] === "status") {
                        runner.status = val;
                      } else if (parts[4] === "price") {
                        const backIdx = parseInt(parts[6] || 0, 10);
                        const prop = parts[parts.length - 1];
                        if (!runner.price)
                          runner.price = { back: [{ price: 0, size: 0 }] };
                        if (!runner.price.back)
                          runner.price.back = [{ price: 0, size: 0 }];
                        if (!runner.price.back[backIdx])
                          runner.price.back[backIdx] = { price: 0, size: 0 };
                        runner.price.back[backIdx][prop] = Number(val);
                      }
                    }
                  }
                }
              }
            }
          }

          // 88.0021 (Heads & Tails) & 88.0019 (Lucky 0 to 9) have no playing cards — never treat missing cards as round reset
          const isCardlessTable = eventId === "88.0021" || eventId === "88.0019";
          const cardsClosed = isCardlessTable ? false : areCardsClosed(currentCards);
          const isRoundReset = isNewRound || cardsClosed || roundStatus === "PLACE_THE_BET";

          const merged = {
            eventId,
            eventName,
            roundId,
            leftSec: computedLeftSec,
            initialLeftSec,
            leftSecReceivedAt,
            roundStatus,
            status: isSuspended ? "SUSPEND" : status,
            cardsArr: currentCards,
            marketArr: currentMarketArr,
            declaredAt: isRoundReset ? null : (existing.declaredAt || null),
            gameResult: isRoundReset ? null : gameResult,
            badgeresult: isRoundReset ? null : (existing.badgeresult || null),
            badgeResult: isRoundReset ? null : (existing.badgeResult || null),
            winner: isRoundReset ? null : (existing.winner || null),
            lastUpdated: Date.now(),
          };

          if (isRoundReset) {
            lastCelebratedWinnerCache.delete(eventId);
          }

          casinoOddsCache.set(eventId, merged);

          // Instant Result Recording for the Dedicated Results API (<1ms latency)
          const incomingResultsArr = payload?.resultsArr || packet?.resultsArr;
          let resultsArrWinner = null;
          if (incomingResultsArr && !isRoundReset) {
            resultsArrWinner = extractWinnerFromResultsArr(incomingResultsArr);
          }

          let declaredWinner = isRoundReset
            ? null
            : (resultsArrWinner !== null && resultsArrWinner !== undefined && resultsArrWinner !== ""
                ? resultsArrWinner
                : gameResult !== null && gameResult !== undefined && gameResult !== ""
                  ? gameResult
                  : payload?.gameResult !== null && payload?.gameResult !== undefined && payload?.gameResult !== ""
                    ? payload.gameResult
                    : packet?.gameResult !== null && packet?.gameResult !== undefined && packet?.gameResult !== ""
                      ? packet.gameResult
                      : payload?.winner !== null && payload?.winner !== undefined && payload?.winner !== ""
                        ? payload.winner
                        : packet?.winner);

          if (
            !isRoundReset &&
            ((declaredWinner !== null && declaredWinner !== undefined && declaredWinner !== "") ||
              roundStatus === "RESULT_DECLARED" ||
              payload?.roundStatus === "RESULT_DECLARED")
          ) {
            if (!merged.declaredAt) {
              merged.declaredAt = Date.now();
            }
            if (declaredWinner !== null && declaredWinner !== undefined && declaredWinner !== "") {
              const resolved = resolveWinnerLabel(declaredWinner, null, merged.eventName, eventId);
              if (resolved && resolved !== "WINNER" && resolved !== "DECLARED") {
                merged.winner = resolved;
                merged.gameResult = resolved;
                merged.badgeresult = resolved;
                merged.badgeResult = resolved;
                merged.roundStatus = "RESULT_DECLARED";
                merged.status = "SUSPEND";

                const resultPayload = {
                  eventId,
                  eventName: merged.eventName,
                  roundId,
                  winner: resolved,
                  gameResult: resolved,
                  badgeresult: resolved,
                  badgeResult: resolved,
                  status: "RESULT_DECLARED",
                  roundStatus: "RESULT_DECLARED",
                  cardsArr: JSON.parse(JSON.stringify(currentCards)),
                  timestamp: Date.now(),
                  declaredAt: new Date().toISOString(),
                };
                casinoLatestResultCache.set(eventId, resultPayload);
                lastCelebratedWinnerCache.set(eventId, {
                  label: resolved,
                  roundId,
                  declaredAt: Date.now(),
                });

                const history = casinoResultsHistoryCache.get(eventId) || [];
                if (!history.find((h) => h.roundId === roundId)) {
                  history.unshift(resultPayload);
                  if (history.length > 50) history.pop();
                  casinoResultsHistoryCache.set(eventId, history);
                }
              }
            } else {
              // Asynchronously query actual winner if socket payload omitted it
              getDedicatedCasinoResult(eventId)
                .then((resObj) => {
                  if (resObj?.data?.winner) {
                    const resolved = resolveWinnerLabel(resObj.data.winner, null, merged.eventName, eventId);
                    if (resolved && resolved !== "WINNER" && resolved !== "DECLARED") {
                      const live = casinoOddsCache.get(eventId);
                      if (live && String(live.roundId) === String(roundId)) {
                        live.winner = resolved;
                        live.gameResult = resolved;
                        live.badgeresult = resolved;
                        live.badgeResult = resolved;
                        lastCelebratedWinnerCache.set(eventId, {
                          label: resolved,
                          roundId,
                          declaredAt: Date.now(),
                        });
                      }
                    }
                  }
                })
                .catch(() => {});
            }
          }
        } catch (err) {
          console.warn("Casino packet parse error:", err.message);
        }
      }

// Pre-connect all 18 dedicated Shan444 shards smoothly (skipped on Sports-only nodes)
if (process.env.DISABLE_CASINO_SOCKETS !== "true") {
  setTimeout(() => {
    ensureNiceCasinoSocket().catch(() => {});
  }, 1000);
}

export async function getScrapedCasinoLiveOdds(gameId) {
  const gId = String(gameId);
  activeCasinoSubscribers.add(gId);
  const shardIdx = getShanShardForGame(gId);
  const shardSock = shanSockets[shardIdx];
  if (shardSock && shardSock.connected) {
    shardSock.emit("SCSN", { eventId: gId });
  } else {
    ensureShanShardSocket(shardIdx, false).catch(() => {});
  }

  // If cache is empty, wait up to 500ms for incoming socket packet
  let cached = casinoOddsCache.get(gId);
  if (!cached || !cached.roundId) {
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 50));
      cached = casinoOddsCache.get(gId);
      if (cached && cached.roundId) break;
    }
  }

  const now = Date.now();
  const timeSinceLastUpdate = now - (cached?.lastUpdated || 0);

  if (cached && timeSinceLastUpdate > 15000) {
    if (shardSock && shardSock.connected && timeSinceLastUpdate < 45000) {
      // Gently re-subscribe without disconnecting live socket during slow card scan / dealer break
      shardSock.emit("SCSN", { eventId: gId });
    } else if (now - (lastShardForceReconnectAt[shardIdx] || 0) > 30000) {
      lastShardForceReconnectAt[shardIdx] = now;
      ensureShanShardSocket(shardIdx, true).catch(() => {});
    }
  }

  // Use live socket cache while fresh (< 45s if socket connected, < 20s otherwise)
  const freshWindowMs = shardSock && shardSock.connected ? 45000 : 20000;
  if (cached && cached.roundId && timeSinceLastUpdate < freshWindowMs) {
    const elapsed = Math.floor(
      (now - (cached.leftSecReceivedAt || cached.lastUpdated || now)) / 1000,
    );
    const isSuspended =
      cached.roundStatus === "RESULT_DECLARED" ||
      cached.roundStatus === "CARD_SCAN" ||
      cached.roundStatus === "SUSPEND" ||
      cached.status === "SUSPEND";

    const isDeclared =
      cached.roundStatus === "RESULT_DECLARED" || Boolean(cached.gameResult);

    // Measure 7s hold STRICTLY from declaredAt (not leftSecReceivedAt!) so last card + result remain visible
    const declaredElapsed = cached.declaredAt
      ? Math.floor((now - cached.declaredAt) / 1000)
      : 0;

    if (isDeclared && declaredElapsed > 7) {
      return {
        ...cached,
        roundStatus: "PLACE_THE_BET",
        status: "ONLINE",
        winner: null,
        gameResult: null,
        badgeresult: null,
        badgeResult: null,
        cardsArr: getDefaultCardsForTable(gId, cached.eventName),
        leftSec: Math.max(0, 45 - (declaredElapsed - 7)),
      };
    }

    const liveLeftSec = isSuspended
      ? 0
      : Math.max(0, (cached.initialLeftSec ?? cached.leftSec ?? 0) - elapsed);

    // CRITICAL: When cards are closed ('0') or new active round has started,
    // NEVER return badgeresult/winner! Badge MUST immediately close!
    const isCardlessTable = gId === "88.0021" || gId === "88.0019";
    const cardsClosed = isCardlessTable ? false : areCardsClosed(cached.cardsArr);
    const isActiveRound = cached.roundStatus === "PLACE_THE_BET" || (liveLeftSec > 0 && !isSuspended);

    if (cardsClosed || isActiveRound) {
      return {
        ...cached,
        status: isSuspended && !cardsClosed ? "SUSPEND" : cached.status,
        leftSec: liveLeftSec,
        winner: null,
        gameResult: null,
        badgeresult: null,
        badgeResult: null,
      };
    }

    return {
      ...cached,
      status: isSuspended ? "SUSPEND" : cached.status,
      leftSec: liveLeftSec,
    };
  }

  try {
    const { data: resultsData } = await fetchCasinoEventResultsWithFailover(gId);
    const latest = resultsData[0] || {};

    const rawResults = latest.results || [];
    const scrapedMarkets = rawResults.map((m, mIdx) => {
      const mName = m.marketName || `MARKET ${mIdx + 1}`;
      let rate = 1.98;
      const ratioMatch = mName.match(/1\s*:\s*([0-9.]+)/);
      if (ratioMatch) {
        rate = parseFloat(ratioMatch[1]);
      } else if (mName.includes("COLOR") && mName.includes("SUIT")) {
        rate = 3.8;
      } else if (mName.includes("LUCKY CARD") && !mName.includes("SUIT")) {
        rate = 12.0;
      }

      const runners = (m.runners || []).map((r, rIdx) => {
        const sId = String(r.selectionId || rIdx);
        const runnerName = m.runnersName?.[sId] || r.name || `RUNNER ${rIdx + 1}`;
        let runnerPrice = rate;
        if (mName === "WINNER") {
          if (runnerName.toUpperCase().includes("TIE")) runnerPrice = 10.0;
          else runnerPrice = 1.98;
        }

        return {
          selectionId: sId,
          runnerName,
          status: "OPEN",
          price: {
            back: [
              {
                price: runnerPrice,
                size: 250000,
              },
            ],
          },
        };
      });

      return {
        marketId: m.marketId || `${latest.roundId || Date.now()}_${mIdx}`,
        marketName: mName,
        min: m.min ?? m.minBet ?? m.minStake ?? null,
        max: m.max ?? m.maxBet ?? m.maxStake ?? null,
        runners,
        runnersName: m.runnersName || {},
      };
    });

    const rawLatestWinner =
      latest.winner !== null && latest.winner !== undefined && latest.winner !== ""
        ? latest.winner
        : latest.gameResult;
    const resolvedWinner = resolveWinnerLabel(rawLatestWinner, null, latest.eventName, gId);
    const seededRoundId = latest.roundId || String(Date.now());
    // Never overwrite a newer active round in RAM with an older REST round
    if (
      cached?.roundId &&
      /^\d+$/.test(String(cached.roundId)) &&
      /^\d+$/.test(String(seededRoundId)) &&
      BigInt(String(seededRoundId)) < BigInt(String(cached.roundId))
    ) {
      return cached;
    }
    const seeded = {
      eventId: gId,
      eventName: latest.eventName || `CASINO TABLE ${gId}`,
      roundId: seededRoundId,
      leftSec: 0,
      initialLeftSec: 0,
      leftSecReceivedAt: Date.now(),
      declaredAt: Date.now(),
      status: "SUSPEND",
      roundStatus: "RESULT_DECLARED",
      cardsArr: latest.cards || getDefaultCardsForTable(gId, latest.eventName),
      marketArr: scrapedMarkets,
      winner: resolvedWinner,
      gameResult: resolvedWinner,
      badgeresult: resolvedWinner,
      badgeResult: resolvedWinner,
      lastUpdated: Date.now(),
    };
    casinoOddsCache.set(gId, seeded);
    return seeded;
  } catch (err) {
    return (
      cached || {
        eventId: gId,
        roundId: "",
        leftSec: 0,
        status: "SUSPEND",
        roundStatus: "SUSPEND",
        cardsArr: getDefaultCardsForTable(gId),
        marketArr: [],
      }
    );
  }
}

/**
 * Dedicated, ultra-fast casino round result API
 * Returns declared winner, round ID, and cards with <1ms in-memory speed
 */
export async function getDedicatedCasinoResult(gameId) {
  const gId = String(gameId);
  activeCasinoSubscribers.add(gId);
  ensureNiceCasinoSocket(false, gId).catch(() => {});

  // 1. Instant declared result from live WebSocket stream RAM cache (<1ms latency)
  const latest = casinoLatestResultCache.get(gId);
  const liveOdds = casinoOddsCache.get(gId);
  const liveRoundId = liveOdds?.roundId ? String(liveOdds.roundId) : "";
  const isHeadTails = gId === "88.0021";
  const isLucky09 = gId === "88.0019";
  const isValidCardlessWinner = (val) => {
    if (isHeadTails) return val === "HEAD" || val === "TAIL";
    if (isLucky09) return /^[0-9]$/.test(String(val ?? "").trim());
    return true;
  };
  const isLatestStaleForCardless =
    (isHeadTails || isLucky09) &&
    latest &&
    liveRoundId &&
    String(latest.roundId) !== liveRoundId &&
    (liveOdds?.status === "SUSPEND" ||
      liveOdds?.status === "SUSPENDED" ||
      liveOdds?.roundStatus === "SUSPEND" ||
      liveOdds?.roundStatus === "RESULT_DECLARED" ||
      liveOdds?.leftSec <= 0);

  if (latest && latest.roundId && !isLatestStaleForCardless) {
    return {
      success: true,
      data: latest,
      source: "live_socket_stream",
    };
  }

  // 2. Check if current live odds in RAM has a declared winner
  if (
    liveOdds &&
    ((liveOdds.gameResult !== null && liveOdds.gameResult !== undefined && liveOdds.gameResult !== "") ||
      (liveOdds.winner !== null && liveOdds.winner !== undefined && liveOdds.winner !== "") ||
      liveOdds.roundStatus === "RESULT_DECLARED")
  ) {
    const rawWinner =
      liveOdds.winner !== null && liveOdds.winner !== undefined && liveOdds.winner !== ""
        ? liveOdds.winner
        : liveOdds.gameResult;
    if (rawWinner !== null && rawWinner !== undefined && rawWinner !== "") {
      const resolved = resolveWinnerLabel(rawWinner, null, liveOdds.eventName, gId);
      if (isValidCardlessWinner(resolved)) {
        const res = {
          eventId: gId,
          eventName: liveOdds.eventName,
          roundId: liveOdds.roundId,
          winner: resolved,
          gameResult: resolved,
          badgeresult: resolved,
          badgeResult: resolved,
          status: "RESULT_DECLARED",
          roundStatus: "RESULT_DECLARED",
          cardsArr: liveOdds.cardsArr,
          timestamp: Date.now(),
          declaredAt: new Date().toISOString(),
        };
        casinoLatestResultCache.set(gId, res);
        return { success: true, data: res, source: "live_odds_cache" };
      }
    }
  }

  // 3. Upstream results API fallback
  try {
    const { data: resultsData } = await fetchCasinoEventResultsWithFailover(gId);
    const first = resultsData[0];
    if (first) {
      const mainMkt = first.results?.find((m) => m.marketName === "WINNER" || m.index === 0);
      const winRunner = mainMkt?.runners?.find((rn) => rn.result === "WINNER");
      const runnerName = winRunner && mainMkt?.runnersName ? mainMkt.runnersName[winRunner.selectionId] : null;
      const rawFirstWinner =
        first.winner !== null && first.winner !== undefined && first.winner !== ""
          ? first.winner
          : first.gameResult;

      const resolved = resolveWinnerLabel(rawFirstWinner, runnerName, first.eventName, gId);

      if (isValidCardlessWinner(resolved)) {
        const formatted = {
          eventId: gId,
          eventName: first.eventName,
          roundId: first.roundId,
          winner: resolved,
          gameResult: resolved,
          badgeresult: resolved,
          badgeResult: resolved,
          status: "RESULT_DECLARED",
          roundStatus: "RESULT_DECLARED",
          cardsArr: first.cards || getDefaultCardsForTable(gId, first.eventName),
          results: first.results || [],
          timestamp: Date.now(),
          declaredAt: new Date().toISOString(),
        };
        casinoLatestResultCache.set(gId, formatted);
        return { success: true, data: formatted, source: "upstream_results" };
      }
    }
  } catch (e) {}

  if (latest && latest.roundId) {
    return {
      success: true,
      data: latest,
      source: "live_socket_stream",
    };
  }

  return {
    success: false,
    message: "No declared result available yet for this game round",
    data: null,
  };
}

export async function getCasinoTableList(id = 110) {
  return telemetry.deduplicateOrFetch(`casino_tables_${id}`, 2500, async () => {
    try {
      const shanToken = await getShan444Token(0);
      if (shanToken) {
        const shanRes = await axios.post(
          `${SHAN444_BASE}/api/exchange/navigations/casino/casinoTableList`,
          { id, key: "2" },
          {
            httpsAgent,
            headers: {
              Authorization: `Bearer ${shanToken}`,
              Origin: SHAN444_BASE,
              Referer: `${SHAN444_BASE}/`,
              "User-Agent":
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
            },
            timeout: 4500,
          },
        );
        if (Array.isArray(shanRes.data?.data) && shanRes.data.data.length > 0) {
          const filtered = shanRes.data.data.filter(
            (t) =>
              t.eventId !== "88.0022" &&
              t.eventId !== "88.0023" &&
              !(t.eventName || "").toUpperCase().includes("BALLOON") &&
              !(t.eventName || "").toUpperCase().includes("VIMAAN") &&
              !(t.eventName || "").toUpperCase().includes("AVIATOR"),
          );
          cachedTableList = filtered;
          return { success: true, statusCode: 200, data: filtered };
        }
      }

      const result = await proxyRequest(
        "/api/exchange/navigations/casino/casinoTableList",
        { id },
      );
      if (result.success && result.data?.data && Array.isArray(result.data.data)) {
        const filtered = result.data.data.filter(
          (t) =>
            t.eventId !== "88.0022" &&
            t.eventId !== "88.0023" &&
            !(t.eventName || "").toUpperCase().includes("BALLOON") &&
            !(t.eventName || "").toUpperCase().includes("VIMAAN") &&
            !(t.eventName || "").toUpperCase().includes("AVIATOR"),
        );
        cachedTableList = filtered;
        return { success: true, statusCode: 200, data: filtered };
      }
    } catch (err) {
      console.warn("Error fetching casino tables from upstream:", err.message);
    }

    // If cached list is available, return it
    if (cachedTableList && cachedTableList.length > 0) {
      return { success: true, statusCode: 200, data: cachedTableList };
    }

    // Default initial table list to prevent 500 error under sandbox or network interruption
    const fallbackList = [
      { eventId: "99.0010", eventName: "20-20 TEEN PATTI", companyName: "UNIVERSE" },
      { eventId: "99.0030", eventName: "LUCKY 7 - A", companyName: "UNIVERSE" },
      { eventId: "99.0013", eventName: "1DAY TEEN PATTI", companyName: "UNIVERSE" },
      { eventId: "99.0016", eventName: "JOKER TEEN PATTI", companyName: "UNIVERSE" },
      { eventId: "99.0018", eventName: "DRAGON TIGER", companyName: "UNIVERSE" },
      { eventId: "99.0001", eventName: "BACCARAT", companyName: "UNIVERSE" },
      { eventId: "99.0002", eventName: "BACCARAT - A", companyName: "UNIVERSE" },
      { eventId: "99.0025", eventName: "ANDAR BAHAR - A", companyName: "UNIVERSE" },
      { eventId: "99.0022", eventName: "32 CARDS - A", companyName: "UNIVERSE" },
      { eventId: "99.0007", eventName: "20-20 POKER - A", companyName: "UNIVERSE" },
      { eventId: "99.0041", eventName: "DTL - A", companyName: "UNIVERSE" },
      { eventId: "99.0021", eventName: "1 DAY DRAGON TIGER", companyName: "UNIVERSE" },
      { eventId: "99.0014", eventName: "MUFLIS TEEN PATTI", companyName: "UNIVERSE" },
      { eventId: "99.0046", eventName: "20-20 CARD RACE", companyName: "UNIVERSE" },
      { eventId: "99.0005", eventName: "AMAR AKBAR ANTHONY", companyName: "UNIVERSE" },
      { eventId: "99.0019", eventName: "20-20 DRAGON TIGER", companyName: "UNIVERSE" },
      { eventId: "99.0031", eventName: "LUCKY 7 - B", companyName: "UNIVERSE" },
      { eventId: "99.0032", eventName: "FAST LUCKY - 7", companyName: "UNIVERSE" },
      { eventId: "99.0020", eventName: "FAST DRAGON TIGER", companyName: "UNIVERSE" },
      { eventId: "99.0023", eventName: "32 CARDS - B", companyName: "UNIVERSE" },
      { eventId: "99.0034", eventName: "ANDAR BAHAR - C", companyName: "UNIVERSE" },
      { eventId: "99.0008", eventName: "20-20 POKER - B", companyName: "UNIVERSE" },
      { eventId: "99.0015", eventName: "POINT TEEN PATTI", companyName: "UNIVERSE" },
      { eventId: "99.0004", eventName: "DTL TEENPATTI", companyName: "UNIVERSE" },
      { eventId: "99.0040", eventName: "3 CARD JUDGEMENT - A", companyName: "UNIVERSE" },
      { eventId: "99.0027", eventName: "CASINO WAR", companyName: "UNIVERSE" },
      { eventId: "99.0009", eventName: "INSTANT WORLI", companyName: "UNIVERSE" },
      { eventId: "99.0050", eventName: "BOLLYWOOD CASINO", companyName: "UNIVERSE" },
      { eventId: "99.0006", eventName: "INA MINA DIKA", companyName: "UNIVERSE" },
    ];
    return { success: true, statusCode: 200, data: fallbackList };
  });
}

