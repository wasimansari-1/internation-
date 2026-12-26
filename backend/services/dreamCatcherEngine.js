import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DREAMCATCHER_GAME_ID = "88.0020";
export const DREAMCATCHER_EVENT_NAME = "DREAM CATCHER";

// Exact 54-sector distribution matching frontend CasinoIframe/CT09002.jsx
// Counts: { "1": 25, "2": 15, "5": 7, "10": 4, "20": 2, "40": 1 } = 54
export const DREAM_CATCHER_SECTORS = Object.freeze([
  "2", "1", "20", "1", "2", "1", "2", "1", "5",
  "1", "2", "10", "1", "5", "1", "2", "1", "5",
  "1", "40", "2", "1", "2", "1", "10", "2", "1",
  "5", "1", "2", "1", "5", "2", "1", "20", "1",
  "2", "1", "10", "1", "2", "1", "2", "1", "5",
  "1", "2", "1", "5", "1", "2", "1", "10", "1",
]);

export const VALID_WINNERS = new Set(["1", "2", "5", "10", "20", "40"]);

// Timing constants (total cycle = 29s)
export const BETTING_DURATION_MS = 20_000; // 20s betting window (timer 20 -> 1)
export const SPIN_DURATION_MS = 5_000; // 5s wheel spin animation matching CT09002
export const SPIN_BUFFER_MS = 1_000; // 1s settle buffer after wheel stops
export const SPINNING_PHASE_MS = SPIN_DURATION_MS + SPIN_BUFFER_MS; // 6s locked spin
export const SETTLED_DURATION_MS = 3_000; // 3s pause on declared result before next round
const MAX_HISTORY = 10;

const DATA_DIR = path.resolve(__dirname, "..", "data");
const HISTORY_FILE = path.join(DATA_DIR, "dreamcatcher_history.json");

const RUNNER_DEFS = Object.freeze([
  { sid: "1", label: "1", odds: 2.0 },
  { sid: "2", label: "2", odds: 3.0 },
  { sid: "5", label: "5", odds: 6.0 },
  { sid: "10", label: "10", odds: 11.0 },
  { sid: "20", label: "20", odds: 21.0 },
  { sid: "40", label: "40", odds: 41.0 },
]);

const MIN_BET = 100;
const MAX_BET = 100000;

function formatRoundId(dateMs = Date.now(), lastId = "") {
  const d = new Date(dateMs);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  const candidate =
    "820" +
    String(d.getUTCFullYear()).slice(-2) +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds());

  if (lastId && candidate <= String(lastId)) {
    try {
      return (BigInt(lastId) + 1n).toString();
    } catch {
      return `${candidate}${Math.floor(Math.random() * 9)}`;
    }
  }
  return candidate;
}

/**
 * Cryptographically uniform, unbiased 54-sector wheel draw
 * using HMAC-SHA256 with rejection sampling (no modulo bias).
 */
function deriveFairSector(serverSeed, roundId) {
  const sectorCount = DREAM_CATCHER_SECTORS.length;
  const limit = Math.floor(0x100000000 / sectorCount) * sectorCount;

  for (let counter = 0; counter < 64; counter++) {
    const digest = crypto
      .createHmac("sha256", serverSeed)
      .update(`${roundId}:spin:${counter}`)
      .digest();
    const val = digest.readUInt32BE(0);
    if (val < limit) {
      const sectorIndex = val % sectorCount;
      return {
        sectorIndex,
        winner: DREAM_CATCHER_SECTORS[sectorIndex],
      };
    }
  }

  const sectorIndex = crypto.randomInt(0, sectorCount);
  return {
    sectorIndex,
    winner: DREAM_CATCHER_SECTORS[sectorIndex],
  };
}

function buildMarketArr(roundId, isSuspended, winner = null) {
  const status = isSuspended ? "SUSPEND" : "ONLINE";
  const winnerStr =
    winner !== null && winner !== undefined ? String(winner).trim() : null;
  const hasWinner = winnerStr !== null && VALID_WINNERS.has(winnerStr);

  const runnersName = {};
  const runners = RUNNER_DEFS.map(({ sid, label, odds }) => {
    runnersName[sid] = label;
    const isWin = hasWinner && winnerStr === sid;
    const runnerStatus = hasWinner ? (isWin ? "WINNER" : "LOSER") : status;
    return {
      sid,
      selectionId: sid,
      nat: label,
      name: label,
      runnerName: label,
      odds,
      gstatus: runnerStatus,
      status: runnerStatus,
      result: hasWinner ? (isWin ? "WINNER" : "LOSER") : null,
      back: [{ odds, price: odds, size: MAX_BET }],
      lay: [{ odds: 0, price: 0, size: 0 }],
      price: {
        back: [{ price: odds, size: MAX_BET }],
        lay: [{ price: 0, size: 0 }],
      },
    };
  });

  return [
    {
      index: 0,
      marketId: `${roundId}_WINNER`,
      marketName: "WINNER",
      min: MIN_BET,
      max: MAX_BET,
      gstatus: status,
      status,
      runnersName,
      runners,
    },
  ];
}

function buildResultRecord(round, declaredAtMs = Date.now()) {
  const winnerStr = String(round.winner).trim();
  return {
    eventId: DREAMCATCHER_GAME_ID,
    eventName: DREAMCATCHER_EVENT_NAME,
    mid: round.roundId,
    roundId: round.roundId,
    winner: winnerStr,
    result: winnerStr,
    gameResult: winnerStr,
    badgeresult: winnerStr,
    badgeResult: winnerStr,
    sectorIndex: round.sectorIndex ?? null,
    status: "RESULT_DECLARED",
    roundStatus: "RESULT_DECLARED",
    results: buildMarketArr(round.roundId, true, winnerStr),
    commitHash: round.commitHash,
    serverSeed: round.serverSeed,
    timestamp: declaredAtMs,
    declaredAt: new Date(declaredAtMs).toISOString(),
  };
}

class DreamCatcherEngine {
  constructor() {
    this.history = this._loadHistory();
    if (this.history.length < MAX_HISTORY) {
      const seedCount = MAX_HISTORY - this.history.length;
      const baseTime = Date.now() - (seedCount + 2) * 29_000;
      const seeded = [];
      let prevSeedId = "";
      for (let i = 0; i < seedCount; i++) {
        const ts = baseTime + i * 29_000;
        const roundId = formatRoundId(ts, prevSeedId);
        prevSeedId = roundId;
        const serverSeed = crypto.randomBytes(16).toString("hex");
        const commitHash = crypto
          .createHash("sha256")
          .update(`${serverSeed}:${roundId}`)
          .digest("hex");
        const { sectorIndex, winner } = deriveFairSector(serverSeed, roundId);
        seeded.unshift(
          buildResultRecord(
            { roundId, serverSeed, commitHash, sectorIndex, winner },
            ts,
          ),
        );
      }
      this.history = [...this.history, ...seeded].slice(0, MAX_HISTORY);
      this._saveHistory();
    }
    this.lastRoundId = this.history[0]?.roundId || "";
    this.currentRound = null;
    this.timer = null;
    this.started = false;
  }

  _loadHistory() {
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const raw = fs.readFileSync(HISTORY_FILE, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          return parsed
            .filter(
              (item) =>
                item &&
                item.roundId &&
                VALID_WINNERS.has(String(item.winner ?? "").trim()),
            )
            .slice(0, MAX_HISTORY);
        }
      }
    } catch {
      // Ignore missing or corrupt history
    }
    return [];
  }

  _saveHistory() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      fs.writeFileSync(
        HISTORY_FILE,
        JSON.stringify(this.history.slice(0, MAX_HISTORY), null, 2),
        "utf8",
      );
    } catch {
      // Best-effort persistence
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    this._startNextRound(Date.now());
    this.timer = setInterval(() => this._tick(Date.now()), 200);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.started = false;
  }

  _startNextRound(now) {
    const roundId = formatRoundId(now, this.lastRoundId);
    this.lastRoundId = roundId;
    const serverSeed = crypto.randomBytes(16).toString("hex");
    const commitHash = crypto
      .createHash("sha256")
      .update(`${serverSeed}:${roundId}`)
      .digest("hex");

    // IMPORTANT: winner stays strictly null during BETTING and is only derived when betting closes
    this.currentRound = {
      roundId,
      phase: "BETTING",
      roundStartedAt: now,
      bettingEndsAt: now + BETTING_DURATION_MS,
      spinStartedAt: null,
      spinEndsAt: null,
      settledAt: null,
      nextRoundAt: null,
      serverSeed,
      commitHash,
      sectorIndex: null,
      winner: null,
      historyPushed: false,
    };
  }

  _tick(now) {
    if (!this.currentRound) {
      this._startNextRound(now);
      return;
    }

    const r = this.currentRound;

    if (r.phase === "BETTING" && now >= r.bettingEndsAt) {
      r.phase = "SPINNING";
      r.spinStartedAt = now;
      r.spinEndsAt = now + SPINNING_PHASE_MS;
      const drawn = deriveFairSector(r.serverSeed, r.roundId);
      r.sectorIndex = drawn.sectorIndex;
      r.winner = drawn.winner;
      return;
    }

    if (r.phase === "SPINNING" && now >= r.spinEndsAt) {
      r.phase = "RESULT_DECLARED";
      r.settledAt = now;
      r.nextRoundAt = now + SETTLED_DURATION_MS;

      if (!r.historyPushed) {
        r.historyPushed = true;
        const record = buildResultRecord(r, now);
        this.history = [
          record,
          ...this.history.filter(
            (item) => String(item.roundId) !== String(r.roundId),
          ),
        ].slice(0, MAX_HISTORY);
        this._saveHistory();
      }
      return;
    }

    if (r.phase === "RESULT_DECLARED" && now >= r.nextRoundAt) {
      this._startNextRound(now);
    }
  }

  ensureRunning() {
    if (!this.started) {
      this.start();
    } else {
      this._tick(Date.now());
    }
  }

  getLiveOdds() {
    this.ensureRunning();
    const now = Date.now();
    const r = this.currentRound;

    const isBetting = r.phase === "BETTING";
    const isSpinning = r.phase === "SPINNING";
    const isDeclared = r.phase === "RESULT_DECLARED";

    let bettingSec = 0;
    let leftSec = 0;

    if (isBetting) {
      const remainingMs = Math.max(0, r.bettingEndsAt - now);
      bettingSec = Math.min(20, Math.ceil(remainingMs / 1000));
      leftSec = bettingSec > 0 ? bettingSec + 25 : 25;
    } else if (isSpinning) {
      const remainingSpinMs = Math.max(0, r.spinEndsAt - now);
      leftSec = Math.min(
        25,
        Math.max(1, Math.ceil(remainingSpinMs / 1000) + 19),
      );
      bettingSec = 0;
    } else {
      leftSec = 0;
      bettingSec = 0;
    }

    // Never expose winner during BETTING
    const winner = !isBetting && r.winner !== null ? String(r.winner) : null;
    const sectorIndex = !isBetting && r.sectorIndex !== null ? r.sectorIndex : null;

    return {
      eventId: DREAMCATCHER_GAME_ID,
      eventName: DREAMCATCHER_EVENT_NAME,
      source: "dreamcatcher_rng_engine",
      isCustomRng: true,
      mid: r.roundId,
      roundId: r.roundId,
      phase: r.phase,
      status: isBetting ? "ONLINE" : "SUSPEND",
      roundStatus: isDeclared
        ? "RESULT_DECLARED"
        : isSpinning
          ? "SPINNING"
          : "ONLINE",
      isSettlement: isBetting ? 0 : 1,
      autoTime: 45,
      leftSec,
      left_sec: leftSec,
      seconds: bettingSec,
      bettingSec,
      totalBettingSec: 20,
      spinDurationMs: SPIN_DURATION_MS,
      spinStartedAt: r.spinStartedAt,
      spinEndsAt: r.spinEndsAt,
      bettingEndsAt: r.bettingEndsAt,
      serverTime: now,
      winner,
      gameResult: winner,
      result: winner,
      badgeresult: winner,
      badgeResult: winner,
      sectorIndex,
      commitHash: r.commitHash,
      // Reveal serverSeed only after round settles for provable fairness
      serverSeed: isDeclared ? r.serverSeed : null,
      marketArr: buildMarketArr(
        r.roundId,
        !isBetting,
        isDeclared ? r.winner : null,
      ),
      // Recent results strictly excludes the current betting/spinning round
      recentResults: this.getHistory(),
      timestamp: now,
    };
  }

  getHistory(limit = MAX_HISTORY) {
    this.ensureRunning();
    const safeLimit = Math.max(
      1,
      Math.min(MAX_HISTORY, Number(limit) || MAX_HISTORY),
    );
    return this.history.slice(0, safeLimit);
  }

  getLatestResult() {
    this.ensureRunning();
    const latest = this.history[0] || null;
    if (!latest) {
      return {
        success: false,
        message: "No settled round available yet for 88.0020",
        data: null,
        source: "dreamcatcher_rng_engine",
      };
    }
    return {
      success: true,
      data: latest,
      source: "dreamcatcher_rng_engine",
    };
  }

  getRoundById(roundId) {
    this.ensureRunning();
    const target = String(roundId || "").trim();
    if (!target) return null;

    if (this.currentRound && String(this.currentRound.roundId) === target) {
      const r = this.currentRound;
      if (r.phase === "BETTING") {
        return {
          eventId: DREAMCATCHER_GAME_ID,
          eventName: DREAMCATCHER_EVENT_NAME,
          mid: r.roundId,
          roundId: r.roundId,
          phase: "BETTING",
          status: "ONLINE",
          winner: null,
          gameResult: null,
          sectorIndex: null,
          commitHash: r.commitHash,
          serverSeed: null,
          bettingEndsAt: r.bettingEndsAt,
          serverTime: Date.now(),
        };
      }
      if (r.phase === "SPINNING") {
        return {
          eventId: DREAMCATCHER_GAME_ID,
          eventName: DREAMCATCHER_EVENT_NAME,
          mid: r.roundId,
          roundId: r.roundId,
          phase: "SPINNING",
          status: "SUSPEND",
          winner: String(r.winner),
          gameResult: String(r.winner),
          sectorIndex: r.sectorIndex,
          commitHash: r.commitHash,
          serverSeed: null,
          spinStartedAt: r.spinStartedAt,
          spinEndsAt: r.spinEndsAt,
          serverTime: Date.now(),
        };
      }
      return buildResultRecord(r, r.settledAt || Date.now());
    }

    return this.history.find((item) => String(item.roundId) === target) || null;
  }
}

export const dreamCatcherEngine = new DreamCatcherEngine();
dreamCatcherEngine.start();

export default dreamCatcherEngine;
