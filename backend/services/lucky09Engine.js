import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const LUCKY09_GAME_ID = "88.0019";
export const LUCKY09_EVENT_NAME = "LUCKY 0 TO 9";

// Timing constants (total cycle = 29s)
export const BETTING_DURATION_MS = 20_000; // 20s betting window (timer 20 -> 1)
export const SPIN_DURATION_MS = 5_500; // 5.5s wheel animation
export const SPIN_BUFFER_MS = 500; // 0.5s buffer after spin before declaring result
export const SPINNING_PHASE_MS = SPIN_DURATION_MS + SPIN_BUFFER_MS; // 6s total locked spin
export const SETTLED_DURATION_MS = 3_000; // 3s trophy celebration before next round
const MAX_HISTORY = 20;

// History persistence (best-effort; never crashes if folder is read-only)
const DATA_DIR = path.resolve(__dirname, "..", "data");
const HISTORY_FILE = path.join(DATA_DIR, "lucky09_history.json");

const RED_NUMBERS = new Set([1, 3, 5, 7, 9]);
const BLACK_NUMBERS = new Set([2, 4, 6, 8]);
const ODD_NUMBERS = new Set([1, 3, 5, 7, 9]);
const EVEN_NUMBERS = new Set([2, 4, 6, 8]);

const NUMBER_ODDS = 9.5;
const SIDE_ODDS = 1.95;
const MIN_BET = 100;
const MAX_BET = 100000;

function formatRoundId(dateMs = Date.now(), lastId = "") {
  const d = new Date(dateMs);
  const pad = (n, len = 2) => String(n).padStart(len, "0");
  const candidate =
    "819" +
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
 * Cryptographically uniform, unbiased draw in [0, 9] using HMAC-SHA256
 * with rejection sampling (eliminates modulo bias).
 */
function deriveFairNumber(serverSeed, roundId) {
  const limit = Math.floor(0x100000000 / 10) * 10; // 4294967290
  for (let counter = 0; counter < 64; counter++) {
    const digest = crypto
      .createHmac("sha256", serverSeed)
      .update(`${roundId}:draw:${counter}`)
      .digest();
    const val = digest.readUInt32BE(0);
    if (val < limit) {
      return val % 10;
    }
  }
  return crypto.randomInt(0, 10);
}

function getNumberAttributes(num) {
  const n = Number(num);
  const color = n === 0 ? "GREEN" : RED_NUMBERS.has(n) ? "RED" : "BLACK";
  const parity = n === 0 ? "ZERO" : ODD_NUMBERS.has(n) ? "ODD" : "EVEN";
  return { color, parity };
}

function buildMarketArr(roundId, isSuspended, winnerNum = null) {
  const hasWinner = winnerNum !== null && winnerNum !== undefined;
  const wNum = hasWinner ? Number(winnerNum) : null;
  const status = isSuspended ? "SUSPEND" : "ONLINE";

  const winnerRunnersName = {};
  const winnerRunners = Array.from({ length: 10 }, (_, i) => {
    const sid = String(i);
    winnerRunnersName[sid] = sid;
    const isWin = hasWinner && wNum === i;
    return {
      selectionId: sid,
      name: sid,
      status: hasWinner ? (isWin ? "WINNER" : "LOSER") : status,
      result: hasWinner ? (isWin ? "WINNER" : "LOSER") : null,
      price: {
        back: [{ price: NUMBER_ODDS, size: MAX_BET }],
        lay: [{ price: 0, size: 0 }],
      },
    };
  });

  const oddEvenRunnersName = { EVEN: "EVEN", ODD: "ODD" };
  const oddEvenRunners = ["EVEN", "ODD"].map((sid) => {
    let result = null;
    if (hasWinner) {
      if (wNum === 0) result = "LOSER";
      else if (sid === "EVEN") result = EVEN_NUMBERS.has(wNum) ? "WINNER" : "LOSER";
      else result = ODD_NUMBERS.has(wNum) ? "WINNER" : "LOSER";
    }
    return {
      selectionId: sid,
      name: sid,
      status: hasWinner ? result : status,
      result,
      price: {
        back: [{ price: SIDE_ODDS, size: MAX_BET }],
        lay: [{ price: 0, size: 0 }],
      },
    };
  });

  const colorRunnersName = { RED: "RED", BLACK: "BLACK" };
  const colorRunners = ["RED", "BLACK"].map((sid) => {
    let result = null;
    if (hasWinner) {
      if (wNum === 0) result = "LOSER";
      else if (sid === "RED") result = RED_NUMBERS.has(wNum) ? "WINNER" : "LOSER";
      else result = BLACK_NUMBERS.has(wNum) ? "WINNER" : "LOSER";
    }
    return {
      selectionId: sid,
      name: sid,
      status: hasWinner ? result : status,
      result,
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
      runnersName: winnerRunnersName,
      runners: winnerRunners,
    },
    {
      index: 1,
      marketId: `${roundId}_ODD_EVEN`,
      marketName: "ODD/EVEN",
      min: MIN_BET,
      max: MAX_BET,
      status,
      runnersName: oddEvenRunnersName,
      runners: oddEvenRunners,
    },
    {
      index: 2,
      marketId: `${roundId}_COLOR`,
      marketName: "COLOR",
      min: MIN_BET,
      max: MAX_BET,
      status,
      runnersName: colorRunnersName,
      runners: colorRunners,
    },
  ];
}

function buildResultRecord(round, declaredAtMs = Date.now()) {
  const winnerStr = String(round.winner);
  const { color, parity } = getNumberAttributes(round.winner);
  return {
    eventId: LUCKY09_GAME_ID,
    eventName: LUCKY09_EVENT_NAME,
    roundId: round.roundId,
    winner: winnerStr,
    gameResult: winnerStr,
    badgeresult: winnerStr,
    badgeResult: winnerStr,
    color,
    parity,
    status: "RESULT_DECLARED",
    roundStatus: "RESULT_DECLARED",
    results: buildMarketArr(round.roundId, true, round.winner),
    commitHash: round.commitHash,
    serverSeed: round.serverSeed,
    timestamp: declaredAtMs,
    declaredAt: new Date(declaredAtMs).toISOString(),
  };
}

class Lucky09Engine {
  constructor() {
    this.history = this._loadHistory();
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
            .filter((item) => item && item.roundId && item.winner !== undefined)
            .slice(0, MAX_HISTORY);
        }
      }
    } catch {
      // Ignore corrupt/missing history file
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
      // Best-effort persistence only
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    this._startNextRound(Date.now());
    // Tick frequently enough for crisp phase transitions without wasting CPU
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

    // IMPORTANT: winner is intentionally null during BETTING and is NOT
    // computed until betting closes (prevents any early-result leak).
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
      // Betting is now strictly closed — compute the fair winner now
      r.phase = "SPINNING";
      r.spinStartedAt = now;
      r.spinEndsAt = now + SPINNING_PHASE_MS;
      r.winner = deriveFairNumber(r.serverSeed, r.roundId);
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
          ...this.history.filter((item) => String(item.roundId) !== String(r.roundId)),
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

  /**
   * Live state endpoint payload matching existing CT09001 schema.
   * During BETTING: winner/gameResult/badgeresult are strictly null and
   * leftSec maps 45 -> 26 (displaySec 20 -> 1).
   * During SPINNING: betting is SUSPEND, winner is provided for the wheel
   * animation, and serverSeed stays hidden until RESULT_DECLARED.
   */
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
      // Compatibility with existing CT09001 frontend formula: displaySec = leftSec - 25
      leftSec = bettingSec > 0 ? bettingSec + 25 : 25;
    } else if (isSpinning) {
      const remainingSpinMs = Math.max(0, r.spinEndsAt - now);
      leftSec = Math.min(25, Math.max(1, Math.ceil(remainingSpinMs / 1000) + 19));
      bettingSec = 0;
    } else {
      leftSec = 0;
      bettingSec = 0;
    }

    const winnerStr = !isBetting && r.winner !== null ? String(r.winner) : null;
    const attrs = winnerStr !== null ? getNumberAttributes(r.winner) : null;

    return {
      eventId: LUCKY09_GAME_ID,
      eventName: LUCKY09_EVENT_NAME,
      source: "lucky09_rng_engine",
      isCustomRng: true,
      roundId: r.roundId,
      phase: r.phase,
      status: isBetting ? "ONLINE" : "SUSPEND",
      roundStatus: isDeclared ? "RESULT_DECLARED" : isSpinning ? "SPINNING" : "ONLINE",
      isSettlement: isBetting ? 0 : 1,
      leftSec,
      left_sec: leftSec,
      seconds: leftSec,
      bettingSec,
      totalBettingSec: 20,
      spinDurationMs: SPIN_DURATION_MS,
      spinStartedAt: r.spinStartedAt,
      spinEndsAt: r.spinEndsAt,
      bettingEndsAt: r.bettingEndsAt,
      serverTime: now,
      winner: winnerStr,
      gameResult: winnerStr,
      badgeresult: winnerStr,
      badgeResult: winnerStr,
      color: attrs?.color || null,
      parity: attrs?.parity || null,
      commitHash: r.commitHash,
      // Reveal serverSeed only after the round settles for provable fairness
      serverSeed: isDeclared ? r.serverSeed : null,
      marketArr: buildMarketArr(r.roundId, !isBetting, isDeclared ? r.winner : null),
      recentResults: this.getHistory(),
      timestamp: now,
    };
  }

  /**
   * History strictly contains SETTLED rounds only.
   * The current betting or spinning round is NEVER included here.
   */
  getHistory(limit = MAX_HISTORY) {
    this.ensureRunning();
    const safeLimit = Math.max(1, Math.min(MAX_HISTORY, Number(limit) || MAX_HISTORY));
    return this.history.slice(0, safeLimit);
  }

  /**
   * Latest declared result for settlement / dedicated result endpoint.
   * Returns the current round ONLY after it has finished spinning (RESULT_DECLARED);
   * otherwise returns the most recently settled round from history.
   */
  getLatestResult() {
    this.ensureRunning();
    const latest = this.history[0] || null;
    if (!latest) {
      return {
        success: false,
        message: "No settled round available yet for 88.0019",
        data: null,
        source: "lucky09_rng_engine",
      };
    }
    return {
      success: true,
      data: latest,
      source: "lucky09_rng_engine",
    };
  }

  /**
   * Lookup a specific roundId (useful for external settlement verification).
   * Never leaks a winner while the round is still in BETTING.
   */
  getRoundById(roundId) {
    this.ensureRunning();
    const target = String(roundId || "").trim();
    if (!target) return null;

    if (this.currentRound && String(this.currentRound.roundId) === target) {
      const r = this.currentRound;
      if (r.phase === "BETTING") {
        return {
          eventId: LUCKY09_GAME_ID,
          eventName: LUCKY09_EVENT_NAME,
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
      if (r.phase === "SPINNING") {
        return {
          eventId: LUCKY09_GAME_ID,
          eventName: LUCKY09_EVENT_NAME,
          roundId: r.roundId,
          phase: "SPINNING",
          status: "SUSPEND",
          winner: String(r.winner),
          gameResult: String(r.winner),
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

export const lucky09Engine = new Lucky09Engine();
// Start immediately so round clock stays continuous across requests
lucky09Engine.start();

export default lucky09Engine;
