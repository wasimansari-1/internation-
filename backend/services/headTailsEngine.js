import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const HEADTAILS_GAME_ID = "88.0021";
export const HEADTAILS_EVENT_NAME = "HEADS & TAILS";

// ============================================================
// ⚠️ SIMULATION / DEMO MODE
// Outcomes are HOUSE-CONTROLLED based on bet volumes.
// This is NOT a provably-fair RNG game.
// Use for UI testing / play-money demos only.
// Do NOT deploy as a real-money game.
// ============================================================
export const SIMULATION_MODE = true;

export const BETTING_DURATION_MS = 20_000;
export const FLIP_DURATION_MS = 2_000;
export const FLIP_BUFFER_MS = 1_000;
export const FLIPPING_PHASE_MS = FLIP_DURATION_MS + FLIP_BUFFER_MS;
export const SETTLED_DURATION_MS = 3_000;
const MAX_HISTORY = 10;

const DATA_DIR = path.resolve(__dirname, "..", "data");
const HISTORY_FILE = path.join(DATA_DIR, "headtails_history.json");

// -------- House economics --------
// 95% of every round's pool goes to the house, 5% is returned to winners.
const HOUSE_EDGE_PCT = 0.95;
const WINNERS_POOL_SHARE = 1 - HOUSE_EDGE_PCT;
const SIDE_ODDS = 1.9; // cosmetic display odds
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
    // No commit/reveal fairness claims in simulation mode
    simulation: true,
    settlement: round.settlement || null,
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
        const winner = Math.random() < 0.5 ? "HEAD" : "TAIL";
        seeded.unshift(
          buildResultRecord({ roundId, winner, settlement: null }, ts),
        );
      }
      this.history = [...this.history, ...seeded].slice(0, MAX_HISTORY);
      this._saveHistory();
    }
    this.lastRoundId = this.history[0]?.roundId || "";
    this.currentRound = null;
    this.bets = []; // bets for the current round
    this.timer = null;
    this.started = false;
  }

  _loadHistory() {
    /* same */
  }
  _saveHistory() {
    /* same */
  }

  start() {
    /* same */
  }
  stop() {
    /* same */
  }

  _startNextRound(now) {
    const roundId = formatRoundId(now, this.lastRoundId);
    this.lastRoundId = roundId;

    this.currentRound = {
      roundId,
      phase: "BETTING",
      roundStartedAt: now,
      bettingEndsAt: now + BETTING_DURATION_MS,
      flipStartedAt: null,
      flipEndsAt: null,
      settledAt: null,
      nextRoundAt: null,
      winner: null,
      historyPushed: false,
      settlement: null,
    };
    this.bets = [];
  }

  /**
   * Place a bet on the current round.
   * @param {object} p
   * @param {string} p.userId
   * @param {"HEAD"|"TAIL"} p.side
   * @param {number} p.amount
   */
  placeBet({ userId, side, amount }) {
    this.ensureRunning();
    const r = this.currentRound;
    if (!r || r.phase !== "BETTING") {
      throw new Error("Betting is closed for this round");
    }
    if (side !== "HEAD" && side !== "TAIL") {
      throw new Error("Invalid side");
    }
    const amt = Number(amount);
    if (!Number.isFinite(amt) || amt < MIN_BET || amt > MAX_BET) {
      throw new Error(`Bet must be between ${MIN_BET} and ${MAX_BET}`);
    }
    const bet = {
      roundId: r.roundId,
      userId: String(userId || "anon"),
      side,
      amount: amt,
      placedAt: Date.now(),
    };
    this.bets.push(bet);
    return bet;
  }

  /**
   * Resolve the winner house-favourably:
   *   - The side with LESS total money wins (house keeps the bigger side).
   *   - If totals are equal (or one side has zero), pick at random.
   * Payout:
   *   - House keeps HOUSE_EDGE_PCT (95%) of total pool.
   *   - Winners share WINNERS_POOL_SHARE (5%) proportionally to their stake.
   */
  _resolveOutcome(round) {
    const headTotal = this.bets
      .filter((b) => b.side === "HEAD")
      .reduce((s, b) => s + b.amount, 0);
    const tailTotal = this.bets
      .filter((b) => b.side === "TAIL")
      .reduce((s, b) => s + b.amount, 0);
    const totalPool = headTotal + tailTotal;

    let winner;
    if (headTotal === 0 && tailTotal === 0) {
      winner = Math.random() < 0.5 ? "HEAD" : "TAIL";
    } else if (headTotal === tailTotal) {
      winner = Math.random() < 0.5 ? "HEAD" : "TAIL";
    } else {
      // House-favourable: less-moneyed side wins
      winner = headTotal < tailTotal ? "HEAD" : "TAIL";
    }

    const winningTotal = winner === "HEAD" ? headTotal : tailTotal;
    const houseCut = totalPool * HOUSE_EDGE_PCT;
    const winnersPool = totalPool * WINNERS_POOL_SHARE;

    const payouts = this.bets.map((b) => {
      if (b.side !== winner || winningTotal === 0) {
        return { ...b, payout: 0, profit: -b.amount };
      }
      const share = (b.amount / winningTotal) * winnersPool;
      return { ...b, payout: share, profit: share - b.amount };
    });

    round.winner = winner;
    round.settlement = {
      headTotal,
      tailTotal,
      totalPool,
      winner,
      houseCut,
      winnersPool,
      houseEdgePct: HOUSE_EDGE_PCT,
      payouts,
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
      this._resolveOutcome(r);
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
    if (!this.started) this.start();
    else this._tick(Date.now());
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
    }

    const winner = !isBetting && r.winner ? r.winner : null;

    return {
      eventId: HEADTAILS_GAME_ID,
      eventName: HEADTAILS_EVENT_NAME,
      source: "headtails_simulation_engine",
      isCustomRng: false,
      simulation: true,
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
      marketArr: buildMarketArr(
        r.roundId,
        !isBetting,
        isDeclared ? r.winner : null,
      ),
      recentResults: this.getHistory(),
      timestamp: now,
      // Live exposure (helpful for admin UI)
      currentPool: this._poolSummary(),
    };
  }

  _poolSummary() {
    const head = this.bets
      .filter((b) => b.side === "HEAD")
      .reduce((s, b) => s + b.amount, 0);
    const tail = this.bets
      .filter((b) => b.side === "TAIL")
      .reduce((s, b) => s + b.amount, 0);
    return {
      headTotal: head,
      tailTotal: tail,
      total: head + tail,
      betCount: this.bets.length,
      projectedWinner: head < tail ? "HEAD" : tail < head ? "TAIL" : null,
      projectedHouseCut: (head + tail) * HOUSE_EDGE_PCT,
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
        source: "headtails_simulation_engine",
      };
    }
    return {
      success: true,
      data: latest,
      source: "headtails_simulation_engine",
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
          flipStartedAt: r.flipStartedAt,
          flipEndsAt: r.flipEndsAt,
          serverTime: Date.now(),
        };
      }
      return buildResultRecord(r, r.settledAt || Date.now());
    }

    return this.history.find((item) => String(item.roundId) === target) || null;
  }

  // Admin helper: totals
  getAdminStats() {
    this.ensureRunning();
    const settled = this.history;
    const totalHouse = settled.reduce(
      (s, r) => s + (r.settlement?.houseCut || 0),
      0,
    );
    const totalPool = settled.reduce(
      (s, r) => s + (r.settlement?.totalPool || 0),
      0,
    );
    return {
      rounds: settled.length,
      totalPool,
      totalHouseProfit: totalHouse,
      houseEdgePct: HOUSE_EDGE_PCT,
      simulated: true,
    };
  }
}

export const headTailsEngine = new HeadTailsEngine();
headTailsEngine.start();

export default headTailsEngine;
