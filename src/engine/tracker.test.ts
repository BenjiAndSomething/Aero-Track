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
  fitBoxAroundPoint,
  initTrackerOnBox,
  memorizeCurrentView,
  resetLearnedViews,
  stepTracker,
  type FrameBuffer,
} from "./trackerCore";
import {
  computeMouseCommand,
  DEFAULT_MOUSE_BRIDGE_CONFIG,
  IDLE_MOUSE_COMMAND,
  isLocalhostWsUrl,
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

test("mouseBridge computes deadzone-filtered clamped deltas, stops safely when unlocked, and enforces localhost URLs", () => {
  assert.equal(isLocalhostWsUrl("ws://127.0.0.1:8765"), true);
  assert.equal(isLocalhostWsUrl("ws://localhost:8765"), true);
  assert.equal(isLocalhostWsUrl("ws://evil.example.com:8765"), false);
  assert.equal(isLocalhostWsUrl("http://127.0.0.1:8765"), false);

  const cfg = {
    ...DEFAULT_MOUSE_BRIDGE_CONFIG,
    armed: true,
    deadzonePx: 10,
    maxStepPx: 30,
    sensitivity: 1.5,
    smoothing: 0,
    minConfidence: 0.65,
  };

  // Within deadzone -> zero delta
  const inDeadzone = computeMouseCommand(
    { status: "locked", sourceX: 0.502, sourceY: 0.501, boxW: 0.1, boxH: 0.1, confidence: 0.9, peakMargin: 0.2, timestamp: 1 },
    IDLE_MOUSE_COMMAND,
    cfg,
    1920,
    1080
  );
  assert.equal(inDeadzone.active, true);
  assert.equal(inDeadzone.deltaX, 0);
  assert.equal(inDeadzone.deltaY, 0);

  // Far target -> clamped to maxStepPx
  const farTarget = computeMouseCommand(
    { status: "locked", sourceX: 0.95, sourceY: 0.5, boxW: 0.1, boxH: 0.1, confidence: 0.92, peakMargin: 0.25, timestamp: 2 },
    IDLE_MOUSE_COMMAND,
    cfg,
    1920,
    1080
  );
  assert.equal(farTarget.active, true);
  assert.ok(farTarget.deltaX > 0 && farTarget.deltaX <= 30.01);

  // Low confidence -> safety stop!
  const unsafe = computeMouseCommand(
    { status: "locked", sourceX: 0.8, sourceY: 0.5, boxW: 0.1, boxH: 0.1, confidence: 0.4, peakMargin: 0.05, timestamp: 3 },
    farTarget,
    cfg,
    1920,
    1080
  );
  assert.equal(unsafe.active, false);
  assert.equal(unsafe.deltaX, 0);
  assert.equal(unsafe.deltaY, 0);
});
