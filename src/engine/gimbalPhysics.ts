/**
 * Pure 3-axis virtual gimbal & viewport camera physics engine.
 * Models ActiveTrack, Pan Follow, FPV dynamic roll, and Rigid Lock modes
 * with deadzone hysteresis, critically damped smoothing, velocity look-ahead,
 * composition rule-of-thirds offsets, and auto-zoom framing.
 */

export type GimbalMode = "activeTrack" | "panFollow" | "fpv" | "lock";
export type FramingPreset = "center" | "thirdsLeft" | "thirdsRight";

export interface NormalizedBox {
  x: number; // Top-left X in sensor space [0..1]
  y: number; // Top-left Y in sensor space [0..1]
  w: number; // Width in sensor space (0..1]
  h: number; // Height in sensor space (0..1]
}

export interface GimbalConfig {
  mode: GimbalMode;
  framing: FramingPreset;
  smoothness: number; // 0 (instant/snappy) to 1 (heavy cinema inertia)
  deadzone: number; // 0 to 0.14 normalized sensor radius
  manualZoom: number; // 1.0 to 3.5
  autoZoom: boolean;
  leadLookAhead: number; // 0 to 0.6 seconds of predictive velocity framing
  ignoreHudEdges?: boolean; // Exclude outer HUD corners/strips during global Re-ID
}

export interface GimbalState {
  cx: number; // Optical viewport center X in sensor space [0..1]
  cy: number; // Optical viewport center Y in sensor space [0..1]
  vx: number; // Gimbal pan velocity (sensor units / sec)
  vy: number; // Gimbal tilt velocity (sensor units / sec)
  zoom: number; // Current optical zoom factor (>= 1.0)
  rollDeg: number; // Dynamic horizon bank angle for FPV mode
  panDeg: number; // Simulated yaw angle in degrees (-39..+39)
  tiltDeg: number; // Simulated pitch angle in degrees (-24..+24)
  cursorX: number; // Virtual magnetic pointer X in viewport space [0..1]
  cursorY: number; // Virtual magnetic pointer Y in viewport space [0..1]
}

export interface TrackingObservation {
  active: boolean;
  box: NormalizedBox;
  vx: number; // Target velocity X in sensor space / sec
  vy: number; // Target velocity Y in sensor space / sec
  confidence: number; // 0..1
}

export interface ViewportRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const DEFAULT_GIMBAL_CONFIG: GimbalConfig = {
  mode: "activeTrack",
  framing: "center",
  smoothness: 0.48,
  deadzone: 0.025,
  manualZoom: 1.9,
  autoZoom: true,
  leadLookAhead: 0.22,
  ignoreHudEdges: true,
};

export function createInitialGimbalState(initialZoom = 1.0): GimbalState {
  return {
    cx: 0.5,
    cy: 0.5,
    vx: 0,
    vy: 0,
    zoom: clamp(initialZoom, 1.0, 3.5),
    rollDeg: 0,
    panDeg: 0,
    tiltDeg: 0,
    cursorX: 0.5,
    cursorY: 0.5,
  };
}

export function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

/**
 * Returns the normalized viewport rectangle [x, y, w, h] inside the wide sensor [0..1].
 */
export function getViewportRect(state: GimbalState): ViewportRect {
  const z = Math.max(1.0, state.zoom);
  const w = 1 / z;
  const h = 1 / z;
  const halfW = w / 2;
  const halfH = h / 2;
  const cx = clamp(state.cx, halfW, 1 - halfW);
  const cy = clamp(state.cy, halfH, 1 - halfH);
  return {
    x: cx - halfW,
    y: cy - halfH,
    w,
    h,
  };
}

/**
 * Projects a sensor-space point [0..1] into current zoomed/panned viewport coordinates [0..1].
 */
export function sensorToViewport(
  sx: number,
  sy: number,
  state: GimbalState
): { x: number; y: number } {
  const rect = getViewportRect(state);
  return {
    x: (sx - rect.x) / rect.w,
    y: (sy - rect.y) / rect.h,
  };
}

/**
 * Projects a sensor-space bounding box into current viewport coordinates [0..1].
 */
export function sensorBoxToViewport(
  box: NormalizedBox,
  state: GimbalState
): NormalizedBox {
  const rect = getViewportRect(state);
  return {
    x: (box.x - rect.x) / rect.w,
    y: (box.y - rect.y) / rect.h,
    w: box.w / rect.w,
    h: box.h / rect.h,
  };
}

/**
 * Converts a user's pointer coordinate in viewport space [0..1] back to wide sensor space [0..1].
 */
export function viewportToSensor(
  vx: number,
  vy: number,
  state: GimbalState
): { x: number; y: number } {
  const rect = getViewportRect(state);
  return {
    x: clamp(rect.x + vx * rect.w, 0, 1),
    y: clamp(rect.y + vy * rect.h, 0, 1),
  };
}

/**
 * Steps the 3-axis virtual gimbal physics forward by dt seconds.
 */
export function stepGimbal(
  prev: GimbalState,
  target: TrackingObservation | null,
  config: GimbalConfig,
  dtRaw: number
): GimbalState {
  const dt = clamp(dtRaw, 0.001, 0.05);

  // Determine desired zoom
  let desiredZoom = 1.0;
  if (target && target.active) {
    if (config.autoZoom) {
      // Frame the target so its dominant dimension occupies ~17% of viewport height/width for cinematic context
      const maxDim = Math.max(target.box.w, target.box.h, 0.045);
      const idealZoom = clamp(0.17 / maxDim, 1.35, 2.45);
      // Blend user manual zoom preference subtly as bias
      const zoomBias = config.manualZoom / 1.9;
      desiredZoom = clamp(idealZoom * zoomBias, 1.25, 3.2);
    } else {
      desiredZoom = clamp(config.manualZoom, 1.0, 3.5);
    }
  } else {
    // When idle/unlocked, gracefully return to wide 1.0x sensor overview
    desiredZoom = 1.0;
  }

  // Smooth zoom transition
  const zoomRate = target && target.active ? 2.6 : 3.2;
  const zoomAlpha = 1 - Math.exp(-zoomRate * dt);
  const nextZoom = prev.zoom + (desiredZoom - prev.zoom) * zoomAlpha;

  // Compute desired optical center (cx, cy) in sensor space
  let desiredCx = 0.5;
  let desiredCy = 0.5;

  if (target && target.active) {
    const targetCx = target.box.x + target.box.w * 0.5;
    const targetCy = target.box.y + target.box.h * 0.5;

    // Velocity look-ahead pushes framing slightly ahead of moving subject like drone ActiveTrack
    const leadMultiplier =
      config.mode === "lock"
        ? 0.0
        : config.mode === "fpv"
          ? config.leadLookAhead * 1.25
          : config.leadLookAhead;
    const leadX = clamp(target.vx * leadMultiplier, -0.14, 0.14);
    const leadY = clamp(target.vy * leadMultiplier, -0.1, 0.1);

    // Composition offset (e.g. placing subject on left/right rule-of-thirds vertical line)
    // If subject should sit at x = 1/3 in viewport, viewport center shifts RIGHT by +(1/6) * viewportWidth
    const vpW = 1 / Math.max(1.0, nextZoom);
    let compOffsetX = 0;
    if (config.framing === "thirdsLeft") {
      compOffsetX = vpW / 6;
    } else if (config.framing === "thirdsRight") {
      compOffsetX = -vpW / 6;
    }

    desiredCx = targetCx + leadX + compOffsetX;
    desiredCy = targetCy + leadY;
  }

  // Apply deadzone hysteresis around current optical center when tracking
  let errX = desiredCx - prev.cx;
  let errY = desiredCy - prev.cy;

  if (target && target.active && config.mode !== "lock" && config.deadzone > 0) {
    const dist = Math.hypot(errX, errY);
    if (dist <= config.deadzone) {
      errX = 0;
      errY = 0;
    } else {
      // Soft shoulder beyond deadzone to avoid harsh steps
      const scale = (dist - config.deadzone) / dist;
      errX *= scale;
      errY *= scale;
    }
  }

  // Mode-specific axis responsiveness
  const baseStiffness =
    config.mode === "lock"
      ? 20.0
      : config.mode === "fpv"
        ? 13.5
        : lerp(14.0, 3.2, clamp(config.smoothness, 0, 1));

  const stiffnessX = baseStiffness;
  const stiffnessY =
    config.mode === "panFollow" ? baseStiffness * 0.22 : baseStiffness;

  // Critically damped spring step: a = k * err - 2 * sqrt(k) * v
  const dampingX = 2 * Math.sqrt(stiffnessX);
  const dampingY = 2 * Math.sqrt(stiffnessY);

  const ax = stiffnessX * errX - dampingX * prev.vx;
  const ay = stiffnessY * errY - dampingY * prev.vy;

  let nextVx = prev.vx + ax * dt;
  let nextVy = prev.vy + ay * dt;

  // Clamp extreme velocities for stability
  const maxVel = 3.0;
  nextVx = clamp(nextVx, -maxVel, maxVel);
  nextVy = clamp(nextVy, -maxVel, maxVel);

  const halfW = 0.5 / Math.max(1.0, nextZoom);
  const halfH = 0.5 / Math.max(1.0, nextZoom);

  let nextCx = prev.cx + nextVx * dt;
  let nextCy = prev.cy + nextVy * dt;

  // Hard clamp inside sensor boundaries so viewport never leaves the image frame
  const clampedCx = clamp(nextCx, halfW, 1 - halfW);
  const clampedCy = clamp(nextCy, halfH, 1 - halfH);
  if (clampedCx !== nextCx) nextVx *= 0.25;
  if (clampedCy !== nextCy) nextVy *= 0.25;
  nextCx = clampedCx;
  nextCy = clampedCy;

  // Dynamic FPV roll proportional to lateral pan velocity
  const desiredRoll =
    target && target.active && config.mode === "fpv"
      ? clamp(-nextVx * 18, -7.5, 7.5)
      : 0;
  const rollAlpha = 1 - Math.exp(-7.5 * dt);
  const nextRoll = prev.rollDeg + (desiredRoll - prev.rollDeg) * rollAlpha;

  // Compute simulated physical gimbal pan/tilt telemetry angles (78° H-FOV / 48° V-FOV)
  const rawPanDeg = (nextCx - 0.5) * 78;
  const rawTiltDeg = -(nextCy - 0.5) * 48;
  const panDeg = Math.abs(rawPanDeg) < 0.05 ? 0 : rawPanDeg;
  const tiltDeg = Math.abs(rawTiltDeg) < 0.05 ? 0 : rawTiltDeg;

  // Compute virtual magnetic tracking pointer position in viewport space [0..1]
  let desiredCursorX = 0.5;
  let desiredCursorY = 0.5;
  const nextStateInterim: GimbalState = {
    cx: nextCx,
    cy: nextCy,
    vx: nextVx,
    vy: nextVy,
    zoom: nextZoom,
    rollDeg: nextRoll,
    panDeg,
    tiltDeg,
    cursorX: prev.cursorX,
    cursorY: prev.cursorY,
  };

  if (target && target.active) {
    const proj = sensorToViewport(
      target.box.x + target.box.w * 0.5,
      target.box.y + target.box.h * 0.5,
      nextStateInterim
    );
    desiredCursorX = clamp(proj.x, 0.02, 0.98);
    desiredCursorY = clamp(proj.y, 0.02, 0.98);
  }

  const cursorAlpha = 1 - Math.exp(-22 * dt);
  const cursorX = prev.cursorX + (desiredCursorX - prev.cursorX) * cursorAlpha;
  const cursorY = prev.cursorY + (desiredCursorY - prev.cursorY) * cursorAlpha;

  return {
    ...nextStateInterim,
    cursorX,
    cursorY,
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
