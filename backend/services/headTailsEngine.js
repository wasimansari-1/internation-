import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const HEADTAILS_GAME_ID = "88.0021";
export const HEADTAILS_EVENT_NAME = "HEADS & TAILS";

// Timing constants (total cycle = 26s)
export const BETTING_DURATION_MS = 20_000; // 20s betting window (timer 20 -> 1)
export const FLIP_DURATION_MS = 2_000; // 2s coin flip animation
export const FLIP_BUFFER_MS = 1_000; // 1s settle buffer after flip finishes
export const FLIPPING_PHASE_MS = FLIP_DURATION_MS + FLIP_BUFFER_MS; // 3s total locked flip
export const SETTLED_DURATION_MS = 3_000; // 3s pause on declared face before next round
const MAX_HISTORY = 10;

const DATA_DIR = path.resolve(__dirname, "..", "data");
const HISTORY_FILE = path.join(DATA_DIR, "headtails_history.json");

const SIDE_ODDS = 1.9;
const MIN_BET = 100;
const MAX_BET = 100000;

function formatRoundId(dateMs = Date.now(), lastId = "") {
  const d = new Date(dateMs);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  const candidate =
    "821" +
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
 * Cryptographically uniform, unbiased coin draw ("HEAD" or "TAIL")
 * using HMAC-SHA256 (even/odd of unsigned 32-bit integer is exact 50/50).
 */
function deriveFairCoin(serverSeed, roundId) {
  const digest = crypto
    .createHmac("sha256", serverSeed)
    .update(`${roundId}:flip:0`)
    .digest();
  const val = digest.readUInt32BE(0);
  return val % 2 === 0 ? "HEAD" : "TAIL";
}

function buildMarketArr(roundId, isSuspended, winner = null) {
  const status = isSuspended ? "SUSPEND" : "ONLINE";
  const hasWinner = winner === "HEAD" || winner === "TAIL";

  const runnersName = { 1: "HEADS", 2: "TAILS" };
  const runners = [
    { sid: "1", name: "HEADS", key: "HEAD" },
    { sid: "2", name: "TAILS", key: "TAIL" },
  ].map(({ sid, name, key }) => {
    const isWin = hasWinner && winner === key;
    return {
      selectionId: sid,
      name,
      runnerName: name,
      status: hasWinner ? (isWin ? "WINNER" : "LOSER") : status,
      result: hasWinner ? (isWin ? "WINNER" : "LOSER") : null,
      price: {
        back: [{ price: SIDE_ODDS, size: MAX_BET }],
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
      status,
      runnersName,
      runners,
    },
  ];
}

function buildResultRecord(round, declaredAtMs = Date.now()) {
  const winner = round.winner === "TAIL" ? "TAIL" : "HEAD";
  return {
    eventId: HEADTAILS_GAME_ID,
    eventName: HEADTAILS_EVENT_NAME,
    mid: round.roundId,
    roundId: round.roundId,
    winner,
    result: winner,
    gameResult: winner,
    badgeresult: winner,
    badgeResult: winner,
    status: "RESULT_DECLARED",
    roundStatus: "RESULT_DECLARED",
    results: buildMarketArr(round.roundId, true, winner),
    commitHash: round.commitHash,
    serverSeed: round.serverSeed,
    timestamp: declaredAtMs,
    declaredAt: new Date(declaredAtMs).toISOString(),
  };
}

class HeadTailsEngine {
  constructor() {
    this.history = this._loadHistory();
    if (this.history.length < MAX_HISTORY) {
      const seedCount = MAX_HISTORY - this.history.length;
      const baseTime = Date.now() - (seedCount + 2) * 26_000;
      const seeded = [];
      let prevSeedId = "";
      for (let i = 0; i < seedCount; i++) {
        const ts = baseTime + i * 26_000;
        const roundId = formatRoundId(ts, prevSeedId);
        prevSeedId = roundId;
        const serverSeed = crypto.randomBytes(16).toString("hex");
        const commitHash = crypto
          .createHash("sha256")
          .update(`${serverSeed}:${roundId}`)
          .digest("hex");
        const winner = deriveFairCoin(serverSeed, roundId);
        seeded.unshift(
          buildResultRecord({ roundId, serverSeed, commitHash, winner }, ts),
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
                (item.winner === "HEAD" || item.winner === "TAIL"),
            )
            .slice(0, MAX_HISTORY);
        }
      }
    } catch {
      // Ignore corrupt/missing file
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

    // IMPORTANT: winner stays null during BETTING and is NOT computed until betting closes
    this.currentRound = {
      roundId,
      phase: "BETTING",
      roundStartedAt: now,
      bettingEndsAt: now + BETTING_DURATION_MS,
      flipStartedAt: null,
      flipEndsAt: null,
      settledAt: null,
      nextRoundAt: null,
      serverSeed,
      commitHash,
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
      r.phase = "FLIPPING";
      r.flipStartedAt = now;
      r.flipEndsAt = now + FLIPPING_PHASE_MS;
      r.winner = deriveFairCoin(r.serverSeed, r.roundId);
      return;
    }

    if (r.phase === "FLIPPING" && now >= r.flipEndsAt) {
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
    const isFlipping = r.phase === "FLIPPING";
    const isDeclared = r.phase === "RESULT_DECLARED";

    let bettingSec = 0;
    let leftSec = 0;

    if (isBetting) {
      const remainingMs = Math.max(0, r.bettingEndsAt - now);
      bettingSec = Math.min(20, Math.ceil(remainingMs / 1000));
      leftSec = bettingSec > 0 ? bettingSec + 25 : 25;
    } else if (isFlipping) {
      const remainingFlipMs = Math.max(0, r.flipEndsAt - now);
      leftSec = Math.min(
        25,
        Math.max(1, Math.ceil(remainingFlipMs / 1000) + 22),
      );
      bettingSec = 0;
    } else {
      leftSec = 0;
      bettingSec = 0;
    }

    const winner = !isBetting && r.winner ? r.winner : null;

    return {
      eventId: HEADTAILS_GAME_ID,
      eventName: HEADTAILS_EVENT_NAME,
      source: "headtails_rng_engine",
      isCustomRng: true,
      mid: r.roundId,
      roundId: r.roundId,
      phase: r.phase,
      status: isBetting ? "ONLINE" : "SUSPEND",
      roundStatus: isDeclared
        ? "RESULT_DECLARED"
        : isFlipping
          ? "FLIPPING"
          : "ONLINE",
      isSettlement: isBetting ? 0 : 1,
      autoTime: 45,
      leftSec,
      left_sec: leftSec,
      seconds: bettingSec,
      bettingSec,
      totalBettingSec: 20,
      flipDurationMs: FLIP_DURATION_MS,
      flipStartedAt: r.flipStartedAt,
      flipEndsAt: r.flipEndsAt,
      bettingEndsAt: r.bettingEndsAt,
      serverTime: now,
      winner,
      gameResult: winner,
      result: winner,
      badgeresult: winner,
      badgeResult: winner,
      commitHash: r.commitHash,
      // Reveal serverSeed only after round settles for provable fairness
      serverSeed: isDeclared ? r.serverSeed : null,
      marketArr: buildMarketArr(
        r.roundId,
        !isBetting,
        isDeclared ? r.winner : null,
      ),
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
        message: "No settled round available yet for 88.0021",
        data: null,
        source: "headtails_rng_engine",
      };
    }
    return {
      success: true,
      data: latest,
      source: "headtails_rng_engine",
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
          eventId: HEADTAILS_GAME_ID,
          eventName: HEADTAILS_EVENT_NAME,
          mid: r.roundId,
          roundId: r.roundId,
          phase: "BETTING",
          status: "ONLINE",
          winner: null,
          gameResult: null,
          commitHash: r.commitHash,
          serverSeed: null,
          bettingEndsAt: r.bettingEndsAt,
          serverTime: Date.now(),
        };
      }
      if (r.phase === "FLIPPING") {
        return {
          eventId: HEADTAILS_GAME_ID,
          eventName: HEADTAILS_EVENT_NAME,
          mid: r.roundId,
          roundId: r.roundId,
          phase: "FLIPPING",
          status: "SUSPEND",
          winner: r.winner,
          gameResult: r.winner,
          commitHash: r.commitHash,
          serverSeed: null,
          flipStartedAt: r.flipStartedAt,
          flipEndsAt: r.flipEndsAt,
          serverTime: Date.now(),
        };
      }
      return buildResultRecord(r, r.settledAt || Date.now());
    }

    return this.history.find((item) => String(item.roundId) === target) || null;
  }
}

export const headTailsEngine = new HeadTailsEngine();
headTailsEngine.start();

export default headTailsEngine;
