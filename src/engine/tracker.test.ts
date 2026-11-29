import test from "node:test";
import assert from "node:assert/strict";
import {
  createInitialGimbalState,
  DEFAULT_GIMBAL_CONFIG,
  getViewportRect,
  sensorToViewport,
  stepGimbal,
  viewportToSensor,
} from "./gimbalPhysics";
import {
  addReferenceViewToTracker,
  applyUserCorrection,
  blacklistCurrentTarget,
  clearNegativeBank,
  createReferenceViewFromFrame,
  fitBoxAroundPoint,
  initTrackerOnBox,
  insertNegativeEntry,
  isInsideHudEdgeZone,
  MAX_MEMORY_VIEWS,
  MAX_NEGATIVE_VIEWS,
  memorizeCurrentView,
  MIN_SCALE_RATIO,
  removeNegativeFromTracker,
  removeReferenceViewFromTracker,
  resetLearnedViews,
  stepTracker,
  type FrameBuffer,
} from "./trackerCore";
import {
  createInitialMouseControllerState,
  DEFAULT_HOTKEY_BINDINGS,
  DEFAULT_MOUSE_BRIDGE_CONFIG,
  generateLocalBridgeScript,
  isLocalhostBridgeUrl,
  stepMouseController,
} from "./mouseBridge";
import {
  appendSessionMetadataEvent,
  computeSessionSummary,
  createTrackingSession,
  exportSessionToCsv,
  exportSessionToJson,
  filterSamplesByWindow,
  ingestTelemetrySnapshot,
  resolveTrackingBoxVisualState,
} from "./trackingLog";
import {
  archiveSessionInStore,
  createInitialProfileStore,
  createNewProfileInStore,
  deleteProfileFromStore,
  exportProfileBundleJson,
  extractProfileKnowledge,
  getActiveProfile,
  importProfileBundleJson,
  saveActiveProfileInStore,
  savedSessionToTrackingState,
} from "./profileStore";
import type { TelemetrySnapshot } from "../types/tracking";

interface SyntheticObject {
  x: number;
  y: number;
  w: number;
  h: number;
  color: [number, number, number];
  stripe?: "horizontal" | "vertical" | "none";
}

/**
 * Helper to synthesize an RGBA frame containing zero or more distinct objects
 * over a dark textured background for deterministic CV & Re-ID unit tests.
 */
function makeSyntheticFrameMulti(
  width: number,
  height: number,
  objects: SyntheticObject[]
): FrameBuffer {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const grid = ((x >> 4) + (y >> 4)) % 2 === 0 ? 30 : 38;
      data[idx] = grid;
      data[idx + 1] = grid + 14;
      data[idx + 2] = grid + 8;
      data[idx + 3] = 255;
    }
  }

  for (const obj of objects) {
    const x0 = Math.max(0, Math.floor(obj.x * width));
    const y0 = Math.max(0, Math.floor(obj.y * height));
    const x1 = Math.min(width, Math.ceil((obj.x + obj.w) * width));
    const y1 = Math.min(height, Math.ceil((obj.y + obj.h) * height));
    const midX = (x0 + x1) * 0.5;
    const midY = (y0 + y1) * 0.5;

    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const idx = (y * width + x) * 4;
        const isStripe =
          (obj.stripe === "horizontal" && Math.abs(y - midY) < 1.5) ||
          (obj.stripe === "vertical" && Math.abs(x - midX) < 1.5);
        data[idx] = isStripe ? 250 : obj.color[0];
        data[idx + 1] = isStripe ? 245 : obj.color[1];
        data[idx + 2] = isStripe ? 245 : obj.color[2];
        data[idx + 3] = 255;
      }
    }
  }

  return { width, height, data };
}

test("gimbal viewport smoothly converges to track a moving target inside sensor bounds", () => {
  let state = createInitialGimbalState(1.0);
  const config = {
    ...DEFAULT_GIMBAL_CONFIG,
    mode: "activeTrack" as const,
    autoZoom: false,
    manualZoom: 2.0,
    deadzone: 0.01,
    leadLookAhead: 0,
  };

  for (let i = 0; i < 90; i++) {
    state = stepGimbal(
      state,
      {
        active: true,
        box: { x: 0.68, y: 0.26, w: 0.08, h: 0.08 },
        vx: 0,
        vy: 0,
        confidence: 0.95,
      },
      config,
      1 / 60
    );
  }

  assert.ok(Math.abs(state.cx - 0.72) < 0.03, `Expected cx near 0.72, got ${state.cx}`);
  assert.ok(Math.abs(state.cy - 0.30) < 0.03, `Expected cy near 0.30, got ${state.cy}`);
  assert.ok(state.zoom > 1.85, `Expected zoom near 2.0, got ${state.zoom}`);

  const rect = getViewportRect(state);
  assert.ok(rect.x >= 0 && rect.y >= 0);
  assert.ok(rect.x + rect.w <= 1.0001 && rect.y + rect.h <= 1.0001);
});

test("gimbal deadzone holds camera steady for tiny sub-deadzone jitters", () => {
  const initial = createInitialGimbalState(2.0);
  const config = {
    ...DEFAULT_GIMBAL_CONFIG,
    deadzone: 0.05,
    autoZoom: false,
    manualZoom: 2.0,
    leadLookAhead: 0,
  };

  const next = stepGimbal(
    initial,
    {
      active: true,
      box: { x: 0.47, y: 0.47, w: 0.08, h: 0.08 },
      vx: 0,
      vy: 0,
      confidence: 0.95,
    },
    config,
    1 / 60
  );

  assert.equal(next.cx, initial.cx);
  assert.equal(next.cy, initial.cy);
});

test("sensorToViewport and viewportToSensor are exact mathematical inverses", () => {
  const state = {
    ...createInitialGimbalState(2.2),
    cx: 0.62,
    cy: 0.38,
    zoom: 2.2,
  };
  const sx = 0.71;
  const sy = 0.44;
  const vp = sensorToViewport(sx, sy, state);
  const back = viewportToSensor(vp.x, vp.y, state);
  assert.ok(Math.abs(back.x - sx) < 1e-6);
  assert.ok(Math.abs(back.y - sy) < 1e-6);
});

test("rule-of-thirds left framing positions target near x=1/3 of viewport", () => {
  let state = createInitialGimbalState(2.0);
  const config = {
    ...DEFAULT_GIMBAL_CONFIG,
    framing: "thirdsLeft" as const,
    deadzone: 0,
    autoZoom: false,
    manualZoom: 2.0,
    leadLookAhead: 0,
  };
  const targetBox = { x: 0.46, y: 0.46, w: 0.08, h: 0.08 };
  for (let i = 0; i < 120; i++) {
    state = stepGimbal(
      state,
      { active: true, box: targetBox, vx: 0, vy: 0, confidence: 1 },
      config,
      1 / 60
    );
  }
  const projected = sensorToViewport(0.5, 0.5, state);
  assert.ok(
    Math.abs(projected.x - 1 / 3) < 0.03,
    `Expected subject at ~0.333 viewport X, got ${projected.x}`
  );
});

test("visual tracker follows a moving target and learns multi-angle aspects when direction changes", () => {
  const w = 160;
  const h = 90;
  const startRect = { x: 0.2, y: 0.4, w: 0.1, h: 0.12 };
  const red: [number, number, number] = [235, 38, 68];

  const frame0 = makeSyntheticFrameMulti(w, h, [
    { ...startRect, color: red, stripe: "horizontal" },
  ]);
  let tracker = initTrackerOnBox(frame0, startRect, "Auto Rossa");
  assert.equal(tracker.status, "locked");
  assert.equal(tracker.memoryBank.length, 1);
  assert.equal(tracker.memoryBank[0].isAnchor, true);

  // Move right for 12 frames (establishes initial heading)
  let curX = startRect.x;
  let curY = startRect.y;
  for (let i = 0; i < 12; i++) {
    curX += 0.018;
    const f = makeSyntheticFrameMulti(w, h, [
      { x: curX, y: curY, w: startRect.w, h: startRect.h, color: red, stripe: "horizontal" },
    ]);
    tracker = stepTracker(tracker, f, 1 / 30);
  }

  // Turn 90° downward (side profile change with vertical stripe) for 14 frames
  for (let i = 0; i < 14; i++) {
    curY += 0.016;
    const f = makeSyntheticFrameMulti(w, h, [
      { x: curX, y: curY, w: startRect.w, h: startRect.h, color: red, stripe: "vertical" },
    ]);
    tracker = stepTracker(tracker, f, 1 / 30);
  }

  assert.equal(tracker.status, "locked");
  assert.ok(
    tracker.memoryBank.length >= 2,
    `Expected tracker to memorize at least 2 multi-view aspects, got ${tracker.memoryBank.length}`
  );
  // Slot 0 Anchor must remain immutable
  assert.equal(tracker.memoryBank[0].isAnchor, true);
  assert.equal(tracker.memoryBank[0].poseLabel, "Iniziale");
});

test("anti-impostor gate refuses to jump onto a different subject during occlusion and re-acquires true subject across the frame", () => {
  const w = 160;
  const h = 90;
  const rect = { x: 0.25, y: 0.4, w: 0.1, h: 0.12 };
  const red: [number, number, number] = [235, 38, 68];
  const yellowImpostor: [number, number, number] = [245, 205, 25];

  const frame0 = makeSyntheticFrameMulti(w, h, [
    { ...rect, color: red, stripe: "horizontal" },
  ]);
  let tracker = initTrackerOnBox(frame0, rect, "Auto Rossa");

  // Also explicitly memorize a side/rotated view of the same red subject
  const rotatedFrame = makeSyntheticFrameMulti(w, h, [
    { ...rect, color: red, stripe: "vertical" },
  ]);
  tracker = memorizeCurrentView(tracker, rotatedFrame, "Lato Dx");
  assert.equal(tracker.memoryBank.length, 2);

  // Target disappears for 2 seconds while a bright yellow impostor sits right where the red target was!
  const occludedWithImpostor = makeSyntheticFrameMulti(w, h, [
    { ...rect, color: yellowImpostor, stripe: "horizontal" },
  ]);
  for (let i = 0; i < 40; i++) {
    tracker = stepTracker(tracker, occludedWithImpostor, 0.05);
  }

  // Must NOT have jumped onto the yellow impostor!
  assert.notEqual(
    tracker.status,
    "locked",
    "Tracker falsely locked onto a different colored impostor during occlusion"
  );
  assert.equal(tracker.status, "lost");

  // Now the TRUE red subject reappears on the OPPOSITE side of the frame in its memorized side view,
  // while the yellow impostor is still at the old spot!
  const reappearedFrame = makeSyntheticFrameMulti(w, h, [
    { ...rect, color: yellowImpostor, stripe: "horizontal" },
    { x: 0.72, y: 0.55, w: rect.w, h: rect.h, color: red, stripe: "vertical" },
  ]);

  // Global Re-ID scan + 2-frame confirmation should re-acquire the true red target!
  for (let i = 0; i < 8; i++) {
    tracker = stepTracker(tracker, reappearedFrame, 1 / 30);
  }

  assert.equal(tracker.status, "locked");
  const actualCx = tracker.box.x + tracker.box.w * 0.5;
  const actualCy = tracker.box.y + tracker.box.h * 0.5;
  assert.ok(
    Math.abs(actualCx - 0.77) < 0.05 && Math.abs(actualCy - 0.61) < 0.05,
    `Expected re-lock on true red target at (0.77, 0.61), got (${actualCx.toFixed(2)}, ${actualCy.toFixed(2)})`
  );

  // Resetting learned views preserves immutable anchor
  const reset = resetLearnedViews(tracker);
  assert.equal(reset.memoryBank.length, 1);
  assert.equal(reset.memoryBank[0].isAnchor, true);
});

test("fitBoxAroundPoint encloses clicked target cleanly", () => {
  const frame = makeSyntheticFrameMulti(160, 90, [
    { x: 0.4, y: 0.35, w: 0.1, h: 0.12, color: [235, 38, 68] },
  ]);
  const fitted = fitBoxAroundPoint(frame, 0.45, 0.41);
  assert.ok(fitted.x <= 0.42 && fitted.x + fitted.w >= 0.48);
  assert.ok(fitted.y <= 0.37 && fitted.y + fitted.h >= 0.45);
});

test("v3 ZNCC tracker remains locked through a 35% shadow/brightness drop", () => {
  const w = 160;
  const h = 90;
  const rect = { x: 0.3, y: 0.4, w: 0.1, h: 0.12 };
  const brightRed: [number, number, number] = [235, 42, 68];
  const shadowRed: [number, number, number] = [152, 27, 44]; // ~35% darker in shadow

  const frame0 = makeSyntheticFrameMulti(w, h, [
    { ...rect, color: brightRed, stripe: "horizontal" },
  ]);
  let tracker = initTrackerOnBox(frame0, rect, "Soggetto");

  let curX = rect.x;
  for (let i = 0; i < 10; i++) {
    curX += 0.014;
    const f = makeSyntheticFrameMulti(w, h, [
      { x: curX, y: rect.y, w: rect.w, h: rect.h, color: shadowRed, stripe: "horizontal" },
    ]);
    tracker = stepTracker(tracker, f, 1 / 30);
  }

  assert.equal(tracker.status, "locked");
  const expectedCx = curX + rect.w * 0.5;
  const actualCx = tracker.box.x + tracker.box.w * 0.5;
  assert.ok(
    Math.abs(actualCx - expectedCx) < 0.035,
    `Expected tracker near ${expectedCx.toFixed(3)} in shadow, got ${actualCx.toFixed(3)}`
  );
});

test("v3 tracker adapts bounding box scale when subject grows approaching the camera", () => {
  const w = 160;
  const h = 90;
  const startRect = { x: 0.42, y: 0.4, w: 0.09, h: 0.11 };
  const red: [number, number, number] = [235, 38, 68];

  const frame0 = makeSyntheticFrameMulti(w, h, [
    { ...startRect, color: red, stripe: "horizontal" },
  ]);
  let tracker = initTrackerOnBox(frame0, startRect, "Approaching");

  for (let i = 1; i <= 24; i++) {
    const grow = 1 + (i / 24) * 0.38;
    const nw = startRect.w * grow;
    const nh = startRect.h * grow;
    const nx = 0.465 - nw * 0.5;
    const ny = 0.455 - nh * 0.5;
    const f = makeSyntheticFrameMulti(w, h, [
      { x: nx, y: ny, w: nw, h: nh, color: red, stripe: "horizontal" },
    ]);
    tracker = stepTracker(tracker, f, 1 / 30);
  }

  assert.equal(tracker.status, "locked");
  assert.ok(
    tracker.scaleRatio > 1.08,
    `Expected scaleRatio to grow above 1.08, got ${tracker.scaleRatio}`
  );
});

test("v3 tracker handles abrupt direction reversal (game strafe) with tight lock", () => {
  const w = 160;
  const h = 90;
  const rect = { x: 0.25, y: 0.42, w: 0.1, h: 0.12 };
  const red: [number, number, number] = [235, 38, 68];

  let tracker = initTrackerOnBox(
    makeSyntheticFrameMulti(w, h, [{ ...rect, color: red, stripe: "vertical" }]),
    rect,
    "Player"
  );

  // Strafe right rapidly
  let curX = rect.x;
  for (let i = 0; i < 10; i++) {
    curX += 0.024;
    tracker = stepTracker(
      tracker,
      makeSyntheticFrameMulti(w, h, [{ x: curX, y: rect.y, w: rect.w, h: rect.h, color: red, stripe: "vertical" }]),
      1 / 30
    );
  }
  // Instantly reverse and strafe left!
  for (let i = 0; i < 10; i++) {
    curX -= 0.024;
    tracker = stepTracker(
      tracker,
      makeSyntheticFrameMulti(w, h, [{ x: curX, y: rect.y, w: rect.w, h: rect.h, color: red, stripe: "vertical" }]),
      1 / 30
    );
  }

  assert.equal(tracker.status, "locked");
  const expectedCx = curX + rect.w * 0.5;
  const actualCx = tracker.box.x + tracker.box.w * 0.5;
  assert.ok(
    Math.abs(actualCx - expectedCx) < 0.03,
    `Expected tight strafe lock near ${expectedCx.toFixed(3)}, got ${actualCx.toFixed(3)}`
  );
});

test("mouseBridge enforces calm zone, movement threshold, hand-override safety stop, and localhost URLs", () => {
  assert.equal(isLocalhostBridgeUrl("http://127.0.0.1:8765"), true);
  assert.equal(isLocalhostBridgeUrl("http://localhost:8765"), true);
  assert.equal(isLocalhostBridgeUrl("http://evil.example.com:8765"), false);
  assert.equal(isLocalhostBridgeUrl("ws://127.0.0.1:8765"), false);

  const cfg = {
    ...DEFAULT_MOUSE_BRIDGE_CONFIG,
    armed: true,
    deadzonePx: 16,
    minMotionPx: 6,
    antiWobble: 0.65,
    maxStepPx: 22,
    sensitivity: 0.85,
    smoothing: 0.35,
    minConfidence: 0.65,
  };

  let state = createInitialMouseControllerState();

  // Micro-jitter inside calm zone (< minMotionPx) must NOT engage mouse
  for (let i = 0; i < 6; i++) {
    const jitterX = 0.5 + (i % 2 === 0 ? 0.001 : -0.001); // ~2 px
    const res = stepMouseController(
      {
        status: "locked",
        sourceX: jitterX,
        sourceY: 0.501,
        boxW: 0.1,
        boxH: 0.1,
        confidence: 0.92,
        peakMargin: 0.25,
        timestamp: 1000 + i * 33,
      },
      state,
      cfg,
      1920,
      1080,
      false
    );
    state = res.state;
    assert.equal(res.command.active, true);
    assert.equal(res.command.engaged, false);
    assert.equal(res.command.deltaX, 0);
    assert.equal(res.command.deltaY, 0);
  }

  // Far target displacement engages smoothly and stays clamped within maxStepPx
  const farRes = stepMouseController(
    {
      status: "locked",
      sourceX: 0.88,
      sourceY: 0.5,
      boxW: 0.1,
      boxH: 0.1,
      confidence: 0.92,
      peakMargin: 0.25,
      timestamp: 1300,
    },
    state,
    cfg,
    1920,
    1080,
    false
  );
  state = farRes.state;
  assert.equal(farRes.command.active, true);
  assert.equal(farRes.command.engaged, true);
  assert.ok(
    farRes.command.deltaX > 0 && farRes.command.deltaX <= cfg.maxStepPx + 0.01
  );

  // Physical hand override instantly stops mouse injection
  const overrideRes = stepMouseController(
    {
      status: "locked",
      sourceX: 0.88,
      sourceY: 0.5,
      boxW: 0.1,
      boxH: 0.1,
      confidence: 0.92,
      peakMargin: 0.25,
      timestamp: 1333,
    },
    state,
    cfg,
    1920,
    1080,
    true
  );
  assert.equal(overrideRes.command.active, false);
  assert.equal(overrideRes.command.engaged, false);
  assert.equal(overrideRes.command.deltaX, 0);

  // Low confidence -> safety stop!
  const unsafeRes = stepMouseController(
    {
      status: "locked",
      sourceX: 0.8,
      sourceY: 0.5,
      boxW: 0.1,
      boxH: 0.1,
      confidence: 0.4,
      peakMargin: 0.05,
      timestamp: 1366,
    },
    state,
    cfg,
    1920,
    1080,
    false
  );
  assert.equal(unsafeRes.command.active, false);
  assert.equal(unsafeRes.command.deltaX, 0);
  assert.equal(unsafeRes.command.deltaY, 0);
});

test("anti-wobble closed-loop controller converges cleanly under 3-frame game capture latency without oscillation", () => {
  const cfg = {
    ...DEFAULT_MOUSE_BRIDGE_CONFIG,
    armed: true,
    deadzonePx: 14,
    minMotionPx: 5,
    antiWobble: 0.7,
    sensitivity: 0.7,
    smoothing: 0.45,
    maxStepPx: 22,
  };

  let state = createInitialMouseControllerState();
  // Simulate a 3D game where camera yaw responds to mouse deltaX (2.2 screen px per 1 mouse delta px)
  // AND screen capture has a realistic 3-frame (~100ms) pipeline delay!
  const cameraGain = 2.2;
  const delayQueue: number[] = [0, 0, 0];
  let trueErrPx = 220; // Subject jumps 220px to the right of crosshair
  let maxOvershootLeftPx = 0;
  let signFlips = 0;
  let prevSign = 1;

  for (let i = 0; i < 90; i++) {
    // Apply delayed mouse command from 3 frames ago to true camera angle
    const appliedDx = delayQueue.shift() ?? 0;
    trueErrPx -= appliedDx * cameraGain;

    if (trueErrPx < 0) {
      maxOvershootLeftPx = Math.max(maxOvershootLeftPx, -trueErrPx);
    }
    const currSign = trueErrPx > 12 ? 1 : trueErrPx < -12 ? -1 : prevSign;
    if (currSign !== prevSign) {
      signFlips += 1;
      prevSign = currSign;
    }

    const res = stepMouseController(
      {
        status: "locked",
        sourceX: 0.5 + trueErrPx / 1920,
        sourceY: 0.5,
        boxW: 0.08,
        boxH: 0.12,
        confidence: 0.9,
        peakMargin: 0.25,
        timestamp: 2000 + i * 33,
      },
      state,
      cfg,
      1920,
      1080,
      false
    );
    state = res.state;
    delayQueue.push(res.command.deltaX);
  }

  // Must settle calmly inside the center zone with minimal overshoot and ZERO runaway wobble!
  assert.ok(
    Math.abs(trueErrPx) <= 22,
    `Expected target to settle near center (<=22px), got ${trueErrPx.toFixed(1)}px`
  );
  assert.ok(
    maxOvershootLeftPx < 35,
    `Expected minimal overshoot (<35px), got ${maxOvershootLeftPx.toFixed(1)}px`
  );
  assert.ok(
    signFlips <= 1,
    `Expected zero pendulum wobble (<=1 sign flip), got ${signFlips} flips`
  );
});

test("v4 tracker adapts bounding box when subject recedes (shrinks) and detects depthTrend", () => {
  const w = 160;
  const h = 90;
  const startRect = { x: 0.4, y: 0.36, w: 0.16, h: 0.2 };
  const red: [number, number, number] = [235, 42, 68];

  let tracker = initTrackerOnBox(
    makeSyntheticFrameMulti(w, h, [{ ...startRect, color: red, stripe: "horizontal" }]),
    startRect,
    "Receding"
  );

  let sawReceding = false;
  for (let i = 1; i <= 28; i++) {
    const shrink = 1 - (i / 28) * 0.42; // down to ~0.58x
    const nw = startRect.w * shrink;
    const nh = startRect.h * shrink;
    const nx = 0.48 - nw * 0.5;
    const ny = 0.46 - nh * 0.5;
    tracker = stepTracker(
      tracker,
      makeSyntheticFrameMulti(w, h, [{ x: nx, y: ny, w: nw, h: nh, color: red, stripe: "horizontal" }]),
      1 / 30
    );
    if (tracker.depthTrend === "receding") sawReceding = true;
  }

  assert.equal(tracker.status, "locked");
  assert.ok(
    tracker.scaleRatio < 0.85,
    `Expected scaleRatio to shrink below 0.85 when receding, got ${tracker.scaleRatio}`
  );
  assert.equal(sawReceding, true);
});

test("v4 event-driven 16-view memory stores ZERO duplicates when subject is stationary", () => {
  assert.equal(MAX_MEMORY_VIEWS, 16);
  const w = 160;
  const h = 90;
  const rect = { x: 0.42, y: 0.4, w: 0.12, h: 0.14 };
  const red: [number, number, number] = [235, 42, 68];
  const staticFrame = makeSyntheticFrameMulti(w, h, [
    { ...rect, color: red, stripe: "horizontal" },
  ]);

  let tracker = initTrackerOnBox(staticFrame, rect, "Stationary");
  assert.equal(tracker.memoryBank.length, 1);

  // Run 80 frames (~2.7 seconds) with a completely stationary subject
  for (let i = 0; i < 80; i++) {
    tracker = stepTracker(tracker, staticFrame, 1 / 30);
  }

  assert.equal(tracker.status, "locked");
  assert.equal(
    tracker.memoryBank.length,
    1,
    `Expected zero duplicate views while stationary, got ${tracker.memoryBank.length}`
  );
});

test("v4 uploaded reference photo unlocks Re-ID of a completely different back/side angle and survives resetLearnedViews", () => {
  const w = 160;
  const h = 90;
  const frontRect = { x: 0.25, y: 0.4, w: 0.1, h: 0.12 };
  const redFront: [number, number, number] = [235, 38, 68];
  const blueBack: [number, number, number] = [45, 130, 240];

  // Lock initially on RED front view
  let tracker = initTrackerOnBox(
    makeSyntheticFrameMulti(w, h, [{ ...frontRect, color: redFront, stripe: "horizontal" }]),
    frontRect,
    "Personaggio"
  );

  // User uploads a custom reference photo showing the BLUE back view of the character!
  const backPhotoFrame = makeSyntheticFrameMulti(96, 96, [
    { x: 0.05, y: 0.05, w: 0.9, h: 0.9, color: blueBack, stripe: "vertical" },
  ]);
  const refView = createReferenceViewFromFrame(backPhotoFrame, "Foto #1");
  assert.equal(refView.isUserReference, true);
  tracker = addReferenceViewToTracker(tracker, refView);
  assert.equal(tracker.memoryBank.length, 2);

  // Resetting auto-learned views MUST keep BOTH Anchor AND uploaded reference photo!
  tracker = resetLearnedViews(tracker);
  assert.equal(tracker.memoryBank.length, 2);

  // Subject turns around (now showing BLUE back) at a new location after brief occlusion
  const emptyFrame = makeSyntheticFrameMulti(w, h, []);
  for (let i = 0; i < 35; i++) {
    tracker = stepTracker(tracker, emptyFrame, 0.05);
  }
  assert.equal(tracker.status, "lost");

  const turnedAroundFrame = makeSyntheticFrameMulti(w, h, [
    { x: 0.68, y: 0.5, w: frontRect.w, h: frontRect.h, color: blueBack, stripe: "vertical" },
  ]);
  for (let i = 0; i < 8; i++) {
    tracker = stepTracker(tracker, turnedAroundFrame, 1 / 30);
  }

  assert.equal(tracker.status, "locked");
  const actualCx = tracker.box.x + tracker.box.w * 0.5;
  assert.ok(
    Math.abs(actualCx - 0.73) < 0.06,
    `Expected re-lock on uploaded back photo at x~0.73, got ${actualCx.toFixed(2)}`
  );

  // Removing the uploaded reference view cleanly removes it while keeping anchor
  tracker = removeReferenceViewFromTracker(tracker, refView.id);
  assert.equal(
    tracker.memoryBank.some((v) => v.id === refView.id),
    false
  );
  assert.equal(tracker.memoryBank[0].isAnchor, true);
});

test("v5 resolveTrackingBoxVisualState maps all tracking statuses, warnings, learning flashes, overrides, and errors to distinct colors", () => {
  const optimal = resolveTrackingBoxVisualState({
    status: "locked",
    confidence: 0.91,
    peakMargin: 0.24,
  });
  assert.equal(optimal.code, "optimal");
  assert.equal(optimal.strokeHex, "#10B981");
  assert.equal(optimal.dashed, false);

  const lowConf = resolveTrackingBoxVisualState({
    status: "locked",
    confidence: 0.64,
    peakMargin: 0.14,
  });
  assert.equal(lowConf.code, "warning");
  assert.equal(lowConf.strokeHex, "#F59E0B");

  const learning = resolveTrackingBoxVisualState({
    status: "locked",
    confidence: 0.88,
    peakMargin: 0.22,
    recentlyLearned: true,
  });
  assert.equal(learning.code, "learning");
  assert.equal(learning.strokeHex, "#38BDF8");

  const searching = resolveTrackingBoxVisualState({
    status: "searching",
    confidence: 0.45,
    peakMargin: 0.04,
  });
  assert.equal(searching.code, "searching");
  assert.equal(searching.strokeHex, "#F97316");
  assert.equal(searching.dashed, true);

  const lost = resolveTrackingBoxVisualState({
    status: "lost",
    confidence: 0.22,
    peakMargin: 0,
  });
  assert.equal(lost.code, "error");
  assert.equal(lost.strokeHex, "#F43F5E");
  assert.equal(lost.dashed, true);

  const bridgeErr = resolveTrackingBoxVisualState({
    status: "locked",
    confidence: 0.9,
    peakMargin: 0.2,
    bridgeError: true,
  });
  assert.equal(bridgeErr.code, "error");
  assert.equal(bridgeErr.strokeHex, "#F43F5E");

  const handOverride = resolveTrackingBoxVisualState({
    status: "locked",
    confidence: 0.92,
    peakMargin: 0.2,
    userOverride: true,
  });
  assert.equal(handOverride.code, "override");
  assert.equal(handOverride.strokeHex, "#A78BFA");
});

test("v5 multi-minute tracking session logger records samples across minute windows, emits metadata events, computes KPIs, and exports CSV/JSON", () => {
  const t0 = 1_700_000_000_000;
  let session = createTrackingSession(t0);

  const mkSnap = (
    overrides: Partial<TelemetrySnapshot>
  ): TelemetrySnapshot => ({
    status: "locked",
    label: "Auto Rossa",
    confidence: 0.9,
    panDeg: 4.5,
    tiltDeg: -1.2,
    rollDeg: 0,
    zoom: 1.8,
    speedPxPerSec: 120,
    targetCenterX: 0.52,
    targetCenterY: 0.48,
    cursorX: 0.52,
    cursorY: 0.48,
    activePoseLabel: "Iniziale",
    memorizedViews: [
      {
        id: "v0",
        poseLabel: "Iniziale",
        isAnchor: true,
        matchCount: 1,
        previewRgb: [],
        previewSize: 6,
      },
    ],
    peakMargin: 0.22,
    scaleRatio: 1.0,
    depthTrend: "steady",
    ...overrides,
  });

  // t = 0s: Lock acquired
  session = ingestTelemetrySnapshot(session, mkSnap({}), t0 + 1000);
  // t = 30s: AI learns a second view + subject approaches (scale 1.35x)
  session = ingestTelemetrySnapshot(
    session,
    mkSnap({
      scaleRatio: 1.35,
      depthTrend: "approaching",
      activePoseLabel: "Lato Dx",
      memorizedViews: [
        { id: "v0", poseLabel: "Iniziale", isAnchor: true, matchCount: 3, previewRgb: [], previewSize: 6 },
        { id: "v1", poseLabel: "Lato Dx", isAnchor: false, scaleRatio: 1.35, matchCount: 1, previewRgb: [], previewSize: 6 },
      ],
    }),
    t0 + 30_000
  );
  // t = 3m (180s): Brief occlusion searching
  session = ingestTelemetrySnapshot(
    session,
    mkSnap({ status: "searching", confidence: 0.44, scaleRatio: 1.2 }),
    t0 + 180_000
  );
  // t = 3m 10s (190s): Target lost (error event)
  session = ingestTelemetrySnapshot(
    session,
    mkSnap({ status: "lost", confidence: 0.2, scaleRatio: 1.2 }),
    t0 + 190_000
  );
  // t = 3m 20s (200s): Re-acquired
  session = ingestTelemetrySnapshot(
    session,
    mkSnap({ status: "locked", confidence: 0.86, scaleRatio: 0.85, depthTrend: "receding" }),
    t0 + 200_000
  );

  // Full session has all 5 samples and structured metadata events
  assert.equal(session.samples.length, 5);
  assert.ok(session.events.some((e) => e.title.includes("Soggetto Agganciato")));
  assert.ok(session.events.some((e) => e.kind === "learning"));
  assert.ok(session.events.some((e) => e.kind === "error"));
  assert.ok(session.events.some((e) => e.title.includes("Riaggancio Riuscito")));

  // Trailing 1-minute window from t0+200s only keeps samples in [140s..200s] -> 3 samples
  const last1m = filterSamplesByWindow(session.samples, 1, t0 + 200_000);
  assert.equal(last1m.length, 3);

  // Trailing 5-minute window keeps all 5 samples
  const last5m = filterSamplesByWindow(session.samples, 5, t0 + 200_000);
  assert.equal(last5m.length, 5);

  const summary = computeSessionSummary(last5m, session.events);
  assert.equal(summary.activeSampleCount, 5);
  assert.equal(summary.lockPercent, 60); // 3 locked out of 5 active samples
  assert.equal(summary.errorCount, 1);
  assert.equal(summary.learningCount, 2); // initial + Lato Dx
  assert.ok(Math.abs(summary.minScale - 0.85) < 0.01);
  assert.ok(Math.abs(summary.maxScale - 1.35) < 0.01);

  const csv = exportSessionToCsv(last5m, session.events);
  assert.ok(
    csv.startsWith("profile_name,app_name,session_name,record_type,timestamp_iso,elapsed_sec")
  );
  assert.ok(csv.includes(",sample,"));
  assert.ok(csv.includes(",event,"));

  const jsonParsed = JSON.parse(exportSessionToJson(session, summary)) as {
    summary: { lockPercent: number };
    samples: unknown[];
    events: unknown[];
  };
  assert.equal(jsonParsed.summary.lockPercent, 60);
  assert.equal(jsonParsed.samples.length, 5);
  assert.ok(jsonParsed.events.length >= 4);
});

test("v6 applyUserCorrection learns hard-negative impostors, de-poisons views, blocks impostor Re-ID, and logs correction event", () => {
  const w = 160;
  const h = 90;
  const trueBox = { x: 0.16, y: 0.4, w: 0.12, h: 0.14 };
  const impostorBox = { x: 0.68, y: 0.4, w: 0.12, h: 0.14 };
  const trueRed: [number, number, number] = [235, 42, 62];
  // Similar warm-orange impostor that could look superficially close without hard-negative learning
  const impostorOrange: [number, number, number] = [235, 118, 45];

  const bothFrame = makeSyntheticFrameMulti(w, h, [
    { ...trueBox, color: trueRed, stripe: "horizontal" },
    { ...impostorBox, color: impostorOrange, stripe: "vertical" },
  ]);

  // Simulate tracker accidentally sitting on the impostor box
  let tracker = initTrackerOnBox(bothFrame, impostorBox, "Soggetto");
  assert.equal(tracker.negativeBank.length, 0);
  assert.equal(tracker.correctionCount, 0);

  // User clicks/corrects onto the TRUE subject -> impostor goes to negativeBank, true subject becomes protected correction view
  tracker = applyUserCorrection(tracker, bothFrame, trueBox);
  assert.equal(tracker.status, "locked");
  assert.equal(tracker.correctionCount, 1);
  assert.equal(tracker.negativeBank.length, 1);
  assert.ok(
    tracker.memoryBank.some((v) => v.poseLabel.includes("Correzione #1")),
    "Expected protected Correzione #1 view in memoryBank"
  );
  const lockedCx = tracker.box.x + tracker.box.w * 0.5;
  assert.ok(
    Math.abs(lockedCx - (trueBox.x + trueBox.w * 0.5)) < 0.04,
    `Expected immediate lock on true subject x~0.22, got ${lockedCx.toFixed(2)}`
  );

  // True subject disappears, leaving ONLY the blacklisted impostor visible -> must stay lost/searching and NEVER lock on impostor!
  const onlyImpostorFrame = makeSyntheticFrameMulti(w, h, [
    { ...impostorBox, color: impostorOrange, stripe: "vertical" },
  ]);
  for (let i = 0; i < 36; i++) {
    tracker = stepTracker(tracker, onlyImpostorFrame, 0.05);
  }
  assert.notEqual(
    tracker.status,
    "locked",
    "Tracker must refuse to re-lock onto blacklisted impostor"
  );

  // True subject reappears at a new position alongside the impostor -> must cleanly re-lock on TRUE subject!
  const trueReturnBox = { x: 0.36, y: 0.45, w: 0.12, h: 0.14 };
  const returnFrame = makeSyntheticFrameMulti(w, h, [
    { ...trueReturnBox, color: trueRed, stripe: "horizontal" },
    { ...impostorBox, color: impostorOrange, stripe: "vertical" },
  ]);
  for (let i = 0; i < 10; i++) {
    tracker = stepTracker(tracker, returnFrame, 1 / 30);
  }
  assert.equal(tracker.status, "locked");
  const relockedCx = tracker.box.x + tracker.box.w * 0.5;
  assert.ok(
    Math.abs(relockedCx - (trueReturnBox.x + trueReturnBox.w * 0.5)) < 0.06,
    `Expected re-lock on true subject x~0.42 (not impostor x~0.74), got ${relockedCx.toFixed(2)}`
  );

  // clearNegativeBank empties blacklist cleanly
  tracker = clearNegativeBank(tracker);
  assert.equal(tracker.negativeBank.length, 0);

  // Verify trackingLog emits a metadata event when correctionCount increments
  const t0 = 1_700_000_000_000;
  let session = createTrackingSession(t0);
  const baseSnap: TelemetrySnapshot = {
    status: "locked",
    label: "Soggetto",
    confidence: 0.92,
    panDeg: 0,
    tiltDeg: 0,
    rollDeg: 0,
    zoom: 1.5,
    speedPxPerSec: 60,
    targetCenterX: 0.42,
    targetCenterY: 0.52,
    cursorX: 0.42,
    cursorY: 0.52,
    activePoseLabel: "Correzione #1",
    memorizedViews: [],
    peakMargin: 0.25,
    scaleRatio: 1,
    depthTrend: "steady",
    negativeCount: 0,
    correctionCount: 0,
  };
  session = ingestTelemetrySnapshot(session, baseSnap, t0 + 500);
  session = ingestTelemetrySnapshot(
    session,
    { ...baseSnap, negativeCount: 1, correctionCount: 1 },
    t0 + 1500
  );
  assert.ok(
    session.events.some((e) => e.title.includes("Correzione Utente #1")),
    "Expected Correzione Utente #1 metadata event in session log"
  );
});

test("v7 profile persistence round-trips views & impostor blacklist losslessly and initTrackerOnBox preserves loaded knowledge", () => {
  const w = 160;
  const h = 90;
  const trueBox = { x: 0.16, y: 0.4, w: 0.12, h: 0.14 };
  const impostorBox = { x: 0.68, y: 0.4, w: 0.12, h: 0.14 };
  const trueRed: [number, number, number] = [235, 42, 62];
  const impostorOrange: [number, number, number] = [235, 118, 45];

  const bothFrame = makeSyntheticFrameMulti(w, h, [
    { ...trueBox, color: trueRed, stripe: "horizontal" },
    { ...impostorBox, color: impostorOrange, stripe: "vertical" },
  ]);

  // Train tracker with a user correction so memoryBank has Correzione #1 and negativeBank has the impostor
  let trained = initTrackerOnBox(bothFrame, impostorBox, "Auto Rossa");
  trained = applyUserCorrection(trained, bothFrame, trueBox);
  assert.equal(trained.negativeBank.length, 1);
  assert.equal(trained.correctionCount, 1);

  // Save into profile store and round-trip through JSON (simulating localStorage / aerotrack_profiles.json)
  let store = createInitialProfileStore(1_700_000_000_000);
  store = saveActiveProfileInStore(
    store,
    {
      memoryBank: trained.memoryBank,
      negativeBank: trained.negativeBank,
      correctionCount: trained.correctionCount,
      anchorSize: trained.anchorSize,
      label: trained.label,
    },
    { ...DEFAULT_GIMBAL_CONFIG, manualZoom: 2.75 },
    { ...DEFAULT_MOUSE_BRIDGE_CONFIG, sensitivity: 1.4 },
    1_700_000_005_000
  );

  const rawJson = JSON.stringify(store);
  const hydratedStore = JSON.parse(rawJson) as typeof store;
  const reloadedProfile = getActiveProfile(hydratedStore);
  assert.equal(reloadedProfile.views.length, trained.memoryBank.length);
  assert.equal(reloadedProfile.negatives.length, 1);
  assert.equal(reloadedProfile.correctionCount, 1);
  assert.equal(reloadedProfile.gimbalConfig.manualZoom, 2.75);
  assert.equal(reloadedProfile.mouseConfig.sensitivity, 1.4);

  // Extract knowledge and lock onto the subject in a fresh tracker — saved blacklist & views must be preserved!
  const knowledge = extractProfileKnowledge(reloadedProfile);
  let restored = initTrackerOnBox(
    bothFrame,
    trueBox,
    knowledge.label,
    knowledge.memoryBank,
    knowledge.negativeBank,
    knowledge.correctionCount
  );
  assert.equal(restored.negativeBank.length, 1);
  assert.equal(restored.correctionCount, 1);
  assert.ok(
    restored.memoryBank.some((v) => v.poseLabel.includes("Correzione #1")),
    "Expected preserved Correzione #1 view after reloading profile"
  );

  // True subject disappears, leaving ONLY the previously-blacklisted impostor -> restored tracker must still reject it!
  const onlyImpostorFrame = makeSyntheticFrameMulti(w, h, [
    { ...impostorBox, color: impostorOrange, stripe: "vertical" },
  ]);
  for (let i = 0; i < 30; i++) {
    restored = stepTracker(restored, onlyImpostorFrame, 0.05);
  }
  assert.notEqual(
    restored.status,
    "locked",
    "Restored profile must continue rejecting saved hard-negative impostor"
  );
});

test("v7 separated per-session logs archive independently without cross-session mixing and include profile metadata in CSV", () => {
  const t0 = 1_700_000_000_000;
  let store = createInitialProfileStore(t0);
  const profA = getActiveProfile(store);

  const mkSnap = (label: string, confidence: number): TelemetrySnapshot => ({
    status: "locked",
    label,
    confidence,
    panDeg: 2,
    tiltDeg: -1,
    rollDeg: 0,
    zoom: 1.4,
    speedPxPerSec: 45,
    targetCenterX: 0.5,
    targetCenterY: 0.5,
    cursorX: 0.5,
    cursorY: 0.5,
    activePoseLabel: "Iniziale",
    memorizedViews: [],
    peakMargin: 0.2,
    scaleRatio: 1.0,
    depthTrend: "steady",
    negativeCount: 0,
    correctionCount: 0,
  });

  // Session 1 on Profile A
  let sess1 = createTrackingSession(t0, {
    sessionId: "sess-a-1",
    sessionName: "Sessione Auto",
    profileId: profA.id,
    profileName: profA.name,
    appName: profA.appName,
  });
  sess1 = ingestTelemetrySnapshot(sess1, mkSnap("Auto Rossa", 0.91), t0 + 1000);
  sess1 = appendSessionMetadataEvent(
    sess1,
    "learning",
    "learning",
    "Profilo Salvato",
    "2 viste · 1 impostore",
    {},
    t0 + 2000
  );

  // Archive Session 1 and create Profile B for a different game
  store = archiveSessionInStore(store, sess1, t0 + 5000);
  const created = createNewProfileInStore(
    store,
    { name: "Boss Arena", appName: "Gioco 3D FPS" },
    t0 + 6000
  );
  store = created.store;
  const profB = created.profile;

  let sess2 = createTrackingSession(t0 + 6000, {
    sessionId: "sess-b-1",
    sessionName: "Sessione Boss",
    profileId: profB.id,
    profileName: profB.name,
    appName: profB.appName,
  });
  sess2 = ingestTelemetrySnapshot(sess2, mkSnap("Boss", 0.84), t0 + 7000);
  store = archiveSessionInStore(store, sess2, t0 + 10_000);

  assert.equal(store.archivedSessions.length, 2);
  const recB = store.archivedSessions.find((s) => s.sessionId === "sess-b-1");
  const recA = store.archivedSessions.find((s) => s.sessionId === "sess-a-1");
  assert.ok(recA && recB);
  assert.equal(recA.profileName, "Profilo Predefinito");
  assert.equal(recB.profileName, "Boss Arena");
  assert.equal(recB.appName, "Gioco 3D FPS");
  assert.ok(
    recA.events.some((e) => e.title === "Profilo Salvato"),
    "Session A should retain its own metadata event"
  );
  assert.ok(
    !recB.events.some((e) => e.title === "Profilo Salvato"),
    "Session B must not leak Session A events"
  );

  // Rehydrate archived record and verify CSV includes profile/session context
  const rehydratedB = savedSessionToTrackingState(recB);
  const csvB = exportSessionToCsv(rehydratedB.samples, rehydratedB.events, {
    sessionName: rehydratedB.sessionName,
    profileName: rehydratedB.profileName,
    appName: rehydratedB.appName,
  });
  assert.ok(csvB.includes("Boss Arena"));
  assert.ok(csvB.includes("Gioco 3D FPS"));
  assert.ok(!csvB.includes("Profilo Predefinito"));
});

test("v7 profile JSON bundle export/import preserves views, settings, and associated archived sessions", () => {
  const t0 = 1_700_000_000_000;
  let store = createInitialProfileStore(t0);
  const created = createNewProfileInStore(
    store,
    {
      name: "Drone FPV",
      appName: "Simulatore Volo",
      gimbalConfig: { ...DEFAULT_GIMBAL_CONFIG, manualZoom: 3.1 },
      mouseConfig: { ...DEFAULT_MOUSE_BRIDGE_CONFIG, armed: true, sensitivity: 1.45 },
    },
    t0 + 100
  );
  store = created.store;
  const fpvProfile = created.profile;

  let sess = createTrackingSession(t0 + 200, {
    sessionId: "sess-fpv-1",
    sessionName: "Volo 1",
    profileId: fpvProfile.id,
    profileName: fpvProfile.name,
    appName: fpvProfile.appName,
  });
  sess = appendSessionMetadataEvent(
    sess,
    "state",
    "optimal",
    "Sessione Avviata",
    "Drone FPV",
    {},
    t0 + 300
  );
  store = archiveSessionInStore(store, sess, t0 + 1000);

  const bundleJson = exportProfileBundleJson(fpvProfile, store.archivedSessions);

  // Delete profile and import it back into a fresh store
  const emptyStore = deleteProfileFromStore(createInitialProfileStore(t0 + 2000), "non-existent");
  const imported = importProfileBundleJson(bundleJson, emptyStore, t0 + 3000);
  assert.ok(imported, "Expected valid JSON bundle import");
  assert.equal(imported.importedProfile.name, "Drone FPV");
  assert.equal(imported.importedProfile.appName, "Simulatore Volo");
  assert.equal(imported.importedProfile.gimbalConfig.manualZoom, 3.1);
  assert.equal(imported.importedProfile.mouseConfig.sensitivity, 1.45);
  // Safety check: imported profile must never auto-arm OS mouse movement
  assert.equal(imported.importedProfile.mouseConfig.armed, false);
  assert.equal(imported.store.archivedSessions.length, 1);
  assert.equal(imported.store.archivedSessions[0].profileId, imported.importedProfile.id);
});

test("v8 48-slot frequency-aware impostor blacklist deduplicates, protects frequent impostors, and supports single-item removal", () => {
  assert.equal(MAX_NEGATIVE_VIEWS, 48);
  const w = 120;
  const h = 80;
  const box = { x: 0.35, y: 0.35, w: 0.14, h: 0.16 };

  // Create a recurring bright-green impostor and hit it 3 times
  const recurringFrame = makeSyntheticFrameMulti(w, h, [
    { ...box, color: [35, 225, 90], stripe: "horizontal" },
  ]);
  const recurringTracker = initTrackerOnBox(recurringFrame, box, "Imp");
  const recurringView = recurringTracker.memoryBank[0];

  const makeNeg = (id: string, label: string, view: typeof recurringView) => ({
    id,
    label,
    signature: view.signature,
    previewRgb: view.previewRgb,
    previewSize: view.previewSize,
    hitCount: 1,
    createdAt: Date.now(),
  });

  let bank = insertNegativeEntry([], makeNeg("neg-rec-1", "Imp. #1", recurringView));
  bank = insertNegativeEntry(bank, makeNeg("neg-rec-2", "Imp. #2", recurringView));
  bank = insertNegativeEntry(bank, makeNeg("neg-rec-3", "Imp. #3", recurringView));
  assert.equal(bank.length, 1, "Near-identical impostor must deduplicate");
  assert.equal(bank[0].hitCount, 3, "Duplicate impostor must bump hitCount");
  const recurringId = bank[0].id;

  // Fill bank with 64 maximally distinct RGB colors (4x4x4 cube) -> must cap at 48 AND preserve the recurring hitCount=3 impostor!
  const levels = [20, 95, 175, 250];
  let fillIdx = 0;
  for (const r of levels) {
    for (const g of levels) {
      for (const b of levels) {
        const f = makeSyntheticFrameMulti(w, h, [
          { ...box, color: [r, g, b], stripe: fillIdx % 2 === 0 ? "vertical" : "none" },
        ]);
        const t = initTrackerOnBox(f, box, `N${fillIdx}`);
        bank = insertNegativeEntry(bank, makeNeg(`neg-fill-${fillIdx}`, `Imp. #${fillIdx + 2}`, t.memoryBank[0]));
        fillIdx++;
      }
    }
  }

  assert.equal(bank.length, MAX_NEGATIVE_VIEWS);
  assert.ok(
    bank.some((n) => n.id === recurringId && n.hitCount >= 3),
    "Frequent recurring impostor must survive eviction past 48 slots"
  );

  // Removing a single impostor removes only that item
  const trackerWithNegs = { ...recurringTracker, negativeBank: bank };
  const afterRemove = removeNegativeFromTracker(trackerWithNegs, recurringId);
  assert.equal(afterRemove.negativeBank.length, MAX_NEGATIVE_VIEWS - 1);
  assert.equal(
    afterRemove.negativeBank.some((n) => n.id === recurringId),
    false
  );
});

test("v8 blacklistCurrentTarget sets 2.8s spatial exclusion zone so tracker never immediately re-locks same impostor", () => {
  const w = 160;
  const h = 90;
  const trueBox = { x: 0.2, y: 0.4, w: 0.12, h: 0.14 };
  const impBox = { x: 0.62, y: 0.4, w: 0.12, h: 0.14 };
  const trueRed: [number, number, number] = [235, 40, 62];
  const impOrange: [number, number, number] = [242, 130, 38];

  const frameBoth = makeSyntheticFrameMulti(w, h, [
    { ...trueBox, color: trueRed, stripe: "horizontal" },
    { ...impBox, color: impOrange, stripe: "vertical" },
  ]);

  // Tracker starts on true subject, then accidentally ends up over impostor box
  let tracker = initTrackerOnBox(frameBoth, trueBox, "Target");
  tracker = {
    ...tracker,
    box: impBox,
    kalman: { ...tracker.kalman, x: impBox.x + impBox.w / 2, y: impBox.y + impBox.h / 2 },
  };

  // User presses Num 2 (Blocca Impostore)
  tracker = blacklistCurrentTarget(tracker, frameBoth);
  assert.equal(tracker.status, "lost");
  assert.equal(tracker.negativeBank.length, 1);
  assert.equal(tracker.exclusionZones.length, 1);
  assert.ok(tracker.exclusionZones[0].remainingSec >= 2.5);

  // Even if ONLY the impostor (shifted slightly by 1.5%) is visible for the next 1.5s, tracker MUST NOT re-lock it!
  const shiftedImpFrame = makeSyntheticFrameMulti(w, h, [
    { x: impBox.x + 0.015, y: impBox.y - 0.01, w: impBox.w, h: impBox.h, color: impOrange, stripe: "vertical" },
  ]);
  for (let i = 0; i < 30; i++) {
    tracker = stepTracker(tracker, shiftedImpFrame, 0.05);
  }
  assert.notEqual(
    tracker.status,
    "locked",
    "Tracker must not immediately re-lock a blacklisted impostor inside exclusion zone"
  );
});

test("v8 Roblox 3D center correction records visually different impostor even when spatially near center", () => {
  const w = 160;
  const h = 90;
  const centerBox = { x: 0.44, y: 0.43, w: 0.12, h: 0.14 };
  const impostorFrame = makeSyntheticFrameMulti(w, h, [
    { ...centerBox, color: [55, 200, 95], stripe: "vertical" },
  ]);
  const trueFrame = makeSyntheticFrameMulti(w, h, [
    { ...centerBox, color: [235, 42, 65], stripe: "horizontal" },
  ]);

  // Tracker is locked on green impostor at screen center; user turns 3D camera so true red target is now at center and presses Num 1!
  const prevGreen = initTrackerOnBox(impostorFrame, centerBox, "RobloxPlayer");
  assert.equal(prevGreen.negativeBank.length, 0);

  const afterCenter = applyUserCorrection(prevGreen, trueFrame, {
    x: centerBox.x + 0.005,
    y: centerBox.y,
    w: centerBox.w,
    h: centerBox.h,
  });
  assert.equal(afterCenter.status, "locked");
  assert.equal(afterCenter.correctionCount, 1);
  assert.ok(
    afterCenter.negativeBank.length >= 1,
    "Expected visually different 3D center correction to blacklist previous impostor"
  );
});

test("v8 minimum scale floor (0.65x) prevents box collapse and ignoreHudEdges blocks top-left corner HUD false Re-ID", () => {
  assert.equal(MIN_SCALE_RATIO, 0.65);
  assert.equal(isInsideHudEdgeZone(0.09, 0.04), true, "Top-left Roblox HUD corner must be flagged");
  assert.equal(isInsideHudEdgeZone(0.92, 0.90), true, "Bottom-right minimap corner must be flagged");
  assert.equal(isInsideHudEdgeZone(0.5, 0.5), false, "Center gameplay area must not be flagged");

  const w = 160;
  const h = 90;
  const startRect = { x: 0.42, y: 0.4, w: 0.14, h: 0.16 };
  const red: [number, number, number] = [235, 42, 68];

  let tracker = initTrackerOnBox(
    makeSyntheticFrameMulti(w, h, [{ ...startRect, color: red, stripe: "horizontal" }]),
    startRect,
    "ShrinkTest"
  );

  // Shrink subject drastically down to 0.35x -> tracker box must stay clamped >= 0.65x!
  for (let i = 1; i <= 26; i++) {
    const sc = Math.max(0.35, 1 - i * 0.03);
    const nw = startRect.w * sc;
    const nh = startRect.h * sc;
    tracker = stepTracker(
      tracker,
      makeSyntheticFrameMulti(w, h, [
        { x: 0.49 - nw / 2, y: 0.48 - nh / 2, w: nw, h: nh, color: red, stripe: "horizontal" },
      ]),
      1 / 30,
      { ignoreHudEdges: true }
    );
  }
  assert.ok(
    tracker.scaleRatio >= MIN_SCALE_RATIO - 0.02,
    `Expected scaleRatio >= ${MIN_SCALE_RATIO}, got ${tracker.scaleRatio}`
  );

  // Now simulate lost state where a matching red icon sits in the TOP-LEFT HUD corner (0.04, 0.02)
  let hudTracker = initTrackerOnBox(
    makeSyntheticFrameMulti(w, h, [{ x: 0.45, y: 0.45, w: 0.1, h: 0.12, color: red, stripe: "horizontal" }]),
    { x: 0.45, y: 0.45, w: 0.1, h: 0.12 },
    "HudGuard"
  );
  hudTracker = { ...hudTracker, status: "lost", lostSeconds: 2.0, reacquireStreak: 0, pendingReacquireBox: null };

  const hudIconOnlyFrame = makeSyntheticFrameMulti(w, h, [
    { x: 0.03, y: 0.02, w: 0.1, h: 0.12, color: red, stripe: "horizontal" },
  ]);
  for (let i = 0; i < 12; i++) {
    hudTracker = stepTracker(hudTracker, hudIconOnlyFrame, 1 / 30, { ignoreHudEdges: true });
  }
  assert.notEqual(
    hudTracker.status,
    "locked",
    "ignoreHudEdges must prevent global Re-ID from locking onto a top-left corner HUD icon"
  );
});

test("v8 profileStore migrates legacy v7 raw signature negatives seamlessly and v8 Python bridge uses NumPad 1/2/3 defaults", () => {
  // Legacy v7 raw signature migration test
  const frame = makeSyntheticFrameMulti(120, 80, [
    { x: 0.3, y: 0.3, w: 0.16, h: 0.18, color: [220, 90, 40], stripe: "vertical" },
  ]);
  const t = initTrackerOnBox(frame, { x: 0.3, y: 0.3, w: 0.16, h: 0.18 }, "Leg");
  const store = createInitialProfileStore(1_700_000_000_000);
  const prof = getActiveProfile(store);
  const sig = t.memoryBank[0].signature;
  // Inject a legacy v7 raw SerializedTargetSignature (no `.signature` wrapper) into `prof.negatives`
  const legacyProf = {
    ...prof,
    negatives: [
      {
        patchSize: sig.patchSize,
        patchR: Array.from(sig.patchR),
        patchG: Array.from(sig.patchG),
        patchB: Array.from(sig.patchB),
        lumaCentered: Array.from(sig.lumaCentered),
        lumaNorm: sig.lumaNorm,
        gradX: Array.from(sig.gradX),
        gradY: Array.from(sig.gradY),
        gradNorm: sig.gradNorm,
        weights: Array.from(sig.weights),
        histogram: Array.from(sig.histogram),
        discWeights: Array.from(sig.discWeights),
        scaleCtxR: Array.from(sig.scaleCtxR),
        scaleCtxG: Array.from(sig.scaleCtxG),
        scaleCtxB: Array.from(sig.scaleCtxB),
        meanR: sig.meanR,
        meanG: sig.meanG,
        meanB: sig.meanB,
      } as unknown as (typeof prof.negatives)[number],
    ],
  };
  const extracted = extractProfileKnowledge(legacyProf);
  assert.equal(extracted.negativeBank.length, 1);
  assert.equal(extracted.negativeBank[0].hitCount, 1);
  assert.ok(extracted.negativeBank[0].previewRgb.length > 0, "Legacy negative must synthesize visible swatch");

  // Verify v8 defaults & generated Python bridge script
  assert.equal(DEFAULT_HOTKEY_BINDINGS.correctAuto, "NUMPAD1");
  assert.equal(DEFAULT_HOTKEY_BINDINGS.blacklist, "NUMPAD2");
  assert.equal(DEFAULT_HOTKEY_BINDINGS.pause, "NUMPAD3");

  const pyScript = generateLocalBridgeScript(8765);
  assert.ok(pyScript.includes("VK_NUMPAD1"), "Python bridge must support NumPad VK codes");
  assert.ok(pyScript.includes('"correctAuto": "NUMPAD1"'), "Default correctAuto must be NUMPAD1");
  assert.ok(pyScript.includes('"blacklist": "NUMPAD2"'), "Default blacklist must be NUMPAD2");
  assert.ok(pyScript.includes('"pause": "NUMPAD3"'), "Default pause must be NUMPAD3");
  assert.ok(pyScript.includes("MAX_NEG = 48"), "Standalone console must use 48-slot impostor blacklist");
  assert.ok(pyScript.includes("lNorm:") && pyScript.includes("discW:"), "Standalone console must serialize real lNorm/discW keys losslessly");
  assert.ok(pyScript.includes("negGalleryWrap"), "Standalone console must include visible impostor thumbnail gallery");
  assert.ok(pyScript.includes("v8.1"), "Standalone console must advertise v8.1");
  assert.ok(pyScript.includes("corrGrace") && pyScript.includes("trueClearlyWins"), "Standalone console must include v8.1 grace window & relative dominance guard");
});

test("v8.1 overlapping re-centering correction NEVER self-poisons negativeBank, stays locked, and auto-purges prior conflicting impostors", () => {
  const w = 160;
  const h = 90;
  const subjectBox = { x: 0.486, y: 0.455, w: 0.1, h: 0.12 }; // center (0.536, 0.515) like user's log
  const trueRed: [number, number, number] = [235, 42, 68];

  const frame = makeSyntheticFrameMulti(w, h, [
    { ...subjectBox, color: trueRed, stripe: "horizontal" },
  ]);

  let tracker = initTrackerOnBox(frame, subjectBox, "RobloxTarget");
  assert.equal(tracker.status, "locked");
  assert.equal(tracker.negativeBank.length, 0);

  // User presses Num 1 at screen center (0.500, 0.500) — only ~3.9% shift (>60% overlapping the same subject!)
  const recenteredBox = { x: 0.45, y: 0.44, w: 0.1, h: 0.12 };
  tracker = applyUserCorrection(tracker, frame, recenteredBox);

  assert.equal(tracker.status, "locked");
  assert.equal(
    tracker.negativeBank.length,
    0,
    "Overlapping re-centering correction on same subject MUST NOT poison negativeBank"
  );
  assert.ok(
    (tracker.correctionGraceSec ?? 0) > 0.5,
    "Expected 0.65s correction grace window to be active"
  );

  // Step 25 subsequent frames (~0.83s, extending beyond grace window) -> must stay locked with high confidence!
  for (let i = 0; i < 25; i++) {
    tracker = stepTracker(tracker, frame, 1 / 30);
    assert.equal(
      tracker.status,
      "locked",
      `Expected tracker to remain locked after re-centering on frame ${i}, got ${tracker.status}`
    );
  }
  assert.ok(tracker.confidence >= 0.8, `Expected high confidence after re-centering, got ${tracker.confidence}`);
  assert.equal(tracker.correctionGraceSec, 0, "Expected grace window to decay cleanly to 0 after 0.83s");

  // Now simulate an older poisoned profile where the true subject's own signature was accidentally in negativeBank
  const poisonedTracker = {
    ...tracker,
    negativeBank: [
      {
        id: "neg-poison-1",
        label: "Imp. #1",
        signature: tracker.memoryBank[0].signature,
        previewRgb: tracker.memoryBank[0].previewRgb,
        previewSize: tracker.memoryBank[0].previewSize,
        hitCount: 5,
        createdAt: Date.now(),
      },
    ],
  };

  // Pressing Num 1 correction over the true subject MUST auto-purge the conflicting impostor!
  let healed = applyUserCorrection(poisonedTracker, frame, subjectBox);
  assert.equal(
    healed.negativeBank.length,
    0,
    "User correction must auto-purge conflicting impostor entries matching the true subject"
  );
  for (let i = 0; i < 12; i++) {
    healed = stepTracker(healed, frame, 1 / 30);
  }
  assert.equal(healed.status, "locked");
});

test("v8.1 correction while lost/searching and Num 2 while lost NEVER pollute negativeBank", () => {
  const w = 160;
  const h = 90;
  const subjectBox = { x: 0.44, y: 0.44, w: 0.12, h: 0.14 };
  const trueRed: [number, number, number] = [235, 42, 68];

  const frame = makeSyntheticFrameMulti(w, h, [
    { ...subjectBox, color: trueRed, stripe: "horizontal" },
  ]);
  const emptyFrame = makeSyntheticFrameMulti(w, h, []);

  let tracker = initTrackerOnBox(frame, subjectBox, "Target");
  // Force into lost state with a stale exclusion zone
  for (let i = 0; i < 36; i++) {
    tracker = stepTracker(tracker, emptyFrame, 0.05);
  }
  assert.equal(tracker.status, "lost");
  tracker = {
    ...tracker,
    exclusionZones: [{ x: 0.5, y: 0.5, radius: 0.15, remainingSec: 2.5 }],
  };

  // Pressing Num 2 (blacklistCurrentTarget) while ALREADY lost must NOT add to negativeBank and must clear stale zones!
  const afterSafeNum2 = blacklistCurrentTarget(tracker, frame);
  assert.equal(
    afterSafeNum2.negativeBank.length,
    0,
    "Num 2 while lost must NEVER add stale box to negativeBank"
  );
  assert.equal(
    afterSafeNum2.exclusionZones.length,
    0,
    "Num 2 while lost should clear stale exclusion zones for clean Re-ID"
  );

  // Pressing Num 1 correction while lost over the visible subject must NOT pollute negativeBank and must stay locked!
  let recovered = applyUserCorrection(tracker, frame, subjectBox);
  assert.equal(recovered.status, "locked");
  assert.equal(
    recovered.negativeBank.length,
    0,
    "Correction while lost/searching must NEVER blacklist the stale box"
  );
  assert.equal(
    recovered.exclusionZones.length,
    0,
    "Correction must clear overlapping exclusion zones around the corrected target"
  );

  for (let i = 0; i < 15; i++) {
    recovered = stepTracker(recovered, frame, 1 / 30);
  }
  assert.equal(recovered.status, "locked");
});

test("v8.1 relative-only anti-impostor scoring stays locked & re-acquires on shared 3D background while still rejecting the actual impostor", () => {
  const w = 160;
  const h = 90;
  // Bright shared background (simulating bright Roblox arena floor/sky taking up part of each patch)
  const makeSharedBgFrame = (objs: SyntheticObject[]): FrameBuffer => {
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        data[idx] = 155;
        data[idx + 1] = 175;
        data[idx + 2] = 195;
        data[idx + 3] = 255;
      }
    }
    for (const obj of objs) {
      const x0 = Math.max(0, Math.floor(obj.x * w));
      const y0 = Math.max(0, Math.floor(obj.y * h));
      const x1 = Math.min(w, Math.ceil((obj.x + obj.w) * w));
      const y1 = Math.min(h, Math.ceil((obj.y + obj.h) * h));
      // Draw inner character occupying 65% of box so 35% of the patch is shared arena background!
      const padX = Math.floor((x1 - x0) * 0.18);
      const padY = Math.floor((y1 - y0) * 0.18);
      for (let y = y0 + padY; y < y1 - padY; y++) {
        for (let x = x0 + padX; x < x1 - padX; x++) {
          const idx = (y * w + x) * 4;
          data[idx] = obj.color[0];
          data[idx + 1] = obj.color[1];
          data[idx + 2] = obj.color[2];
          data[idx + 3] = 255;
        }
      }
    }
    return { width: w, height: h, data };
  };

  const trueBox = { x: 0.18, y: 0.4, w: 0.12, h: 0.16 };
  const impBox = { x: 0.7, y: 0.4, w: 0.12, h: 0.16 };
  const trueColor: [number, number, number] = [225, 32, 58];
  const impColor: [number, number, number] = [40, 195, 75];

  const bothFrame = makeSharedBgFrame([
    { ...trueBox, color: trueColor },
    { ...impBox, color: impColor },
  ]);

  // Tracker accidentally locked on green impostor; user corrects onto red true subject -> green impostor blacklisted
  let tracker = initTrackerOnBox(bothFrame, impBox, "RobloxHero");
  tracker = applyUserCorrection(tracker, bothFrame, trueBox);
  assert.equal(tracker.status, "locked");
  assert.equal(tracker.negativeBank.length, 1);

  // True subject stays locked smoothly over 20 frames despite shared bright arena background!
  for (let i = 0; i < 20; i++) {
    tracker = stepTracker(tracker, bothFrame, 1 / 30);
    assert.equal(tracker.status, "locked");
  }

  // Occlude true subject leaving ONLY the green impostor -> must refuse to lock on impostor
  const onlyImpFrame = makeSharedBgFrame([{ ...impBox, color: impColor }]);
  for (let i = 0; i < 36; i++) {
    tracker = stepTracker(tracker, onlyImpFrame, 0.05);
  }
  assert.notEqual(tracker.status, "locked", "Must still reject the green impostor on shared background");

  // True subject returns at a new position -> must cleanly re-acquire despite shared background!
  const returnedFrame = makeSharedBgFrame([
    { x: 0.42, y: 0.46, w: trueBox.w, h: trueBox.h, color: trueColor },
    { ...impBox, color: impColor },
  ]);
  for (let i = 0; i < 10; i++) {
    tracker = stepTracker(tracker, returnedFrame, 1 / 30);
  }
  assert.equal(tracker.status, "locked");
  const cx = tracker.box.x + tracker.box.w * 0.5;
  assert.ok(Math.abs(cx - 0.48) < 0.06, `Expected re-acquire on true subject near x=0.48, got ${cx.toFixed(2)}`);
});





