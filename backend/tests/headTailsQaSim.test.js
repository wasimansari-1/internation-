import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import http from "node:http";
import {
  HeadTailsQaSimService,
  resolveSimWinner,
  BETTING_DURATION_MS,
  FLIP_DURATION_MS,
  SETTLEMENT_BUFFER_MS,
  RESULT_DISPLAY_MS,
  TOTAL_CYCLE_MS,
  MAX_HISTORY,
  QA_GAME_ID,
  SIMULATION_RULE_TEXT,
} from "../services/headTailsQaSimService.js";
import headTailsQaSimRouter from "../routes/headTailsQaSimRoutes.js";

function createDeterministicSim(startMs = Date.UTC(2026, 11, 20, 0, 0, 0)) {
  let clock = startMs;
  const sim = new HeadTailsQaSimService({
    nowFn: () => clock,
    autoStart: false,
  });
  const advanceMs = (ms) => {
    clock += ms;
    sim.tick(clock);
  };
  return { sim, advanceMs, getClock: () => clock };
}

test("Rule banner and game metadata are present before simulation starts", () => {
  const { sim } = createDeterministicSim();
  const state = sim.getState();

  assert.equal(state.gameId, QA_GAME_ID);
  assert.equal(state.mode, "DEV_QA_SIMULATION");
  assert.equal(state.virtualOnly, true);
  assert.equal(state.realMoney, false);
  assert.equal(state.phase, "BETTING");
  assert.equal(state.winner, null);
  assert.equal(state.rule, SIMULATION_RULE_TEXT);
  assert.match(state.rule, /lower total virtual points/i);
  assert.match(state.rule, /DRAW/i);
});

test("Timing constants strictly preserve 20s + 2s + 1s + 3s = 26s", () => {
  assert.equal(BETTING_DURATION_MS, 20_000);
  assert.equal(FLIP_DURATION_MS, 2_000);
  assert.equal(SETTLEMENT_BUFFER_MS, 1_000);
  assert.equal(RESULT_DISPLAY_MS, 3_000);
  assert.equal(TOTAL_CYCLE_MS, 26_000);

  const { sim, advanceMs } = createDeterministicSim();
  const initialRoundId = sim.getState().roundId;

  // Still betting at 19.9s
  advanceMs(19_900);
  assert.equal(sim.getState().phase, "BETTING");

  // Enters FLIPPING at 20.0s
  advanceMs(100);
  assert.equal(sim.getState().phase, "FLIPPING");

  // Still flipping at 21.9s
  advanceMs(1_900);
  assert.equal(sim.getState().phase, "FLIPPING");

  // Enters SETTLING buffer at 22.0s
  advanceMs(100);
  assert.equal(sim.getState().phase, "SETTLING");
  assert.equal(sim.getState().settled, false);

  // Enters RESULT_DECLARED at 23.0s
  advanceMs(1_000);
  assert.equal(sim.getState().phase, "RESULT_DECLARED");
  assert.equal(sim.getState().settled, true);

  // Starts next round at 26.0s
  advanceMs(3_000);
  assert.equal(sim.getState().phase, "BETTING");
  assert.notEqual(sim.getState().roundId, initialRoundId);
});

test("Pure resolver covers required test cases", () => {
  assert.equal(resolveSimWinner(1000, 500), "TAIL");
  assert.equal(resolveSimWinner(500, 1000), "HEAD");
  assert.equal(resolveSimWinner(500, 500), "DRAW");
  assert.equal(resolveSimWinner(0, 0), "DRAW");
});

test("Scenario: HEAD 1000, TAIL 500 => TAIL", () => {
  const { sim, advanceMs } = createDeterministicSim();
  assert.equal(sim.addEntry({ side: "HEAD", points: 1000 }).success, true);
  assert.equal(sim.addEntry({ side: "TAIL", points: 500 }).success, true);

  advanceMs(BETTING_DURATION_MS + FLIP_DURATION_MS + SETTLEMENT_BUFFER_MS);
  const state = sim.getState();

  assert.equal(state.phase, "RESULT_DECLARED");
  assert.equal(state.totals.HEAD, 1000);
  assert.equal(state.totals.TAIL, 500);
  assert.equal(state.winner, "TAIL");
  assert.equal(state.recentResults[0].winner, "TAIL");
});

test("Scenario: HEAD 500, TAIL 1000 => HEAD", () => {
  const { sim, advanceMs } = createDeterministicSim();
  assert.equal(sim.addEntry({ side: "HEAD", points: 500 }).success, true);
  assert.equal(sim.addEntry({ side: "TAIL", points: 1000 }).success, true);

  advanceMs(BETTING_DURATION_MS + FLIP_DURATION_MS + SETTLEMENT_BUFFER_MS);
  const state = sim.getState();

  assert.equal(state.winner, "HEAD");
  assert.equal(state.recentResults[0].winner, "HEAD");
});

test("Scenario: HEAD 500, TAIL 500 => DRAW", () => {
  const { sim, advanceMs } = createDeterministicSim();
  assert.equal(sim.addEntry({ side: "HEAD", points: 500 }).success, true);
  assert.equal(sim.addEntry({ side: "TAIL", points: 500 }).success, true);

  advanceMs(BETTING_DURATION_MS + FLIP_DURATION_MS + SETTLEMENT_BUFFER_MS);
  const state = sim.getState();

  assert.equal(state.winner, "DRAW");
  assert.equal(state.recentResults[0].winner, "DRAW");
});

test("Multiple simulated entries aggregate accurately per side", () => {
  const { sim, advanceMs } = createDeterministicSim();
  sim.addEntry({ side: "HEAD", points: 400 });
  sim.addEntry({ side: "HEAD", points: 600 });
  sim.addEntry({ side: "TAIL", points: 200 });
  sim.addEntry({ side: "TAIL", points: 300 });

  assert.equal(sim.getState().totals.HEAD, 1000);
  assert.equal(sim.getState().totals.TAIL, 500);
  assert.equal(sim.getState().entries.length, 4);

  advanceMs(TOTAL_CYCLE_MS - RESULT_DISPLAY_MS);
  assert.equal(sim.getState().winner, "TAIL");
});

test("Invalid entries and entries outside BETTING are rejected", () => {
  const { sim, advanceMs } = createDeterministicSim();

  assert.equal(sim.addEntry({ side: "MIDDLE", points: 100 }).success, false);
  assert.equal(sim.addEntry({ side: "HEAD", points: 0 }).success, false);
  assert.equal(sim.addEntry({ side: "TAIL", points: -50 }).success, false);
  assert.equal(sim.addEntry({ side: "HEAD", points: Number.NaN }).success, false);

  advanceMs(BETTING_DURATION_MS);
  assert.equal(sim.getState().phase, "FLIPPING");
  assert.equal(sim.addEntry({ side: "HEAD", points: 100 }).success, false);
});

test("Prevents duplicate settlement for the same roundId", () => {
  const { sim, advanceMs } = createDeterministicSim();
  sim.addEntry({ side: "HEAD", points: 1000 });
  sim.addEntry({ side: "TAIL", points: 500 });

  advanceMs(BETTING_DURATION_MS + FLIP_DURATION_MS + SETTLEMENT_BUFFER_MS);
  const firstHistoryLen = sim.getHistory().length;
  const rId = sim.getState().roundId;

  // Attempt to settle same round again directly
  const dupAttempt = sim.settleCurrentRound();
  assert.equal(dupAttempt.settled, false);
  assert.equal(dupAttempt.reason, "already_settled");
  assert.equal(dupAttempt.roundId, rId);
  assert.equal(sim.getHistory().length, firstHistoryLen);
});

test("Maintains unique roundIds and strictly last 10 simulation results", () => {
  const { sim, advanceMs } = createDeterministicSim();
  const seenIds = [];

  for (let i = 0; i < 12; i++) {
    const rId = sim.getState().roundId;
    seenIds.push(rId);

    if (i % 3 === 0) {
      sim.addEntry({ side: "HEAD", points: 1000 });
      sim.addEntry({ side: "TAIL", points: 500 });
    } else if (i % 3 === 1) {
      sim.addEntry({ side: "HEAD", points: 500 });
      sim.addEntry({ side: "TAIL", points: 1000 });
    } else {
      sim.addEntry({ side: "HEAD", points: 500 });
      sim.addEntry({ side: "TAIL", points: 500 });
    }

    advanceMs(TOTAL_CYCLE_MS);
  }

  assert.equal(new Set(seenIds).size, 12);

  const history = sim.getHistory();
  assert.equal(history.length, MAX_HISTORY);
  assert.equal(history[0].roundId, seenIds[11]); // newest first
  assert.equal(history.some((h) => h.roundId === seenIds[0]), false);
  assert.equal(history.some((h) => h.roundId === seenIds[1]), false);
});

test("QA API router blocks all requests with 403 when NODE_ENV=production", async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";

  const app = express();
  app.use(express.json());
  app.use("/api/qa/headtails-sim", headTailsQaSimRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/qa/headtails-sim/state`);
    assert.equal(res.status, 403);
    const json = await res.json();
    assert.equal(json.success, false);
  } finally {
    process.env.NODE_ENV = prevEnv;
    await new Promise((resolve) => server.close(resolve));
  }
});

test("QA API router serves virtual-points simulation in development", async () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "test";

  const app = express();
  app.use(express.json());
  app.use("/api/qa/headtails-sim", headTailsQaSimRouter);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const base = `http://127.0.0.1:${port}/api/qa/headtails-sim`;

    let res = await fetch(`${base}/reset`, { method: "POST" });
    assert.equal(res.status, 200);

    res = await fetch(`${base}/entry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ side: "HEAD", points: 1000 }),
    });
    assert.equal(res.status, 201);

    res = await fetch(`${base}/entry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ side: "TAIL", points: 500 }),
    });
    assert.equal(res.status, 201);

    // Advance BETTING -> FLIPPING -> SETTLING -> RESULT_DECLARED
    await fetch(`${base}/advance`, { method: "POST" });
    await fetch(`${base}/advance`, { method: "POST" });
    res = await fetch(`${base}/advance`, { method: "POST" });
    const json = await res.json();

    assert.equal(json.success, true);
    assert.equal(json.data.phase, "RESULT_DECLARED");
    assert.equal(json.data.winner, "TAIL");
    assert.equal(json.data.virtualOnly, true);
    assert.equal(json.data.realMoney, false);
    assert.equal(json.data.recentResults[0].winner, "TAIL");

    const { headTailsQaSim } = await import("../services/headTailsQaSimService.js");
    headTailsQaSim.stop();
  } finally {
    process.env.NODE_ENV = prevEnv;
    await new Promise((resolve) => server.close(resolve));
  }
});
