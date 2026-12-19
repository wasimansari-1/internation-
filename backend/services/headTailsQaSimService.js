import crypto from "crypto";

export const QA_GAME_ID = "88.0021";
export const QA_EVENT_NAME = "HEADS & TAILS (DEV QA SIMULATION)";

// Exact existing timing preserved (total cycle = 26s)
export const BETTING_DURATION_MS = 20_000; // 20s betting simulation
export const FLIP_DURATION_MS = 2_000; // 2s flip animation
export const SETTLEMENT_BUFFER_MS = 1_000; // 1s settlement buffer
export const RESULT_DISPLAY_MS = 3_000; // 3s result display
export const TOTAL_CYCLE_MS =
  BETTING_DURATION_MS +
  FLIP_DURATION_MS +
  SETTLEMENT_BUFFER_MS +
  RESULT_DISPLAY_MS; // 26_000ms

export const MAX_HISTORY = 10;

export const SIMULATION_RULE_TEXT =
  "DEV QA SIMULATION RULE (Virtual Points Only): The side with the lower total virtual points wins. Equal totals produce DRAW. Isolated from production RNG, wallets, and real bets.";

/**
 * Pure simulation outcome resolver.
 * - Lower virtual-point total wins.
 * - Equal totals produce DRAW.
 */
export function resolveSimWinner(headTotal, tailTotal) {
  const head = Number(headTotal) || 0;
  const tail = Number(tailTotal) || 0;
  if (head < tail) return "HEAD";
  if (tail < head) return "TAIL";
  return "DRAW";
}

function formatQaRoundId(dateMs, lastId = "") {
  const d = new Date(dateMs);
  const pad = (n) => String(n).padStart(2, "0");
  const candidate =
    "QA821" +
    String(d.getUTCFullYear()).slice(-2) +
    pad(d.getUTCMonth() + 1) +
    pad(d.getUTCDate()) +
    pad(d.getUTCHours()) +
    pad(d.getUTCMinutes()) +
    pad(d.getUTCSeconds());

  if (lastId && candidate <= String(lastId)) {
    const m = String(lastId).match(/^QA(\d+)$/);
    if (m) {
      return `QA${(BigInt(m[1]) + 1n).toString()}`;
    }
  }
  return candidate;
}

export class HeadTailsQaSimService {
  constructor({ nowFn = () => Date.now(), autoStart = false } = {}) {
    this.nowFn = nowFn;
    this.history = [];
    this.settledRoundIds = new Set();
    this.lastRoundId = "";
    this.currentRound = null;
    this.timer = null;
    this.running = false;

    this._createNewRound(this.nowFn());
    if (autoStart) {
      this.start();
    }
  }

  _createNewRound(now) {
    const roundId = formatQaRoundId(now, this.lastRoundId);
    this.lastRoundId = roundId;
    this.currentRound = {
      roundId,
      gameId: QA_GAME_ID,
      phase: "BETTING",
      roundStartedAt: now,
      bettingEndsAt: now + BETTING_DURATION_MS,
      flipStartedAt: null,
      flipEndsAt: null,
      settlementBufferEndsAt: null,
      resultEndsAt: null,
      entries: [],
      totals: {
        HEAD: 0,
        TAIL: 0,
      },
      winner: null,
      settled: false,
      settledAt: null,
    };
  }

  start() {
    if (this.running) return this.getState();
    this.running = true;
    this.timer = setInterval(() => this.tick(this.nowFn()), 150);
    if (this.timer.unref) this.timer.unref();
    return this.getState();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
  }

  startNewRound() {
    const now = this.nowFn();
    this._createNewRound(now);
    return this.getState();
  }

  reset() {
    this.history = [];
    this.settledRoundIds.clear();
    this.lastRoundId = "";
    this._createNewRound(this.nowFn());
    return this.getState();
  }

  /**
   * Add a synthetic virtual-points entry for HEAD or TAIL.
   * Allowed ONLY during BETTING phase.
   */
  addEntry({ side, points, label = "QA_VIRTUAL" } = {}) {
    const now = this.nowFn();
    this.tick(now);

    const r = this.currentRound;
    if (!r || r.phase !== "BETTING") {
      return {
        success: false,
        error: "Simulation entries are only accepted during the BETTING phase.",
        phase: r?.phase || "IDLE",
      };
    }

    const normalizedSide = String(side || "").trim().toUpperCase();
    const mappedSide =
      normalizedSide === "HEAD" || normalizedSide === "HEADS" || normalizedSide === "H"
        ? "HEAD"
        : normalizedSide === "TAIL" || normalizedSide === "TAILS" || normalizedSide === "T"
          ? "TAIL"
          : "";

    if (!mappedSide) {
      return {
        success: false,
        error: "Invalid side. Must be HEAD or TAIL.",
      };
    }

    const numericPoints = Number(points);
    if (!Number.isFinite(numericPoints) || numericPoints <= 0) {
      return {
        success: false,
        error: "Invalid virtual points. Must be a positive finite number.",
      };
    }

    const roundedPoints = Math.round(numericPoints * 100) / 100;
    const entry = {
      id: crypto.randomUUID(),
      roundId: r.roundId,
      side: mappedSide,
      points: roundedPoints,
      label: String(label || "QA_VIRTUAL").slice(0, 40),
      createdAt: now,
    };

    r.entries.push(entry);
    r.totals[mappedSide] = Math.round((r.totals[mappedSide] + roundedPoints) * 100) / 100;

    return {
      success: true,
      entry,
      totals: { ...r.totals },
      roundId: r.roundId,
    };
  }

  /**
   * Settle a round exactly once (strict duplicate-settlement guard).
   */
  settleCurrentRound(now = this.nowFn()) {
    const r = this.currentRound;
    if (!r) {
      return { settled: false, reason: "no_active_round" };
    }

    if (r.settled || this.settledRoundIds.has(r.roundId)) {
      return {
        settled: false,
        reason: "already_settled",
        roundId: r.roundId,
        winner: r.winner,
      };
    }

    const winner = resolveSimWinner(r.totals.HEAD, r.totals.TAIL);
    r.winner = winner;
    r.settled = true;
    r.settledAt = now;
    this.settledRoundIds.add(r.roundId);

    const record = {
      roundId: r.roundId,
      gameId: QA_GAME_ID,
      mode: "DEV_QA_SIMULATION",
      virtualOnly: true,
      totals: { ...r.totals },
      entryCount: r.entries.length,
      winner,
      result: winner,
      rule: SIMULATION_RULE_TEXT,
      settledAt: now,
      declaredAt: new Date(now).toISOString(),
    };

    this.history = [
      record,
      ...this.history.filter((item) => item.roundId !== r.roundId),
    ].slice(0, MAX_HISTORY);

    return { settled: true, record };
  }

  /**
   * Advance phase strictly according to preserved 20s -> 2s -> 1s -> 3s = 26s schedule.
   */
  tick(now = this.nowFn()) {
    const r = this.currentRound;
    if (!r) {
      this._createNewRound(now);
      return this.currentRound.phase;
    }

    if (r.phase === "BETTING" && now >= r.bettingEndsAt) {
      r.phase = "FLIPPING";
      r.flipStartedAt = r.bettingEndsAt;
      r.flipEndsAt = r.bettingEndsAt + FLIP_DURATION_MS;
      // Lock projected outcome at betting close (not added to history until RESULT_DECLARED)
      r.winner = resolveSimWinner(r.totals.HEAD, r.totals.TAIL);
    }

    if (r.phase === "FLIPPING" && now >= r.flipEndsAt) {
      r.phase = "SETTLING";
      r.settlementBufferEndsAt = r.flipEndsAt + SETTLEMENT_BUFFER_MS;
    }

    if (r.phase === "SETTLING" && now >= r.settlementBufferEndsAt) {
      r.phase = "RESULT_DECLARED";
      r.resultEndsAt = r.settlementBufferEndsAt + RESULT_DISPLAY_MS;
      this.settleCurrentRound(r.settlementBufferEndsAt);
    }

    if (r.phase === "RESULT_DECLARED" && now >= r.resultEndsAt) {
      this._createNewRound(now);
    }

    return this.currentRound.phase;
  }

  /**
   * Manual QA helper: close the current phase immediately (respecting duplicate-settlement guard).
   */
  advancePhase() {
    const now = this.nowFn();
    const r = this.currentRound;
    if (!r) {
      this._createNewRound(now);
      return this.getState();
    }

    if (r.phase === "BETTING") {
      r.bettingEndsAt = now;
      r.phase = "FLIPPING";
      r.flipStartedAt = now;
      r.flipEndsAt = now + FLIP_DURATION_MS;
      r.winner = resolveSimWinner(r.totals.HEAD, r.totals.TAIL);
    } else if (r.phase === "FLIPPING") {
      r.flipEndsAt = now;
      r.phase = "SETTLING";
      r.settlementBufferEndsAt = now + SETTLEMENT_BUFFER_MS;
    } else if (r.phase === "SETTLING") {
      r.settlementBufferEndsAt = now;
      r.phase = "RESULT_DECLARED";
      r.resultEndsAt = now + RESULT_DISPLAY_MS;
      this.settleCurrentRound(now);
    } else if (r.phase === "RESULT_DECLARED") {
      r.resultEndsAt = now;
      this._createNewRound(now);
    }

    return this.getState();
  }

  getHistory(limit = MAX_HISTORY) {
    const safeLimit = Math.max(1, Math.min(MAX_HISTORY, Number(limit) || MAX_HISTORY));
    return this.history.slice(0, safeLimit);
  }

  getState() {
    const now = this.nowFn();
    this.tick(now);
    const r = this.currentRound;

    const remainingBettingSec =
      r.phase === "BETTING"
        ? Math.min(20, Math.max(0, Math.ceil((r.bettingEndsAt - now) / 1000)))
        : 0;

    return {
      mode: "DEV_QA_SIMULATION",
      virtualOnly: true,
      realMoney: false,
      gameId: QA_GAME_ID,
      eventName: QA_EVENT_NAME,
      rule: SIMULATION_RULE_TEXT,
      timing: {
        bettingSec: BETTING_DURATION_MS / 1000,
        flipSec: FLIP_DURATION_MS / 1000,
        settlementBufferSec: SETTLEMENT_BUFFER_MS / 1000,
        resultDisplaySec: RESULT_DISPLAY_MS / 1000,
        totalCycleSec: TOTAL_CYCLE_MS / 1000,
      },
      roundId: r.roundId,
      phase: r.phase,
      status: r.phase === "BETTING" ? "ONLINE" : "SUSPEND",
      bettingSec: remainingBettingSec,
      leftSec: remainingBettingSec > 0 ? remainingBettingSec + 25 : 0,
      seconds: remainingBettingSec,
      autoTime: 45,
      entries: r.entries,
      totals: { ...r.totals },
      winner: r.phase === "BETTING" ? null : r.winner,
      settled: r.settled,
      serverTime: now,
      bettingEndsAt: r.bettingEndsAt,
      flipStartedAt: r.flipStartedAt,
      flipEndsAt: r.flipEndsAt,
      settlementBufferEndsAt: r.settlementBufferEndsAt,
      resultEndsAt: r.resultEndsAt,
      recentResults: this.getHistory(),
    };
  }
}

export const headTailsQaSim = new HeadTailsQaSimService({ autoStart: false });
export default headTailsQaSim;
