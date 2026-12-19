import express from "express";
import { headTailsQaSim } from "../services/headTailsQaSimService.js";

const router = express.Router();

// Hard isolation guard: QA simulation API is strictly disabled in production
router.use((req, res, next) => {
  if (process.env.NODE_ENV === "production") {
    return res.status(403).json({
      success: false,
      error: "DEV QA simulation API is disabled in production.",
    });
  }
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  next();
});

// Lazily start the background QA cycle ticker when first accessed in dev/QA
const ensureStarted = () => {
  if (!headTailsQaSim.running) {
    headTailsQaSim.start();
  }
};

router.get("/state", (req, res) => {
  ensureStarted();
  return res.json({ success: true, data: headTailsQaSim.getState() });
});

router.get("/results", (req, res) => {
  ensureStarted();
  const limit = req.query.limit ? Number(req.query.limit) : 10;
  return res.json({
    success: true,
    mode: "DEV_QA_SIMULATION",
    virtualOnly: true,
    data: headTailsQaSim.getHistory(limit),
  });
});

router.post("/entry", (req, res) => {
  ensureStarted();
  const { side, points, label } = req.body || {};
  const result = headTailsQaSim.addEntry({ side, points, label });
  if (!result.success) {
    return res.status(400).json(result);
  }
  return res.status(201).json({
    ...result,
    state: headTailsQaSim.getState(),
  });
});

router.post("/start", (req, res) => {
  ensureStarted();
  const state = headTailsQaSim.startNewRound();
  return res.json({ success: true, data: state });
});

router.post("/advance", (req, res) => {
  ensureStarted();
  const state = headTailsQaSim.advancePhase();
  return res.json({ success: true, data: state });
});

router.post("/reset", (req, res) => {
  ensureStarted();
  const state = headTailsQaSim.reset();
  return res.json({ success: true, data: state });
});

export default router;
