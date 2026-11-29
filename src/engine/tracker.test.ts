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
  createReferenceViewFromFrame,
  fitBoxAroundPoint,
  initTrackerOnBox,
  MAX_MEMORY_VIEWS,
  memorizeCurrentView,
  removeReferenceViewFromTracker,
  resetLearnedViews,
  stepTracker,
  type FrameBuffer,
} from "./trackerCore";
import {
  createInitialMouseControllerState,
  DEFAULT_MOUSE_BRIDGE_CONFIG,
  isLocalhostBridgeUrl,
  stepMouseController,
} from "./mouseBridge";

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
