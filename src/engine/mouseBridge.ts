/**
 * Anti-Wobble Closed-Loop Mouse Control Law & Self-Contained Local OS Console (`aerotrack_local.py`).
 *
 * Control architecture engineered specifically for delayed game screen-capture loops (~50-100ms):
 *  1. One-Euro adaptive low-pass filter on target trajectory (zero micro-jitter at low speed,
 *     low latency when target accelerates)
 *  2. Movement threshold + dual-threshold hysteresis deadzone (mouse stays completely still
 *     until the subject moves beyond threshold or leaves the calm zone)
 *  3. Smith-predictor in-flight compensation + PD derivative braking (prevents latency-induced
 *     pendulum "wobble" by braking BEFORE crossing center)
 *  4. Progressive non-linear curve + slew-rate acceleration limiter (cinema-gimbal smoothness)
 *  5. Physical user mouse hand-override detection via Windows WH_MOUSE_LL (LLMHF_INJECTED == 0)
 *     so manual mouse movements instantly take priority without fighting the user
 */

import { clamp } from "./gimbalPhysics";
import type { LiveTrackFrame } from "../types/tracking";

export type MouseControlMode = "relative_fps" | "absolute_cursor";

export interface HotkeyBindings {
  correctAuto: string;
  blacklist: string;
  pause: string;
  correctCursor: string;
  correctCenter: string;
  useMouse4: boolean;
}

export const DEFAULT_HOTKEY_BINDINGS: HotkeyBindings = {
  correctAuto: "NUMPAD1",
  blacklist: "NUMPAD2",
  pause: "NUMPAD3",
  correctCursor: "NUMPAD4",
  correctCenter: "NUMPAD5",
  useMouse4: true,
};

export interface MouseBridgeConfig {
  armed: boolean;
  mode: MouseControlMode;
  bridgeUrl: string;
  sensitivity: number; // 0.15 .. 2.0 (default 0.65 for calm non-nauseating tracking)
  smoothing: number; // 0.0 .. 0.85 (One-Euro softness)
  deadzonePx: number; // 4 .. 60 (calm inner zone in screen px)
  minMotionPx: number; // 1 .. 25 (minimum target displacement before waking mouse)
  antiWobble: number; // 0.0 .. 1.0 (Smith-predictor + PD derivative brake strength)
  maxStepPx: number; // 6 .. 60 (per-frame speed cap)
  minConfidence: number; // 0.50 .. 0.90
  invertY: boolean;
  aimOffsetY: number; // -0.25 .. +0.25 relative to box height
  hotkeys?: HotkeyBindings;
}

export const DEFAULT_MOUSE_BRIDGE_CONFIG: MouseBridgeConfig = {
  armed: false,
  mode: "relative_fps",
  bridgeUrl: "http://127.0.0.1:8765",
  sensitivity: 0.65,
  smoothing: 0.45,
  deadzonePx: 16,
  minMotionPx: 5,
  antiWobble: 0.65,
  maxStepPx: 22,
  minConfidence: 0.62,
  invertY: false,
  aimOffsetY: 0,
  hotkeys: { ...DEFAULT_HOTKEY_BINDINGS },
};

export interface MouseControllerState {
  initialized: boolean;
  // One-Euro filtered target coordinates in screen [0..1]
  filtX: number;
  filtY: number;
  filtVx: number;
  filtVy: number;
  lastTimestamp: number;
  // Dual-threshold hysteresis & movement threshold state
  engaged: boolean;
  anchorX: number;
  anchorY: number;
  // Smith-predictor in-flight command accumulator (virtual screen px)
  pendingX: number;
  pendingY: number;
  // Previous error for PD derivative brake
  prevErrX: number;
  prevErrY: number;
  // Previous output deltas for slew-rate acceleration limiting
  prevDx: number;
  prevDy: number;
}

export function createInitialMouseControllerState(): MouseControllerState {
  return {
    initialized: false,
    filtX: 0.5,
    filtY: 0.5,
    filtVx: 0,
    filtVy: 0,
    lastTimestamp: 0,
    engaged: false,
    anchorX: 0.5,
    anchorY: 0.5,
    pendingX: 0,
    pendingY: 0,
    prevErrX: 0,
    prevErrY: 0,
    prevDx: 0,
    prevDy: 0,
  };
}

export interface MouseCommand {
  active: boolean;
  engaged: boolean; // true when actively moving mouse (past threshold/deadzone)
  mode: MouseControlMode;
  normX: number; // 0..1 smoothed target screen position
  normY: number;
  deltaX: number; // signed pixel delta for relative 3D camera movement
  deltaY: number;
  offsetPx: number; // radial distance from center crosshair in virtual screen px
  confidence: number;
}

export const IDLE_MOUSE_COMMAND: MouseCommand = {
  active: false,
  engaged: false,
  mode: "relative_fps",
  normX: 0.5,
  normY: 0.5,
  deltaX: 0,
  deltaY: 0,
  offsetPx: 0,
  confidence: 0,
};

/**
 * Validates that a bridge URL strictly targets loopback localhost over HTTP/HTTPS.
 */
export function isLocalhostBridgeUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function lowPassAlpha(dt: number, cutoffHz: number): number {
  const tau = 1 / (2 * Math.PI * Math.max(0.05, cutoffHz));
  return 1 / (1 + tau / Math.max(0.004, dt));
}

/**
 * Pure anti-wobble control law converting a tracked frame + persistent controller state
 * into smooth, non-oscillating OS mouse commands.
 *
 * Returns BOTH the updated `command` and next immutable `state`.
 */
export function stepMouseController(
  frame: LiveTrackFrame,
  prevState: MouseControllerState,
  config: MouseBridgeConfig,
  virtualWidth = 1920,
  virtualHeight = 1080,
  userOverrideActive = false
): { command: MouseCommand; state: MouseControllerState } {
  const lockedAndConfident =
    frame.status === "locked" &&
    frame.confidence >= config.minConfidence &&
    !userOverrideActive;

  if (!lockedAndConfident) {
    const resetState: MouseControllerState = {
      ...createInitialMouseControllerState(),
      filtX: prevState.filtX,
      filtY: prevState.filtY,
      anchorX: prevState.filtX,
      anchorY: prevState.filtY,
      lastTimestamp: frame.timestamp,
    };
    return {
      command: {
        active: false,
        engaged: false,
        mode: config.mode,
        normX: prevState.filtX,
        normY: prevState.filtY,
        deltaX: 0,
        deltaY: 0,
        offsetPx: 0,
        confidence: frame.confidence,
      },
      state: resetState,
    };
  }

  const rawX = clamp(frame.sourceX, 0, 1);
  const rawY = clamp(frame.sourceY + config.aimOffsetY * frame.boxH, 0, 1);

  const dtSec = prevState.initialized
    ? clamp((frame.timestamp - prevState.lastTimestamp) / 1000, 0.008, 0.1)
    : 1 / 30;

  // 1. One-Euro adaptive low-pass filter on the subject's trajectory
  let filtX = rawX;
  let filtY = rawY;
  let filtVx = 0;
  let filtVy = 0;

  if (prevState.initialized) {
    const rawVx = (rawX - prevState.filtX) / dtSec;
    const rawVy = (rawY - prevState.filtY) / dtSec;
    const dAlpha = lowPassAlpha(dtSec, 2.2);
    filtVx = prevState.filtVx + dAlpha * (rawVx - prevState.filtVx);
    filtVy = prevState.filtVy + dAlpha * (rawVy - prevState.filtVy);

    const speedNorm = Math.hypot(filtVx, filtVy);
    // Lower minCutoff when smoothing slider is higher -> calmer trajectory
    const minCutoff = 2.8 - clamp(config.smoothing, 0, 0.85) * 2.2; // 0.93..2.8 Hz
    const beta = 4.5 * (1 - config.smoothing * 0.55);
    const cutoff = minCutoff + beta * speedNorm;
    const alpha = lowPassAlpha(dtSec, cutoff);

    filtX = prevState.filtX + alpha * (rawX - prevState.filtX);
    filtY = prevState.filtY + alpha * (rawY - prevState.filtY);
  }

  // 2. Error relative to screen center (in virtual pixels)
  const errX = (filtX - 0.5) * virtualWidth;
  const errY = (filtY - 0.5) * virtualHeight * (config.invertY ? -1 : 1);
  const radialPx = Math.hypot(errX, errY);

  // Distance moved since last settled anchor (User's movement threshold!)
  const anchorX = prevState.initialized ? prevState.anchorX : filtX;
  const anchorY = prevState.initialized ? prevState.anchorY : filtY;
  const movedFromAnchorPx = Math.hypot(
    (filtX - anchorX) * virtualWidth,
    (filtY - anchorY) * virtualHeight
  );

  // 3. Dual-threshold hysteresis + minimum movement gate
  // Mouse stays completely motionless while settled until target either moves > minMotionPx
  // AND lies outside the wake deadzone, OR strays far from center.
  const wakeRadius = config.deadzonePx + Math.max(4, config.minMotionPx * 1.1);
  const stopRadius = Math.max(2, config.deadzonePx * 0.75);

  let engaged = prevState.engaged;
  let nextAnchorX = anchorX;
  let nextAnchorY = anchorY;

  if (config.mode === "absolute_cursor") {
    // In 2D cursor mode, only move cursor when subject moved > minMotionPx from cursor anchor
    if (!engaged) {
      if (movedFromAnchorPx >= config.minMotionPx) {
        engaged = true;
      }
    } else if (movedFromAnchorPx < Math.max(1.5, config.minMotionPx * 0.45)) {
      engaged = false;
      nextAnchorX = filtX;
      nextAnchorY = filtY;
    }
    if (engaged) {
      nextAnchorX = filtX;
      nextAnchorY = filtY;
    }
  } else {
    // In 3D relative camera mode, require target to actually move past threshold or exceed wake zone
    if (!engaged) {
      if (
        (radialPx > wakeRadius && movedFromAnchorPx >= config.minMotionPx) ||
        radialPx > wakeRadius * 2.2
      ) {
        engaged = true;
      }
    } else if (radialPx <= stopRadius) {
      engaged = false;
      nextAnchorX = filtX;
      nextAnchorY = filtY;
    }
  }

  // Decay Smith-predictor in-flight command accumulator (simulates ~2-3 frames capture lag)
  const pendingDecay = Math.pow(0.08, dtSec * 3.2); // decays ~50% per 33ms frame
  const decayedPendingX = prevState.pendingX * pendingDecay;
  const decayedPendingY = prevState.pendingY * pendingDecay;

  let deltaX = 0;
  let deltaY = 0;
  let nextPendingX = decayedPendingX;
  let nextPendingY = decayedPendingY;

  if (engaged && config.mode === "relative_fps") {
    // 4. Smith-predictor in-flight compensation: subtract mouse motion already sent
    // in the last 2-3 frames that hasn't shown up in screen capture yet!
    const latencyWeight = config.antiWobble * 2.6;
    const predErrX = errX - decayedPendingX * latencyWeight;
    const predErrY = errY - decayedPendingY * latencyWeight;

    // 5. PD Derivative Brake: if target is already closing in rapidly toward center, brake early!
    const errVelX = prevState.initialized
      ? (errX - prevState.prevErrX) / dtSec
      : 0;
    const errVelY = prevState.initialized
      ? (errY - prevState.prevErrY) / dtSec
      : 0;
    const kd = 0.045 * config.antiWobble;
    const pdErrX = predErrX + errVelX * kd;
    const pdErrY = predErrY + errVelY * kd;

    const pdMag = Math.hypot(pdErrX, pdErrY);
    if (pdMag > stopRadius) {
      // 6. Progressive non-linear response curve: ultra-gentle near center, smoother far out
      const excess = pdMag - stopRadius;
      const normExcess = Math.min(1, excess / 260);
      const shaped = Math.pow(normExcess, 1.32) * 260 + Math.max(0, excess - 260);
      const scale = (shaped / pdMag) * 0.095 * config.sensitivity;

      let targetDx = pdErrX * scale;
      let targetDy = pdErrY * scale;

      // Never push in the OPPOSITE direction of the actual sign of raw error (prevents reverse kick!)
      if (targetDx * errX < 0) targetDx = 0;
      if (targetDy * errY < 0) targetDy = 0;

      // Cap maximum velocity
      const mag = Math.hypot(targetDx, targetDy);
      if (mag > config.maxStepPx && mag > 0) {
        const cap = config.maxStepPx / mag;
        targetDx *= cap;
        targetDy *= cap;
      }

      // 7. Slew-rate acceleration limiter (eliminates sudden jerky jumps / nausea)
      const maxAccel = Math.max(2.5, config.maxStepPx * 0.28);
      const diffX = targetDx - prevState.prevDx;
      const diffY = targetDy - prevState.prevDy;
      const diffMag = Math.hypot(diffX, diffY);
      if (diffMag > maxAccel && diffMag > 0) {
        const aCap = maxAccel / diffMag;
        deltaX = prevState.prevDx + diffX * aCap;
        deltaY = prevState.prevDy + diffY * aCap;
      } else {
        deltaX = targetDx;
        deltaY = targetDy;
      }
    } else {
      // Smoothly bleed velocity to zero when settled
      deltaX = prevState.prevDx * 0.35;
      deltaY = prevState.prevDy * 0.35;
    }

    // Sub-pixel noise floor
    deltaX = Math.abs(deltaX) < 0.25 ? 0 : Number(deltaX.toFixed(2));
    deltaY = Math.abs(deltaY) < 0.25 ? 0 : Number(deltaY.toFixed(2));

    nextPendingX = decayedPendingX + deltaX;
    nextPendingY = decayedPendingY + deltaY;
  } else {
    // Calmly decay previous velocity to zero when disengaged
    deltaX = 0;
    deltaY = 0;
  }

  return {
    command: {
      active: true,
      engaged,
      mode: config.mode,
      normX: filtX,
      normY: filtY,
      deltaX,
      deltaY,
      offsetPx: Math.round(radialPx),
      confidence: frame.confidence,
    },
    state: {
      initialized: true,
      filtX,
      filtY,
      filtVx,
      filtVy,
      lastTimestamp: frame.timestamp,
      engaged,
      anchorX: nextAnchorX,
      anchorY: nextAnchorY,
      pendingX: nextPendingX,
      pendingY: nextPendingY,
      prevErrX: errX,
      prevErrY: errY,
      prevDx: deltaX,
      prevDy: deltaY,
    },
  };
}

/**
 * Generates the standalone HTML UI served directly by `aerotrack_local.py` on http://127.0.0.1:8765.
 * v4 includes:
 *  - Continuous Adaptive Scale & Aspect-Ratio Tracking (0.40x..2.40x) with Foreground-vs-Ring Contrast
 *  - Directional Edge Gradients + Discriminative Histogram + ZNCC Lighting Invariance
 *  - 16-View Event-Driven Zero-Duplicate Memory (saves ONLY on motion/angle, scale, or true pose novelty)
 *  - Custom Reference Photo Upload (`Carica Foto Soggetto`) + Search-by-Photo + Live Thumbnail Gallery
 *  - Anti-Wobble One-Euro + Hysteresis Deadzone + Smith-Predictor + PD Brake + Physical Hand Override
 */
function buildStandaloneLocalHtml(): string {
  return `<!doctype html>
<html lang="it">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>AeroTrack Locale v8.1 — Anti-Autoavvelenamento, 48 Slot &amp; NumPad</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: #090C11; color: #F1F5F9; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; min-height: 100vh; display: flex; flex-direction: column; }
  header { height: 50px; padding: 0 20px; background: #0D1118; border-bottom: 1px solid #1E2736; display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  .brand { font-weight: 700; font-size: 15px; letter-spacing: -0.02em; color: #F8FAFC; }
  .badge { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 12px; color: #10B981; }
  .badge.paused { color: #F59E0B; }
  .badge.hand { color: #38BDF8; }
  main { flex: 1; display: flex; gap: 14px; padding: 14px; max-width: 1620px; width: 100%; margin: 0 auto; }
  .stage { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
  .viewport { position: relative; background: #0D1118; border: 1px solid #1E2736; border-radius: 8px; overflow: hidden; aspect-ratio: 16/9; }
  canvas { width: 100%; height: 100%; display: block; cursor: crosshair; }
  .overlay { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; background: rgba(9,12,17,0.88); text-align: center; padding: 24px; }
  .overlay.hidden { display: none; }
  .overlay h2 { font-size: 16px; font-weight: 600; }
  .overlay p { font-size: 12px; color: #94A3B8; max-width: 500px; line-height: 1.5; }
  .toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 12px; background: #111620; border: 1px solid #1E2736; border-radius: 8px; }
  .btn-row { display: flex; flex-wrap: wrap; gap: 7px; align-items: center; }
  button { font: inherit; font-size: 12px; font-weight: 600; padding: 6px 11px; border-radius: 6px; border: 1px solid #1E2736; background: #0D1118; color: #E2E8F0; cursor: pointer; transition: 0.15s; white-space: nowrap; }
  button:hover:not(:disabled) { border-color: #475569; }
  button:disabled { opacity: 0.42; cursor: not-allowed; }
  button.primary { background: #F59E0B; color: #090C11; border-color: #F59E0B; }
  button.primary:hover:not(:disabled) { background: #FBBF24; }
  button.sky { background: rgba(56,189,248,0.13); color: #7DD3FC; border-color: rgba(56,189,248,0.42); }
  button.sky:hover:not(:disabled) { background: rgba(56,189,248,0.22); }
  button.emerald { background: rgba(16,185,129,0.15); color: #6EE7B7; border-color: rgba(16,185,129,0.45); }
  button.emerald:hover:not(:disabled) { background: rgba(16,185,129,0.24); }
  button.danger { background: rgba(244,63,94,0.14); color: #FDA4AF; border-color: rgba(244,63,94,0.4); }
  button.active { background: rgba(245,158,11,0.15); color: #FCD34D; border-color: rgba(245,158,11,0.7); }
  aside { width: 382px; flex-shrink: 0; background: #111620; border: 1px solid #1E2736; border-radius: 8px; padding: 14px; display: flex; flex-direction: column; gap: 11px; max-height: calc(100vh - 78px); overflow-y: auto; }
  .sec { display: flex; flex-direction: column; gap: 7px; padding-bottom: 10px; border-bottom: 1px solid #1E2736; }
  .sec:last-child { border-bottom: none; padding-bottom: 0; }
  .sec-head { display: flex; justify-content: space-between; align-items: baseline; font-size: 12px; font-weight: 600; color: #CBD5E1; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-variant-numeric: tabular-nums; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 7px; }
  .metric { display: flex; flex-direction: column; gap: 2px; }
  .metric span:first-child { font-size: 11px; color: #64748B; }
  .metric span:last-child { font-size: 12.5px; font-weight: 600; }
  .field { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
  .field-row { display: flex; justify-content: space-between; color: #CBD5E1; }
  input[type=range] { width: 100%; accent-color: #F59E0B; }
  .switch-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 12px; }
  .switch-row small { display: block; font-size: 11px; color: #64748B; margin-top: 2px; }
  input[type=checkbox] { width: 18px; height: 18px; accent-color: #10B981; cursor: pointer; }
  .hint { font-size: 11px; color: #94A3B8; line-height: 1.45; }
  .hk-rows { display: flex; flex-direction: column; gap: 5px; }
  .hk-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; background: #0D1118; border: 1px solid #1E2736; border-radius: 5px; padding: 4px 7px; font-size: 11px; color: #CBD5E1; }
  .hk-row select { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10.5px; font-weight: 600; color: #FCD34D; background: #141C2B; border: 1px solid #2A364B; padding: 3px 6px; width: 112px; }
  .gallery { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; max-height: 126px; overflow-y: auto; padding-right: 2px; }
  .neg-gallery { display: grid; grid-template-columns: repeat(5, 1fr); gap: 5px; max-height: 118px; overflow-y: auto; padding-right: 2px; }
  .vcard { position: relative; background: #0B0F17; border: 1px solid #1E2736; border-radius: 5px; padding: 3px; display: flex; flex-direction: column; align-items: center; gap: 3px; }
  .vcard.photo { border-color: rgba(56,189,248,0.55); }
  .vcard.corr { border-color: rgba(245,158,11,0.7); }
  .vcard.neg { border-color: rgba(244,63,94,0.45); background: rgba(244,63,94,0.06); }
  .vcard.active { border-color: #10B981; }
  .vcard img { width: 100%; aspect-ratio: 1/1; object-fit: cover; border-radius: 3px; display: block; }
  .vcard span { font-size: 9.5px; color: #CBD5E1; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vcard.neg span { color: #FDA4AF; }
  .vcard .del { position: absolute; top: -4px; right: -4px; width: 16px; height: 16px; padding: 0; border-radius: 99px; font-size: 10px; line-height: 14px; background: #0D1118; border: 1px solid #475569; color: #CBD5E1; }
  .vcard .del:hover { color: #FB7185; border-color: #FB7185; }
  .tabs { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; padding-bottom: 8px; border-bottom: 1px solid #1E2736; }
  .tab-pane.hidden { display: none; }
  .legend { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 7px 12px; background: #0D1118; border: 1px solid #1E2736; border-radius: 8px; font-size: 11px; color: #94A3B8; }
  .legend-item { display: inline-flex; align-items: center; gap: 6px; }
  .swatch { width: 10px; height: 5px; border-radius: 1px; display: inline-block; }
  .win-row { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px; }
  .kpi-card { background: #0D1118; border: 1px solid #1E2736; border-radius: 6px; padding: 7px 9px; display: flex; flex-direction: column; gap: 2px; }
  .kpi-card small { font-size: 10px; color: #64748B; }
  .kpi-card strong { font-size: 14px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .chart-box { background: #0D1118; border: 1px solid #1E2736; border-radius: 6px; padding: 6px; }
  #logChart { width: 100%; height: 96px; display: block; cursor: default; }
  .ev-list { max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; gap: 5px; }
  .ev-item { background: #0D1118; border: 1px solid #1E2736; border-left-width: 3px; border-radius: 5px; padding: 6px 8px; font-size: 11px; display: flex; flex-direction: column; gap: 2px; }
  .ev-top { display: flex; justify-content: space-between; gap: 6px; font-weight: 600; color: #F1F5F9; }
  .ev-meta { font-size: 10px; color: #64748B; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
  .grid3 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  select, input[type=text] { font: inherit; font-size: 11.5px; padding: 5px 8px; border-radius: 6px; border: 1px solid #243044; background: #0D1118; color: #F1F5F9; outline: none; min-width: 0; }
  select:focus, input[type=text]:focus { border-color: #F59E0B; }
  .prof-bar { display: flex; flex-direction: column; gap: 7px; padding-bottom: 10px; border-bottom: 1px solid #1E2736; }
  .prof-row { display: flex; gap: 6px; align-items: center; }
  .prof-form { display: flex; flex-direction: column; gap: 6px; padding: 8px; background: #0B0F17; border: 1px solid rgba(245,158,11,0.4); border-radius: 6px; }
  .prof-form.hidden { display: none; }
  @media (max-width: 960px) { main { flex-direction: column; } aside { width: 100%; max-height: none; } }
</style>
</head>
<body>
<header>
  <div class="brand">AeroTrack Locale · v8.1 Anti-Impostore &amp; NumPad</div>
  <div id="bridgeStatus" class="badge">Bridge Attivo · Num 1 / Num 2 / Num 3</div>
</header>
<main>
  <section class="stage">
    <div class="viewport">
      <canvas id="view" width="1280" height="720"></canvas>
      <div id="overlay" class="overlay">
        <h2>Seleziona la finestra del gioco o lo schermo</h2>
        <p>Motore v8.1 protetto da auto-avvelenamento con Blacklist 48 slot, scoring relativo anti-sfondo 3D e tasti rapidi NumPad (<strong style="color:#FCD34D">Num 1</strong> Correggi · <strong style="color:#FDA4AF">Num 2</strong> Blocca Impostore · <strong style="color:#CBD5E1">Num 3</strong> Pausa).</p>
        <div class="btn-row">
          <button id="btnStartOverlay" class="primary">Seleziona Gioco / Schermo</button>
          <button id="btnPhotoOverlay" class="sky">Carica Foto Soggetto</button>
        </div>
      </div>
    </div>
    <div class="toolbar">
      <div class="btn-row">
        <button id="btnShare" class="primary">Cambia Gioco / Finestra</button>
        <button id="btnStop" disabled>Interrompi</button>
        <button id="btnSaveView" disabled>Salva Vista Ora</button>
        <button id="btnUploadPhotos" class="sky">Carica Foto Soggetto</button>
        <button id="btnSearchPhotos" class="emerald" disabled>Cerca da Foto</button>
      </div>
      <div class="btn-row">
        <button id="btnMarkError" class="danger" disabled>Blocca Impostore (Num 2)</button>
        <button id="btnResetMem" disabled>Azzera Auto</button>
        <button id="btnUnlock" class="danger" disabled>Sblocca (Esc)</button>
      </div>
    </div>
    <div class="legend" aria-label="Legenda colori riquadro tracking">
      <strong style="color:#CBD5E1">Colori riquadro:</strong>
      <span class="legend-item"><span class="swatch" style="background:#10B981"></span>Ottimale</span>
      <span class="legend-item"><span class="swatch" style="background:#F59E0B"></span>Bassa conf.</span>
      <span class="legend-item"><span class="swatch" style="background:#38BDF8"></span>Nuova vista AI</span>
      <span class="legend-item"><span class="swatch" style="background:#F97316"></span>Ricerca</span>
      <span class="legend-item"><span class="swatch" style="background:#F43F5E"></span>Perso / Impostore</span>
      <span class="legend-item"><span class="swatch" style="background:#A78BFA"></span><span id="legPauseTxt">Mano / Pausa Num 3</span></span>
    </div>
  </section>

  <aside>
    <div class="prof-bar" id="profBar">
      <div class="sec-head">
        <span>Profili &amp; Sessioni (Salvati su PC)</span>
        <div class="btn-row" style="gap:4px">
          <button id="btnNewSessSame" style="padding:2px 6px;font-size:10px" title="Archivia log attuale e avvia nuova sessione sullo stesso profilo">Nuova Sess.</button>
          <button id="btnProfExp" style="padding:2px 6px;font-size:10px" title="Esporta profilo in JSON">Esp.</button>
          <button id="btnProfImp" style="padding:2px 6px;font-size:10px" title="Importa profilo da JSON">Imp.</button>
          <button id="btnProfDel" class="danger" style="padding:2px 6px;font-size:10px" title="Elimina profilo attivo" disabled>Elim.</button>
        </div>
      </div>
      <div class="prof-row">
        <select id="profSelect" aria-label="Profilo attivo" style="flex:1"></select>
        <button id="btnProfSave" class="emerald" style="padding:5px 9px">Salva</button>
        <button id="btnProfNewToggle" style="padding:5px 9px;color:#FCD34D">Nuovo</button>
      </div>
      <div class="sec-head" style="font-size:10.5px;color:#94A3B8;font-weight:400">
        <span id="profMeta" class="mono" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Profilo Predefinito · Sessione Live</span>
        <span id="profDiskStatus" class="mono" style="color:#10B981">PC OK</span>
      </div>
      <form id="profCreateForm" class="prof-form hidden">
        <span style="font-size:11px;font-weight:600;color:#FCD34D">Nuovo Profilo &amp; Sessione Separata</span>
        <input id="inpProfName" type="text" placeholder="Nome profilo (es. Roblox - Boss)" required />
        <input id="inpProfApp" type="text" placeholder="Gioco / App (es. Roblox, Valorant)" />
        <div class="prof-row">
          <button type="submit" class="primary" style="flex:1">Crea Profilo &amp; Avvia</button>
          <button id="btnProfCancel" type="button">Annulla</button>
        </div>
      </form>
      <input id="fileImportProf" type="file" accept=".json,application/json" style="display:none" />
    </div>

    <div class="tabs" role="tablist">
      <button id="tabCtrl" class="active" role="tab" aria-selected="true">Controllo &amp; AI</button>
      <button id="tabLog" role="tab" aria-selected="false">Log &amp; Grafico</button>
    </div>

    <div id="paneCtrl" class="tab-pane" style="display:flex;flex-direction:column;gap:11px">
      <div class="sec">
        <div class="sec-head">
          <span>Telemetria v8.1</span>
          <span id="statusText" class="mono" style="color:#94A3B8">Pronto</span>
        </div>
        <div class="grid2">
          <div class="metric"><span>Confidenza</span><span id="mConf" class="mono">--%</span></div>
          <div class="metric"><span>Memoria Aspetti</span><span id="mMem" class="mono">0/16</span></div>
          <div class="metric"><span>Scala / Distanza</span><span id="mScale" class="mono" style="color:#E2E8F0">1.00x · Stabile</span></div>
          <div class="metric"><span>Impostori Bloccati</span><span id="mNeg" class="mono" style="color:#FDA4AF">0/48 · 0 corr.</span></div>
        </div>
      </div>

      <div class="sec">
        <div class="sec-head">
          <span>Tasti In-Game (NumPad · Zero Conflitti F1-F12)</span>
        </div>
        <div class="hk-rows">
          <div class="hk-row"><span>Correggi Auto (3D Centro / 2D Cursore)</span><select id="hkCorrectAuto" aria-label="Tasto Correggi Auto"></select></div>
          <div class="hk-row"><span>Blocca Impostore &amp; Cerca</span><select id="hkBlacklist" aria-label="Tasto Blocca Impostore"></select></div>
          <div class="hk-row"><span>Pausa / Riprendi Mouse OS</span><select id="hkPause" aria-label="Tasto Pausa Mouse"></select></div>
          <div class="hk-row"><span>Forza Correggi su Cursore</span><select id="hkCorrectCursor" aria-label="Tasto Correggi Cursore"></select></div>
          <div class="hk-row"><span>Forza Correggi su Centro 3D</span><select id="hkCorrectCenter" aria-label="Tasto Correggi Centro 3D"></select></div>
        </div>
        <div class="switch-row">
          <span>Usa anche tasto laterale Mouse4 (Auto)</span>
          <input id="chkMouse4" type="checkbox" checked />
        </div>
        <div class="switch-row">
          <span>Beep audio di conferma in gioco</span>
          <input id="chkBeep" type="checkbox" checked />
        </div>
        <div class="switch-row">
          <div>
            <span>Ignora bordi / HUD in Re-ID</span>
            <small>Evita falsi agganci su chat, minimappa e menu agli angoli</small>
          </div>
          <input id="chkIgnoreHud" type="checkbox" checked />
        </div>
      </div>

      <div class="sec">
        <div class="sec-head">
          <span>Blacklist Impostori (<span id="negCountHead" class="mono">0/48</span>)</span>
          <button id="btnClearNeg" style="padding:2px 7px;font-size:10px" disabled>Azzera Tutti</button>
        </div>
        <div id="negGalleryWrap" class="neg-gallery"></div>
        <p id="negGalleryEmpty" class="hint">Nessun impostore memorizzato. Premi <strong style="color:#FDA4AF">Num 2</strong> in gioco (o <strong style="color:#FCD34D">Num 1</strong> / Shift+Click sul vero soggetto) per bloccare e vedere qui le miniature rifiutate.</p>
      </div>

      <div class="sec">
        <div class="sec-head">
          <span>Memoria Multi-Vista &amp; Foto AI</span>
          <span id="mDelta" class="mono" style="color:#F59E0B">0.0 / 0.0 px</span>
        </div>
        <div id="galleryWrap" class="gallery"></div>
        <p id="galleryEmpty" class="hint">Salva solo su cambi reali di posa, direzione o distanza (0 doppioni). Carica foto del soggetto o correggi in gioco per insegnare all&apos;AI.</p>
        <input id="filePhotos" type="file" accept="image/*" multiple style="display:none" />
      </div>

      <div class="sec">
        <div class="switch-row">
          <div>
            <strong style="color:#F8FAFC">Abilita Input Mouse OS Reale</strong>
            <small>Stato motore: <span id="mEngage" class="mono">FERMO</span> · <span id="armPauseHint">Num 3</span> = pausa</small>
          </div>
          <input id="chkArmed" type="checkbox" />
        </div>
      </div>

      <div class="sec">
        <div class="sec-head"><span>Modalità Controllo Gioco</span></div>
        <div class="grid2">
          <button id="modeRel" class="active">Camera 3D (Relativo)</button>
          <button id="modeAbs">Cursore 2D (Assoluto)</button>
        </div>
        <p id="modeDesc" class="hint">Inseguimento morbido con freno predittivo PD (SendInput) e compensazione ritardo.</p>
      </div>

      <div class="sec">
        <div class="field">
          <div class="field-row"><span>Soglia Movimento Soggetto</span><span id="vMinM" class="mono">5 px</span></div>
          <input id="rMinM" type="range" min="1" max="24" step="1" value="5" />
        </div>
        <div class="field">
          <div class="field-row"><span>Zona Calma Centro (Isteresi)</span><span id="vDead" class="mono">16 px</span></div>
          <input id="rDead" type="range" min="4" max="60" step="2" value="16" />
        </div>
        <div class="field">
          <div class="field-row"><span>Freno Anti-Wobble (PD)</span><span id="vAntiW" class="mono">65%</span></div>
          <input id="rAntiW" type="range" min="0" max="1" step="0.05" value="0.65" />
        </div>
        <div class="field">
          <div class="field-row"><span>Sensibilità Gimbal</span><span id="vSens" class="mono">0.65x</span></div>
          <input id="rSens" type="range" min="0.15" max="2.0" step="0.05" value="0.65" />
        </div>
        <div class="field">
          <div class="field-row"><span>Morbidezza Traiettoria (One-Euro)</span><span id="vSmooth" class="mono">45%</span></div>
          <input id="rSmooth" type="range" min="0" max="0.85" step="0.05" value="0.45" />
        </div>
        <div class="field">
          <div class="field-row"><span>Velocità Max per Frame</span><span id="vMaxS" class="mono">22 px</span></div>
          <input id="rMaxS" type="range" min="6" max="50" step="2" value="22" />
        </div>
        <div class="switch-row">
          <span>Inverti Asse Y</span>
          <input id="chkInvY" type="checkbox" />
        </div>
      </div>
    </div>

    <div id="paneLog" class="tab-pane hidden" style="display:none;flex-direction:column;gap:10px">
      <div class="sec">
        <div class="sec-head">
          <span>Sessioni Separate &amp; Finestra</span>
          <span id="logDur" class="mono" style="color:#94A3B8">00:00 · 0 camp.</span>
        </div>
        <div class="prof-row">
          <select id="sessSelect" aria-label="Seleziona sessione log" style="flex:1"></select>
          <button id="btnLogNewSess" style="padding:4px 8px;font-size:11px;color:#FCD34D">Nuova</button>
          <button id="btnLogDelSess" class="danger" style="padding:4px 7px;font-size:11px;display:none">Elim.</button>
        </div>
        <div id="logSessMeta" class="hint mono" style="font-size:10px">Profilo: Profilo Predefinito</div>
        <div class="win-row">
          <button class="win-btn" data-w="1">1 min</button>
          <button class="win-btn active" data-w="5">5 min</button>
          <button class="win-btn" data-w="15">15 min</button>
          <button class="win-btn" data-w="0">Tutto</button>
        </div>
      </div>
      <div class="grid2">
        <div class="kpi-card"><small>Tempo Agganciato</small><strong id="kLock" style="color:#10B981">--</strong><small id="kLockSub">Ottimale 0%</small></div>
        <div class="kpi-card"><small>Confidenza Media</small><strong id="kConf">--%</strong><small id="kConfSub">Min 0% · Max 0%</small></div>
        <div class="kpi-card"><small>Scala Soggetto</small><strong id="kScale" style="color:#38BDF8">1.00x</strong><small id="kScaleSub">1.00x – 1.00x</small></div>
        <div class="kpi-card"><small>Errori &amp; Viste AI</small><strong id="kErr" style="color:#F59E0B">0</strong><small id="kErrSub">0 err · 0 viste</small></div>
      </div>
      <div class="sec">
        <div class="sec-head">
          <span>Grafico Confidenza / Scala / Stati</span>
          <span class="mono" style="font-size:10px;color:#38BDF8">Verde=Conf · Blu=Scala</span>
        </div>
        <div class="chart-box">
          <canvas id="logChart" width="320" height="96"></canvas>
        </div>
      </div>
      <div class="sec">
        <div class="sec-head">
          <span id="logEvHead">Registro Metadati (0)</span>
          <div class="btn-row" style="gap:4px">
            <button class="flt-btn active" data-f="all" style="padding:2px 6px;font-size:10px">Tutti</button>
            <button class="flt-btn" data-f="learning" style="padding:2px 6px;font-size:10px">Viste</button>
            <button class="flt-btn" data-f="error" style="padding:2px 6px;font-size:10px">Errori</button>
          </div>
        </div>
        <div id="logEvList" class="ev-list">
          <p class="hint" style="text-align:center;padding:12px 0">Nessun evento registrato.</p>
        </div>
        <div class="grid3" style="margin-top:4px">
          <button id="btnExpCsv" class="emerald">CSV</button>
          <button id="btnExpJson" class="sky">JSON</button>
          <button id="btnClearLog">Azzera</button>
        </div>
      </div>
    </div>
  </aside>
</main>
<video id="vid" playsinline muted style="display:none"></video>
<script>
(() => {
  const SW = 1280, SH = 720, AW = 300, AH = 168, P = 10, PLEN = P * P, BINS = 24, CTX_N = 8, CTX_LEN = 64, MAX_BANK = 16, MAX_NEG = 48, MIN_SCALE = 0.65, EXCL_SEC = 2.8;
  const HK_OPTIONS = [
    ["NONE", "Disattivo"],
    ["NUMPAD1", "Num 1"], ["NUMPAD2", "Num 2"], ["NUMPAD3", "Num 3"],
    ["NUMPAD4", "Num 4"], ["NUMPAD5", "Num 5"], ["NUMPAD6", "Num 6"],
    ["NUMPAD7", "Num 7"], ["NUMPAD8", "Num 8"], ["NUMPAD9", "Num 9"], ["NUMPAD0", "Num 0"],
    ["NUMPAD_DIV", "Num /"], ["NUMPAD_MUL", "Num *"], ["NUMPAD_SUB", "Num -"], ["NUMPAD_ADD", "Num +"], ["NUMPAD_DEC", "Num ."],
    ["MOUSE4", "Mouse4"], ["MOUSE5", "Mouse5"],
    ["F7", "F7"], ["F8", "F8"], ["F9", "F9"], ["F10", "F10"]
  ];
  const DEFAULT_HK = { correctAuto: "NUMPAD1", blacklist: "NUMPAD2", pause: "NUMPAD3", correctCursor: "NUMPAD4", correctCenter: "NUMPAD5" };
  function hkLabel(code) {
    const f = HK_OPTIONS.find(o => o[0] === code);
    return f ? f[1] : (code || "Disattivo");
  }
  const view = document.getElementById("view");
  const ctx = view.getContext("2d");
  const vid = document.getElementById("vid");
  const overlay = document.getElementById("overlay");
  const filePhotos = document.getElementById("filePhotos");
  const aCan = document.createElement("canvas");
  aCan.width = AW; aCan.height = AH;
  const aCtx = aCan.getContext("2d", { willReadFrequently: true });
  const tCan = document.createElement("canvas");
  tCan.width = 48; tCan.height = 48;
  const tCtx = tCan.getContext("2d");

  const W = new Float32Array(PLEN);
  {
    let s = 0, c = (P - 1) / 2, sig = P * 0.35;
    for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) {
      const w = Math.exp(-((x - c) ** 2 + (y - c) ** 2) / (2 * sig * sig));
      W[y * P + x] = w; s += w;
    }
    for (let i = 0; i < PLEN; i++) W[i] /= s;
  }

  const cfg = {
    armed: false, mode: "relative_fps", sens: 0.65, smooth: 0.45, dead: 16, minM: 5, antiW: 0.65, maxStep: 22, minC: 0.58,
    invY: false, useMouse4: true, beep: true, ignoreHud: true,
    hotkeys: { ...DEFAULT_HK }
  };
  let stream = null, contentRect = { x: 0, y: 0, w: 1, h: 1 };
  let drag = { active: false, x0: 0, y0: 0, x1: 0, y1: 0 };
  let userPhotos = []; // Persisted user-uploaded reference photos across locks/unlocks
  let tr = makeIdleTracker();
  let ctl = { init: false, fx: 0.5, fy: 0.5, fvx: 0, fvy: 0, engaged: false, ax: 0.5, ay: 0.5, pendX: 0, pendY: 0, prevEX: 0, prevEY: 0, prevDx: 0, prevDy: 0 };
  let lastCmd = { active: false, engaged: false, nx: 0.5, ny: 0.5, dx: 0, dy: 0 };
  let inFlight = false, pausedF8 = false, userHandOverride = false, bridgeErr = false;
  let photoSeq = 0, negSeq = 0, learnFlashUntil = 0, hudToast = { text: "", until: 0 };
  let logWinMin = 5, logFilter = "all", viewSessId = "live";
  const LOCAL_STORE_KEY = "aerotrack_local_v8_profiles";
  function cloneCfgForProfile() {
    return {
      mode: cfg.mode, sens: cfg.sens, smooth: cfg.smooth, dead: cfg.dead, minM: cfg.minM, antiW: cfg.antiW,
      maxStep: cfg.maxStep, minC: cfg.minC, invY: cfg.invY, useMouse4: cfg.useMouse4, beep: cfg.beep,
      ignoreHud: cfg.ignoreHud, hotkeys: { ...cfg.hotkeys }
    };
  }
  function makeDefaultProfile(now) {
    return {
      id: "profile-default",
      name: "Profilo Predefinito",
      appName: "Gioco / Desktop",
      createdAt: now || Date.now(),
      updatedAt: now || Date.now(),
      cfg: cloneCfgForProfile(),
      anchorSize: { w: 0.1, h: 0.1 },
      views: [],
      negatives: [],
      corrCount: 0
    };
  }
  function makeFreshSession(prof) {
    const now = Date.now(), d = new Date(now);
    const label = "Sessione " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
    return {
      id: "sess-" + now + "-" + Math.floor(Math.random() * 10000),
      name: label,
      profileId: prof ? prof.id : "profile-default",
      profileName: prof ? prof.name : "Profilo Predefinito",
      appName: prof ? prof.appName : "Gioco / Desktop",
      start: now, samples: [], events: [], lastSample: 0,
      prevStatus: tr ? tr.status : "idle", prevCode: "idle", prevBankLen: tr ? tr.bank.length : 0
    };
  }
  let pStore = { version: 8, activeProfileId: "profile-default", profiles: [makeDefaultProfile()], sessions: [] };
  let sess = makeFreshSession(pStore.profiles[0]);
  let saveTimer = null;
  const STATE_HEX = { idle: "#64748B", optimal: "#10B981", warning: "#F59E0B", learning: "#38BDF8", searching: "#F97316", error: "#F43F5E", override: "#A78BFA" };

  function getActiveProf() {
    return pStore.profiles.find(p => p.id === pStore.activeProfileId) || pStore.profiles[0];
  }
  function roundF32(arr, dec) {
    if (!arr) return [];
    const m = Math.pow(10, dec || 2), out = new Array(arr.length);
    for (let i = 0; i < arr.length; i++) out[i] = Math.round(arr[i] * m) / m;
    return out;
  }
  function serSig(s) {
    if (!s) return null;
    return {
      r: roundF32(s.r, 1), g: roundF32(s.g, 1), b: roundF32(s.b, 1),
      lc: roundF32(s.lc, 3), lNorm: Math.round((s.lNorm || 0) * 10000) / 10000,
      gx: roundF32(s.gx, 3), gy: roundF32(s.gy, 3), gNorm: Math.round((s.gNorm || 0) * 10000) / 10000,
      hist: roundF32(s.hist, 4), discW: s.discW ? roundF32(s.discW, 3) : null,
      meanR: Math.round((s.meanR || 0) * 10) / 10, meanG: Math.round((s.meanG || 0) * 10) / 10, meanB: Math.round((s.meanB || 0) * 10) / 10,
      ctxR: s.ctxR ? roundF32(s.ctxR, 1) : null, ctxG: s.ctxG ? roundF32(s.ctxG, 1) : null, ctxB: s.ctxB ? roundF32(s.ctxB, 1) : null
    };
  }
  function deserSig(d) {
    if (!d) return null;
    const r = Float32Array.from(d.r || []), g = Float32Array.from(d.g || []), b = Float32Array.from(d.b || []);
    if (r.length !== PLEN) return null;
    const lc = Float32Array.from(d.lc || []);
    const gx = Float32Array.from(d.gx || []), gy = Float32Array.from(d.gy || []);
    const hist = Float32Array.from(d.hist || []);
    let lNorm = Number(d.lNorm !== undefined ? d.lNorm : d.ln) || 0;
    let gNorm = Number(d.gNorm !== undefined ? d.gNorm : d.gn) || 0;
    if (lNorm <= 0 && lc.length === PLEN) {
      let s = 0; for (let i = 0; i < PLEN; i++) s += lc[i] * lc[i] * W[i];
      lNorm = Math.sqrt(s);
    }
    if (gNorm <= 0 && gx.length === PLEN && gy.length === PLEN) {
      let s = 0; for (let i = 0; i < PLEN; i++) s += (gx[i] * gx[i] + gy[i] * gy[i]) * W[i];
      gNorm = Math.sqrt(s);
    }
    const rawDw = d.discW || d.dw;
    let meanR = Number(d.meanR !== undefined ? d.meanR : d.mr) || 0;
    let meanG = Number(d.meanG !== undefined ? d.meanG : d.mg) || 0;
    let meanB = Number(d.meanB !== undefined ? d.meanB : d.mb) || 0;
    if (meanR === 0 && meanG === 0 && meanB === 0) {
      for (let i = 0; i < PLEN; i++) { meanR += r[i] * W[i]; meanG += g[i] * W[i]; meanB += b[i] * W[i]; }
    }
    return {
      r, g, b, lc, lNorm, gx, gy, gNorm, hist,
      discW: rawDw && rawDw.length === BINS ? Float32Array.from(rawDw) : null,
      meanR, meanG, meanB,
      ctxR: d.ctxR && d.ctxR.length ? Float32Array.from(d.ctxR) : null,
      ctxG: d.ctxG && d.ctxG.length ? Float32Array.from(d.ctxG) : null,
      ctxB: d.ctxB && d.ctxB.length ? Float32Array.from(d.ctxB) : null
    };
  }
  function synthThumbFromSig(sig) {
    if (!sig || !sig.r || sig.r.length !== PLEN) return "";
    const cell = 48 / P;
    for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) {
      const i = y * P + x;
      tCtx.fillStyle = "rgb(" + Math.round(sig.r[i]) + "," + Math.round(sig.g[i]) + "," + Math.round(sig.b[i]) + ")";
      tCtx.fillRect(Math.floor(x * cell), Math.floor(y * cell), Math.ceil(cell), Math.ceil(cell));
    }
    return tCan.toDataURL("image/jpeg", 0.72);
  }
  function serView(v) {
    return { id: v.id, label: v.label, isAnchor: Boolean(v.isAnchor), isPhoto: Boolean(v.isPhoto), isCorrection: Boolean(v.isCorrection), sig: serSig(v.sig), scale: v.scale || 1, heading: typeof v.heading === "number" ? v.heading : null, hits: v.hits || 1, step: v.step || 0, thumb: v.thumb || "" };
  }
  function deserView(v) {
    return { id: v.id, label: v.label || "Vista", isAnchor: Boolean(v.isAnchor), isPhoto: Boolean(v.isPhoto), isCorrection: Boolean(v.isCorrection), sig: deserSig(v.sig), scale: Number(v.scale) || 1, heading: typeof v.heading === "number" ? v.heading : null, hits: Number(v.hits) || 1, step: Number(v.step) || 0, thumb: v.thumb || "" };
  }
  function serNeg(n) {
    if (!n || !n.sig) return null;
    return { id: n.id, label: n.label, hits: n.hits || 1, thumb: n.thumb || "", sig: serSig(n.sig) };
  }
  function deserNeg(raw, idx) {
    if (!raw) return null;
    if (raw.sig) {
      const s = deserSig(raw.sig);
      if (!s) return null;
      return { id: raw.id || ("neg-" + idx), label: raw.label || ("Imp. #" + (idx + 1)), hits: Number(raw.hits) || 1, thumb: raw.thumb || synthThumbFromSig(s), sig: s };
    }
    const legSig = deserSig(raw);
    if (!legSig) return null;
    return { id: "neg-leg-" + idx, label: "Imp. #" + (idx + 1), hits: 1, thumb: synthThumbFromSig(legSig), sig: legSig };
  }
  function snapshotActiveProfileToStore() {
    const prof = getActiveProf();
    if (!prof) return;
    prof.updatedAt = Date.now();
    prof.cfg = cloneCfgForProfile();
    prof.anchorSize = { w: tr.anchorSize.w || 0.1, h: tr.anchorSize.h || 0.1 };
    prof.views = tr.bank.slice(0, MAX_BANK).map(serView);
    prof.negatives = tr.negBank.slice(0, MAX_NEG).map(serNeg).filter(Boolean);
    prof.corrCount = tr.corrCount || 0;
  }
  function archiveCurrentSessToStore() {
    if (!sess.samples.length && !sess.events.length) return;
    const sList = sess.samples.length > 500
      ? Array.from({ length: 500 }, (_, i) => sess.samples[Math.floor((i * sess.samples.length) / 500)])
      : sess.samples.slice();
    const dur = sList.length >= 2 ? (sList[sList.length - 1].ts - sList[0].ts) / 1000 : 0;
    const lockN = sList.filter(s => s.status === "locked").length;
    const rec = {
      id: sess.id, name: sess.name, profileId: sess.profileId, profileName: sess.profileName, appName: sess.appName,
      start: sess.start, end: Date.now(), dur: Math.round(dur), lockPct: sList.length ? Math.round((lockN / sList.length) * 100) : 0,
      samples: sList, events: sess.events.slice(-200)
    };
    pStore.sessions = [rec, ...pStore.sessions.filter(s => s.id !== rec.id)].slice(0, 40);
  }
  function persistStoreNow(silent) {
    try { localStorage.setItem(LOCAL_STORE_KEY, JSON.stringify(pStore)); } catch (e) {}
    const stEl = document.getElementById("profDiskStatus");
    if (stEl) { stEl.textContent = "Salvo..."; stEl.style.color = "#F59E0B"; }
    fetch("/profiles", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(pStore) })
      .then(r => r.json())
      .then(d => {
        if (stEl) { stEl.textContent = d && d.ok ? "Salvato PC" : "Solo Browser"; stEl.style.color = d && d.ok ? "#10B981" : "#F59E0B"; }
        if (!silent) showHudToast("Profilo salvato su PC (" + (getActiveProf().views.length) + "v · " + (getActiveProf().negatives.length) + "i)");
      })
      .catch(() => {
        if (stEl) { stEl.textContent = "Solo Browser"; stEl.style.color = "#F59E0B"; }
      });
  }
  function scheduleDiskSave() {
    snapshotActiveProfileToStore();
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => persistStoreNow(true), 450);
  }
  function pushBridgeConfig() {
    fetch("/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ beep: cfg.beep, useMouse4: cfg.useMouse4, hotkeys: cfg.hotkeys })
    }).catch(() => {});
  }
  function populateHotkeySelects() {
    ["hkCorrectAuto", "hkBlacklist", "hkPause", "hkCorrectCursor", "hkCorrectCenter"].forEach(id => {
      const sel = document.getElementById(id);
      if (!sel || sel.options.length) return;
      HK_OPTIONS.forEach(([val, lbl]) => {
        const opt = document.createElement("option");
        opt.value = val; opt.textContent = lbl;
        sel.appendChild(opt);
      });
    });
  }
  function syncHotkeysUi() {
    populateHotkeySelects();
    document.getElementById("hkCorrectAuto").value = cfg.hotkeys.correctAuto;
    document.getElementById("hkBlacklist").value = cfg.hotkeys.blacklist;
    document.getElementById("hkPause").value = cfg.hotkeys.pause;
    document.getElementById("hkCorrectCursor").value = cfg.hotkeys.correctCursor;
    document.getElementById("hkCorrectCenter").value = cfg.hotkeys.correctCenter;
    const blLbl = hkLabel(cfg.hotkeys.blacklist);
    const pLbl = hkLabel(cfg.hotkeys.pause);
    document.getElementById("btnMarkError").textContent = "Blocca Impostore (" + blLbl + ")";
    document.getElementById("legPauseTxt").textContent = "Mano / Pausa " + pLbl;
    document.getElementById("armPauseHint").textContent = pLbl;
    updateBridgeBadge();
  }
  function syncCfgSlidersFromState() {
    document.getElementById("modeRel").className = cfg.mode === "relative_fps" ? "active" : "";
    document.getElementById("modeAbs").className = cfg.mode === "absolute_cursor" ? "active" : "";
    document.getElementById("modeDesc").textContent = cfg.mode === "relative_fps"
      ? "Inseguimento morbido con freno predittivo PD (SendInput) e compensazione ritardo."
      : "Sposta il cursore solo oltre la Soglia Movimento (giochi 2D, MOBA, app).";
    document.getElementById("rMinM").value = String(cfg.minM); document.getElementById("vMinM").textContent = cfg.minM + " px";
    document.getElementById("rDead").value = String(cfg.dead); document.getElementById("vDead").textContent = cfg.dead + " px";
    document.getElementById("rAntiW").value = String(cfg.antiW); document.getElementById("vAntiW").textContent = Math.round(cfg.antiW * 100) + "%";
    document.getElementById("rSens").value = String(cfg.sens); document.getElementById("vSens").textContent = cfg.sens.toFixed(2) + "x";
    document.getElementById("rSmooth").value = String(cfg.smooth); document.getElementById("vSmooth").textContent = Math.round(cfg.smooth * 100) + "%";
    document.getElementById("rMaxS").value = String(cfg.maxStep); document.getElementById("vMaxS").textContent = cfg.maxStep + " px";
    document.getElementById("chkInvY").checked = Boolean(cfg.invY);
    document.getElementById("chkMouse4").checked = cfg.useMouse4 !== false;
    document.getElementById("chkBeep").checked = cfg.beep !== false;
    document.getElementById("chkIgnoreHud").checked = cfg.ignoreHud !== false;
    syncHotkeysUi();
  }
  function applyProfileToTracker(prof) {
    const views = Array.isArray(prof.views) ? prof.views.slice(0, MAX_BANK).map(deserView).filter(v => v.sig) : [];
    const negs = Array.isArray(prof.negatives) ? prof.negatives.slice(0, MAX_NEG).map((n, i) => deserNeg(n, i)).filter(Boolean) : [];
    negSeq = Math.max(negSeq, negs.length);
    userPhotos = views.filter(v => v.isPhoto);
    if (prof.cfg) {
      cfg.mode = prof.cfg.mode || "relative_fps";
      cfg.sens = Number(prof.cfg.sens) || 0.65;
      cfg.smooth = typeof prof.cfg.smooth === "number" ? prof.cfg.smooth : 0.45;
      cfg.dead = Number(prof.cfg.dead) || 16;
      cfg.minM = Number(prof.cfg.minM) || 5;
      cfg.antiW = typeof prof.cfg.antiW === "number" ? prof.cfg.antiW : 0.65;
      cfg.maxStep = Number(prof.cfg.maxStep) || 22;
      cfg.invY = Boolean(prof.cfg.invY);
      cfg.useMouse4 = prof.cfg.useMouse4 !== false;
      cfg.beep = prof.cfg.beep !== false;
      cfg.ignoreHud = prof.cfg.ignoreHud !== false;
      cfg.hotkeys = prof.cfg.hotkeys ? { ...DEFAULT_HK, ...prof.cfg.hotkeys } : { ...DEFAULT_HK };
      syncCfgSlidersFromState();
      pushBridgeConfig();
    }
    tr = {
      status: "idle",
      box: { x: 0.45, y: 0.45, w: (prof.anchorSize && prof.anchorSize.w) || 0.1, h: (prof.anchorSize && prof.anchorSize.h) || 0.1 },
      anchorSize: { w: (prof.anchorSize && prof.anchorSize.w) || 0.1, h: (prof.anchorSize && prof.anchorSize.h) || 0.1 },
      vx: 0, vy: 0, cx: 0.5, cy: 0.5,
      conf: 0, peakMargin: 0, scaleRatio: 1, depthTrend: "steady",
      lost: 0, step: 0, lastLearnStep: 0, lastLearnPos: null,
      baseHeading: null, activeIdx: 0, streak: 0, pending: null,
      bank: views,
      negBank: negs,
      exclZones: [],
      corrCount: Number(prof.corrCount) || 0,
      trail: []
    };
    resetController();
    renderGallery();
    syncButtons();
  }
  function renderProfileSelectors() {
    const sel = document.getElementById("profSelect");
    const active = getActiveProf();
    sel.innerHTML = "";
    pStore.profiles.forEach(p => {
      const opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.name + " (" + (p.views ? p.views.length : 0) + "v · " + (p.negatives ? p.negatives.length : 0) + "i)";
      if (p.id === active.id) opt.selected = true;
      sel.appendChild(opt);
    });
    document.getElementById("btnProfDel").disabled = pStore.profiles.length <= 1;
    document.getElementById("profMeta").textContent = active.appName + " · " + sess.name + " · " + pStore.sessions.length + " log";

    const sSel = document.getElementById("sessSelect");
    if (sSel) {
      sSel.innerHTML = "";
      const liveOpt = document.createElement("option");
      liveOpt.value = "live";
      liveOpt.textContent = "● Live — " + sess.profileName + " (" + sess.name + ")";
      if (viewSessId === "live") liveOpt.selected = true;
      sSel.appendChild(liveOpt);
      pStore.sessions.forEach(rec => {
        const opt = document.createElement("option");
        opt.value = rec.id;
        opt.textContent = "[" + rec.profileName + "] " + rec.name + " · " + fmtElapsed(rec.dur || 0) + " · " + (rec.lockPct || 0) + "%";
        if (viewSessId === rec.id) opt.selected = true;
        sSel.appendChild(opt);
      });
      document.getElementById("btnLogDelSess").style.display = viewSessId === "live" ? "none" : "inline-block";
    }
  }
  async function loadProfilesFromDisk() {
    let loaded = null;
    try {
      const r = await fetch("/profiles");
      if (r.ok) {
        const d = await r.json();
        if (d && Array.isArray(d.profiles) && d.profiles.length) loaded = d;
      }
    } catch (e) {}
    if (!loaded) {
      try {
        const raw = localStorage.getItem(LOCAL_STORE_KEY) || localStorage.getItem("aerotrack_local_v7_profiles");
        if (raw) {
          const d = JSON.parse(raw);
          if (d && Array.isArray(d.profiles) && d.profiles.length) loaded = d;
        }
      } catch (e) {}
    }
    if (loaded) {
      pStore = {
        version: 8,
        activeProfileId: loaded.activeProfileId || loaded.profiles[0].id,
        profiles: loaded.profiles,
        sessions: Array.isArray(loaded.sessions) ? loaded.sessions : []
      };
      const act = getActiveProf();
      applyProfileToTracker(act);
      sess = makeFreshSession(act);
      if (act.views.length || act.negatives.length) {
        pushLogEvent("info", "learning", "Profilo Ripristinato: " + act.name, act.views.length + " viste e " + act.negatives.length + " impostori caricati dal PC");
      }
    } else {
      syncCfgSlidersFromState();
      pushBridgeConfig();
    }
    renderProfileSelectors();
  }

  function fmtElapsed(sec) {
    const s = Math.max(0, Math.floor(sec)), m = Math.floor(s / 60), r = s % 60;
    return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
  }
  function resolveBoxVisual(now) {
    if (tr.status === "idle") return { code: "idle", tag: "PRONTO", hex: "#64748B", fill: "rgba(100,116,139,0.1)", trail: "rgba(100,116,139,0.3)", dashed: false };
    if (bridgeErr) return { code: "error", tag: "ERRORE BRIDGE", hex: "#F43F5E", fill: "rgba(244,63,94,0.16)", trail: "rgba(244,63,94,0.45)", dashed: true };
    if (tr.status === "lost") return { code: "error", tag: "PERSO / RE-ID", hex: "#F43F5E", fill: "rgba(244,63,94,0.15)", trail: "rgba(244,63,94,0.45)", dashed: true };
    if (pausedF8 || userHandOverride) return { code: "override", tag: pausedF8 ? ("PAUSA " + hkLabel(cfg.hotkeys.pause)) : "MANO UTENTE", hex: "#A78BFA", fill: "rgba(167,139,250,0.14)", trail: "rgba(167,139,250,0.45)", dashed: false };
    if (tr.status === "searching") return { code: "searching", tag: "RICERCA", hex: "#F97316", fill: "rgba(249,115,22,0.14)", trail: "rgba(249,115,22,0.45)", dashed: true };
    if (now < learnFlashUntil) return { code: "learning", tag: "NUOVA VISTA", hex: "#38BDF8", fill: "rgba(56,189,248,0.16)", trail: "rgba(56,189,248,0.55)", dashed: false };
    if (tr.conf < 0.76) return { code: "warning", tag: "CONF. BASSA", hex: "#F59E0B", fill: "rgba(245,158,11,0.14)", trail: "rgba(245,158,11,0.48)", dashed: false };
    return { code: "optimal", tag: lastCmd.engaged ? "OTTIMALE · INSEGUE" : "OTTIMALE", hex: "#10B981", fill: "rgba(16,185,129,0.08)", trail: "rgba(16,185,129,0.48)", dashed: false };
  }
  function pushLogEvent(kind, code, title, detail) {
    const ts = Date.now(), el = (ts - sess.start) / 1000;
    sess.events.push({ ts, el: Number(el.toFixed(1)), time: fmtElapsed(el), kind, code, title, detail, conf: Math.round(tr.conf * 100), scale: tr.scaleRatio, mem: tr.bank.length, x: Number(tr.cx.toFixed(3)), y: Number(tr.cy.toFixed(3)) });
    if (sess.events.length > 400) sess.events.shift();
  }
  function stepSessionLog(now, vis) {
    const ts = Date.now(), el = (ts - sess.start) / 1000;
    if (tr.bank.length > sess.prevBankLen) {
      learnFlashUntil = now + 1150;
      const nv = tr.bank[tr.bank.length - 1];
      pushLogEvent("learning", "learning", nv && nv.isPhoto ? "Foto Riferimento Caricata" : "Nuova Vista AI Memorizzata", (nv ? nv.label : "Vista") + " · scala " + tr.scaleRatio.toFixed(2) + "x · mem " + tr.bank.length + "/" + MAX_BANK);
    }
    sess.prevBankLen = tr.bank.length;
    if (tr.status !== sess.prevStatus) {
      if (tr.status === "locked") pushLogEvent("state", vis.code === "warning" ? "warning" : "optimal", sess.prevStatus === "lost" || sess.prevStatus === "searching" ? "Riaggancio Riuscito" : "Soggetto Agganciato", "Conf " + Math.round(tr.conf * 100) + "% · scala " + tr.scaleRatio.toFixed(2) + "x");
      else if (tr.status === "searching") pushLogEvent("warning", "searching", "Occlusione / Ricerca Predittiva", "Confidenza " + Math.round(tr.conf * 100) + "%");
      else if (tr.status === "lost") pushLogEvent("error", "error", "Bersaglio Perso — Scansione Re-ID", "Scansione su " + tr.bank.length + " viste in memoria");
      else if (tr.status === "idle" && sess.prevStatus !== "idle") pushLogEvent("info", "idle", "Tracking Sbloccato", "Sessione messa in attesa");
    } else if (tr.status === "locked" && vis.code !== sess.prevCode) {
      if (vis.code === "warning") pushLogEvent("warning", "warning", "Confidenza Ridotta", "Confidenza scesa a " + Math.round(tr.conf * 100) + "%");
      else if (vis.code === "error") pushLogEvent("error", "error", "Errore Connessione Bridge", "Verificare lo script locale");
      else if (vis.code === "override") pushLogEvent("info", "override", vis.tag, "Controllo mouse sospeso");
    }
    sess.prevStatus = tr.status;
    sess.prevCode = vis.code;
    if (tr.status !== "idle" && (sess.samples.length === 0 || ts - sess.lastSample >= 500)) {
      sess.lastSample = ts;
      sess.samples.push({ ts, el: Number(el.toFixed(1)), status: tr.status, code: vis.code, conf: tr.conf, scale: tr.scaleRatio, mem: tr.bank.length, x: tr.cx, y: tr.cy });
      if (sess.samples.length > 3600) sess.samples.shift();
    }
  }
  function getViewedSession() {
    if (viewSessId === "live") return sess;
    const found = pStore.sessions.find(s => s.id === viewSessId);
    if (!found) { viewSessId = "live"; return sess; }
    return found;
  }
  function getWinItems(arr) {
    if (!arr.length || logWinMin === 0) return arr;
    const cutoff = arr[arr.length - 1].ts - logWinMin * 60000;
    return arr.filter(i => i.ts >= cutoff);
  }
  function renderLogPanel() {
    const curS = getViewedSession();
    const metaEl = document.getElementById("logSessMeta");
    if (metaEl) metaEl.textContent = "Profilo: " + (curS.profileName || "Predefinito") + " · " + (curS.appName || "Desktop") + " · " + (curS.name || "Live");
    const sList = getWinItems(curS.samples || []), eList = getWinItems(curS.events || []);
    const dur = sList.length >= 2 ? (sList[sList.length - 1].ts - sList[0].ts) / 1000 : 0;
    document.getElementById("logDur").textContent = fmtElapsed(dur) + " · " + sList.length + " camp.";
    let lockN = 0, optN = 0, cSum = 0, cMin = 1, cMax = 0, scSum = 0, scMin = 9, scMax = 0;
    for (const s of sList) {
      if (s.status === "locked") lockN++;
      if (s.code === "optimal" || s.code === "learning") optN++;
      cSum += s.conf; if (s.conf < cMin) cMin = s.conf; if (s.conf > cMax) cMax = s.conf;
      scSum += s.scale; if (s.scale < scMin) scMin = s.scale; if (s.scale > scMax) scMax = s.scale;
    }
    const n = sList.length;
    const errN = eList.filter(e => e.kind === "error").length;
    const warnN = eList.filter(e => e.kind === "warning").length;
    const lrnN = eList.filter(e => e.kind === "learning").length;
    document.getElementById("kLock").textContent = n ? Math.round((lockN / n) * 100) + "%" : "--";
    document.getElementById("kLockSub").textContent = "Ottimale " + (n ? Math.round((optN / n) * 100) : 0) + "%";
    document.getElementById("kConf").textContent = n ? Math.round((cSum / n) * 100) + "%" : "--%";
    document.getElementById("kConfSub").textContent = "Min " + (n ? Math.round(cMin * 100) : 0) + "% · Max " + (n ? Math.round(cMax * 100) : 0) + "%";
    document.getElementById("kScale").textContent = n ? (scSum / n).toFixed(2) + "x" : "1.00x";
    document.getElementById("kScaleSub").textContent = (n ? scMin.toFixed(2) : "1.00") + "x – " + (n ? scMax.toFixed(2) : "1.00") + "x";
    document.getElementById("kErr").textContent = String(errN + warnN);
    document.getElementById("kErrSub").textContent = errN + " err · " + lrnN + " viste";

    const lc = document.getElementById("logChart"), lctx = lc.getContext("2d");
    const cw = lc.width, ch = lc.height, px = 4, py = 6, bh = 8, iw = cw - px * 2, ih = ch - py * 2 - bh - 4;
    lctx.fillStyle = "#0D1118"; lctx.fillRect(0, 0, cw, ch);
    lctx.strokeStyle = "#1E2736"; lctx.lineWidth = 1;
    lctx.beginPath(); lctx.moveTo(px, py + ih * 0.24); lctx.lineTo(cw - px, py + ih * 0.24); lctx.moveTo(px, py + ih * 0.5); lctx.lineTo(cw - px, py + ih * 0.5); lctx.stroke();
    if (sList.length >= 2) {
      const pts = sList.length > 140 ? Array.from({ length: 140 }, (_, i) => sList[Math.floor((i * sList.length) / 140)]) : sList;
      lctx.strokeStyle = "rgba(56,189,248,0.75)"; lctx.lineWidth = 1.4; lctx.beginPath();
      pts.forEach((s, i) => { const x = px + (i / (pts.length - 1)) * iw, y = py + ih - clamp((s.scale - 0.4) / 2, 0, 1) * ih; if (i === 0) lctx.moveTo(x, y); else lctx.lineTo(x, y); });
      lctx.stroke();
      lctx.strokeStyle = "#10B981"; lctx.lineWidth = 1.9; lctx.beginPath();
      pts.forEach((s, i) => { const x = px + (i / (pts.length - 1)) * iw, y = py + ih - clamp(s.conf, 0, 1) * ih; if (i === 0) lctx.moveTo(x, y); else lctx.lineTo(x, y); });
      lctx.stroke();
      const sw = iw / pts.length;
      pts.forEach((s, i) => { lctx.fillStyle = STATE_HEX[s.code] || "#64748B"; lctx.fillRect(px + i * sw, ch - bh - 2, Math.max(1.5, sw + 0.5), bh); });
    } else {
      lctx.fillStyle = "#64748B"; lctx.font = "11px system-ui, sans-serif"; lctx.textAlign = "center";
      lctx.fillText("Aggancia un soggetto per avviare il grafico", cw / 2, ch / 2); lctx.textAlign = "left";
    }

    const flt = eList.slice().reverse().filter(e => logFilter === "all" ? true : logFilter === "error" ? (e.kind === "error" || e.kind === "warning") : e.kind === logFilter);
    document.getElementById("logEvHead").textContent = "Registro Metadati (" + flt.length + ")";
    const listEl = document.getElementById("logEvList");
    listEl.innerHTML = "";
    if (!flt.length) {
      listEl.innerHTML = '<p class="hint" style="text-align:center;padding:12px 0">Nessun evento registrato.</p>';
    } else {
      flt.slice(0, 60).forEach(ev => {
        const div = document.createElement("div");
        div.className = "ev-item";
        div.style.borderLeftColor = STATE_HEX[ev.code] || "#64748B";
        div.innerHTML = '<div class="ev-top"><span>' + ev.title + '</span><span class="mono" style="color:#64748B">' + ev.time + '</span></div><div style="color:#94A3B8;font-size:10.5px">' + ev.detail + '</div><div class="ev-meta">Conf ' + ev.conf + '% · Scala ' + ev.scale.toFixed(2) + 'x · Pos ' + Math.round(ev.x * 100) + ',' + Math.round(ev.y * 100) + ' · Mem ' + ev.mem + '/16</div>';
        listEl.appendChild(div);
      });
    }
  }
  function dlFile(content, name, mime) {
    const b = new Blob([content], { type: mime }), u = URL.createObjectURL(b), a = document.createElement("a");
    a.href = u; a.download = name; document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(u), 800);
  }

  function makeIdleTracker(preserveActive) {
    const keepBank = preserveActive && tr ? tr.bank.slice(0, MAX_BANK) : userPhotos.slice(0, MAX_BANK);
    const keepNeg = preserveActive && tr ? tr.negBank.slice(0, MAX_NEG) : [];
    const keepCorr = preserveActive && tr ? (tr.corrCount || 0) : 0;
    const keepAnchor = preserveActive && tr ? { ...tr.anchorSize } : { w: 0.1, h: 0.1 };
    return {
      status: "idle",
      box: { x: 0.45, y: 0.45, w: keepAnchor.w, h: keepAnchor.h },
      anchorSize: keepAnchor,
      vx: 0, vy: 0, cx: 0.5, cy: 0.5,
      conf: 0, peakMargin: 0, scaleRatio: 1, depthTrend: "steady",
      lost: 0, step: 0, lastLearnStep: 0, lastLearnPos: null,
      baseHeading: null, activeIdx: 0,
      streak: 0, pending: null,
      bank: keepBank,
      negBank: keepNeg,
      exclZones: [],
      corrCount: keepCorr,
      corrGrace: 0,
      trail: []
    };
  }

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lpAlpha = (dt, hz) => 1 / (1 + (1 / (2 * Math.PI * Math.max(0.05, hz))) / Math.max(0.004, dt));
  function angDist(a, b) { let d = Math.abs(a - b) % (Math.PI * 2); return d > Math.PI ? Math.PI * 2 - d : d; }

  function rgbBin(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    const sat = mx === 0 ? 0 : d / mx;
    if (sat < 0.2 || d < 22) return 18 + Math.min(5, Math.floor(((0.299 * r + 0.587 * g + 0.114 * b) / 255) * 6));
    let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60; if (h < 0) h += 360;
    return Math.min(17, Math.floor((h / 360) * 18));
  }

  function extractPatch(data, fw, fh, bx, by, bw, bh, fullContext) {
    const r = new Float32Array(PLEN), g = new Float32Array(PLEN), b = new Float32Array(PLEN);
    const luma = new Float32Array(PLEN), lc = new Float32Array(PLEN);
    const gx = new Float32Array(PLEN), gy = new Float32Array(PLEN);
    const hist = new Float32Array(BINS);
    let lm = 0, mr = 0, mg = 0, mb = 0;

    for (let py = 0; py < P; py++) {
      const sy = clamp(Math.floor(by + ((py + 0.5) / P) * bh), 0, fh - 1);
      const ro = sy * fw;
      for (let px = 0; px < P; px++) {
        const sx = clamp(Math.floor(bx + ((px + 0.5) / P) * bw), 0, fw - 1);
        const o = (ro + sx) * 4, i = py * P + px, w = W[i];
        r[i] = data[o]; g[i] = data[o + 1]; b[i] = data[o + 2];
        mr += r[i] * w; mg += g[i] * w; mb += b[i] * w;
        const l = (0.299 * r[i] + 0.587 * g[i] + 0.114 * b[i]) / 255;
        luma[i] = l; lm += l * w;
        hist[rgbBin(r[i], g[i], b[i])] += w;
      }
    }
    let ln = 0, gn = 0;
    for (let i = 0; i < PLEN; i++) { lc[i] = luma[i] - lm; ln += lc[i] * lc[i] * W[i]; }
    for (let py = 0; py < P; py++) {
      const row = py * P, up = Math.max(0, py - 1) * P, dn = Math.min(P - 1, py + 1) * P;
      for (let px = 0; px < P; px++) {
        const i = row + px;
        const dx = luma[row + Math.min(P - 1, px + 1)] - luma[row + Math.max(0, px - 1)];
        const dy = luma[dn + px] - luma[up + px];
        gx[i] = dx; gy[i] = dy; gn += (dx * dx + dy * dy) * W[i];
      }
    }

    const sig = { r, g, b, lc, lNorm: Math.sqrt(ln), gx, gy, gNorm: Math.sqrt(gn), hist, meanR: mr, meanG: mg, meanB: mb, discW: null, ctxR: null, ctxG: null, ctxB: null };
    if (fullContext) {
      // Discriminative foreground-vs-surround histogram weights + 1.44x boundary-padded scale context
      const bgHist = new Float32Array(BINS);
      let bgCnt = 0;
      const padX = Math.max(3, bw * 0.45), padY = Math.max(3, bh * 0.45);
      const x0 = Math.max(0, Math.floor(bx - padX)), y0 = Math.max(0, Math.floor(by - padY));
      const x1 = Math.min(fw - 1, Math.ceil(bx + bw + padX)), y1 = Math.min(fh - 1, Math.ceil(by + bh + padY));
      const stX = Math.max(1, Math.floor((x1 - x0) / 10)), stY = Math.max(1, Math.floor((y1 - y0) / 10));
      for (let sy = y0; sy <= y1; sy += stY) {
        const inY = sy >= by && sy <= by + bh;
        for (let sx = x0; sx <= x1; sx += stX) {
          if (inY && sx >= bx && sx <= bx + bw) continue;
          const o = (sy * fw + sx) * 4;
          bgHist[rgbBin(data[o], data[o + 1], data[o + 2])] += 1;
          bgCnt++;
        }
      }
      const discW = new Float32Array(BINS);
      for (let k = 0; k < BINS; k++) {
        const bgP = bgCnt > 0 ? bgHist[k] / bgCnt : 0;
        discW[k] = clamp((hist[k] + 0.015) / (hist[k] + bgP * 1.45 + 0.015), 0.22, 1.0);
      }
      sig.discW = discW;

      const ctxR = new Float32Array(CTX_LEN), ctxG = new Float32Array(CTX_LEN), ctxB = new Float32Array(CTX_LEN);
      const pw = bw * 1.44, ph = bh * 1.44, px0 = bx + bw / 2 - pw / 2, py0 = by + bh / 2 - ph / 2;
      for (let py = 0; py < CTX_N; py++) {
        const sy = clamp(Math.floor(py0 + ((py + 0.5) / CTX_N) * ph), 0, fh - 1);
        for (let px = 0; px < CTX_N; px++) {
          const sx = clamp(Math.floor(px0 + ((px + 0.5) / CTX_N) * pw), 0, fw - 1);
          const o = (sy * fw + sx) * 4, idx = py * CTX_N + px;
          ctxR[idx] = data[o]; ctxG[idx] = data[o + 1]; ctxB[idx] = data[o + 2];
        }
      }
      sig.ctxR = ctxR; sig.ctxG = ctxG; sig.ctxB = ctxB;
    }
    return sig;
  }

  function scoreScaleContext(data, bx, by, bw, bh, ref) {
    if (!ref.ctxR) return 0.5;
    const pw = bw * 1.44, ph = bh * 1.44, px0 = bx + bw / 2 - pw / 2, py0 = by + bh / 2 - ph / 2;
    let diff = 0;
    for (let py = 0; py < CTX_N; py++) {
      const sy = clamp(Math.floor(py0 + ((py + 0.5) / CTX_N) * ph), 0, AH - 1);
      for (let px = 0; px < CTX_N; px++) {
        const sx = clamp(Math.floor(px0 + ((px + 0.5) / CTX_N) * pw), 0, AW - 1);
        const o = (sy * AW + sx) * 4, idx = py * CTX_N + px;
        diff += (Math.abs(data[o] - ref.ctxR[idx]) + Math.abs(data[o + 1] - ref.ctxG[idx]) + Math.abs(data[o + 2] - ref.ctxB[idx])) / 765;
      }
    }
    return Math.max(0, 1 - (diff / CTX_LEN) * 2.2);
  }

  function scoreRingContrast(data, bx, by, bw, bh, ref) {
    const padX = Math.max(2, bw * 0.28), padY = Math.max(2, bh * 0.28);
    const x0 = Math.max(0, Math.floor(bx - padX)), y0 = Math.max(0, Math.floor(by - padY));
    const x1 = Math.min(AW - 1, Math.ceil(bx + bw + padX)), y1 = Math.min(AH - 1, Math.ceil(by + bh + padY));
    const stX = Math.max(1, Math.floor((x1 - x0) / 8)), stY = Math.max(1, Math.floor((y1 - y0) / 8));
    let fgS = 0, fgC = 0, bgS = 0, bgC = 0;
    for (let sy = y0; sy <= y1; sy += stY) {
      const inY = sy >= by && sy <= by + bh;
      for (let sx = x0; sx <= x1; sx += stX) {
        const o = (sy * AW + sx) * 4;
        const d = (Math.abs(data[o] - ref.meanR) + Math.abs(data[o + 1] - ref.meanG) + Math.abs(data[o + 2] - ref.meanB)) / 765;
        if (inY && sx >= bx && sx <= bx + bw) { fgS += Math.max(0, 1 - d * 2.1); fgC++; }
        else { bgS += Math.min(1, d * 2.1); bgC++; }
      }
    }
    return 0.58 * (fgC ? fgS / fgC : 0.5) + 0.42 * (bgC ? bgS / bgC : 0.5);
  }

  function compareSigs(a, b) {
    let hSim = 0, zDot = 0, gDot = 0, rgbD = 0;
    for (let k = 0; k < BINS; k++) {
      if (a.hist[k] > 0 && b.hist[k] > 0) hSim += Math.sqrt(a.hist[k] * b.hist[k]);
    }
    for (let i = 0; i < PLEN; i++) {
      const w = W[i];
      zDot += a.lc[i] * b.lc[i] * w;
      gDot += (a.gx[i] * b.gx[i] + a.gy[i] * b.gy[i]) * w;
      rgbD += ((Math.abs(a.r[i] - b.r[i]) + Math.abs(a.g[i] - b.g[i]) + Math.abs(a.b[i] - b.b[i])) / 765) * w;
    }
    const rgbSim = Math.max(0, 1 - rgbD * 2.25);
    const zSim = (a.lNorm > 0.015 && b.lNorm > 0.015) ? clamp((zDot / (a.lNorm * b.lNorm) + 1) * 0.5, 0, 1) : rgbSim;
    const gSim = (a.gNorm > 0.015 && b.gNorm > 0.015) ? clamp((gDot / (a.gNorm * b.gNorm) + 1) * 0.5, 0, 1) : rgbSim;
    return 0.30 * zSim + 0.25 * rgbSim + 0.32 * hSim + 0.13 * gSim;
  }

  function compareNegMatch(cand, negSig) {
    if (!cand || !negSig) return 0;
    const aligned = compareSigs(cand, negSig);
    let hSim = 0;
    for (let k = 0; k < BINS; k++) {
      if (cand.hist[k] > 0 && negSig.hist[k] > 0) hSim += Math.sqrt(cand.hist[k] * negSig.hist[k]);
    }
    // 5x5 coarse pooled RGB (2x2 blocks from 10x10 patch) for shift/rotation tolerance
    let coarseD = 0;
    for (let gy = 0; gy < 5; gy++) {
      const y0 = gy * 2;
      for (let gx = 0; gx < 5; gx++) {
        const x0 = gx * 2;
        const i0 = y0 * P + x0, i1 = i0 + 1, i2 = i0 + P, i3 = i2 + 1;
        const cr1 = (cand.r[i0] + cand.r[i1] + cand.r[i2] + cand.r[i3]) * 0.25;
        const cg1 = (cand.g[i0] + cand.g[i1] + cand.g[i2] + cand.g[i3]) * 0.25;
        const cb1 = (cand.b[i0] + cand.b[i1] + cand.b[i2] + cand.b[i3]) * 0.25;
        const cr2 = (negSig.r[i0] + negSig.r[i1] + negSig.r[i2] + negSig.r[i3]) * 0.25;
        const cg2 = (negSig.g[i0] + negSig.g[i1] + negSig.g[i2] + negSig.g[i3]) * 0.25;
        const cb2 = (negSig.b[i0] + negSig.b[i1] + negSig.b[i2] + negSig.b[i3]) * 0.25;
        coarseD += (Math.abs(cr1 - cr2) + Math.abs(cg1 - cg2) + Math.abs(cb1 - cb2)) / 765;
      }
    }
    const coarseSim = Math.max(0, 1 - (coarseD / 25) * 2.15);
    const meanD = (Math.abs(cand.meanR - negSig.meanR) + Math.abs(cand.meanG - negSig.meanG) + Math.abs(cand.meanB - negSig.meanB)) / 765;
    const meanSim = Math.max(0, 1 - meanD * 2.1);
    const shiftInv = 0.48 * hSim + 0.34 * coarseSim + 0.18 * meanSim;
    return Math.max(aligned, shiftInv * 0.96, 0.55 * aligned + 0.45 * shiftInv);
  }

  function scoreGallery(cand, bank, negBank) {
    let best = -1, bestVis = 0, bestH = 0, idH = 0, bestIdx = 0;
    for (let v = 0; v < bank.length; v++) {
      const s = bank[v].sig;
      let rawH = 0, dNum = 0, dP = 0, dQ = 0;
      const dw = s.discW;
      for (let k = 0; k < BINS; k++) {
        const p = s.hist[k], q = cand.hist[k], w = dw ? dw[k] : 1;
        if (p > 0 && q > 0) { const rt = Math.sqrt(p * q); rawH += rt; dNum += rt * w; }
        dP += p * w; dQ += q * w;
      }
      const discH = (dP > 1e-6 && dQ > 1e-6) ? clamp(dNum / Math.sqrt(dP * dQ), 0, 1) : rawH;
      const vHist = 0.52 * rawH + 0.48 * discH;
      if (v === 0 || bank[v].isAnchor || bank[v].isPhoto || bank[v].isCorrection) idH = Math.max(idH, vHist);

      let zDot = 0, gDot = 0, rgbD = 0;
      for (let i = 0; i < PLEN; i++) {
        const w = W[i];
        zDot += cand.lc[i] * s.lc[i] * w;
        gDot += (cand.gx[i] * s.gx[i] + cand.gy[i] * s.gy[i]) * w;
        rgbD += ((Math.abs(cand.r[i] - s.r[i]) + Math.abs(cand.g[i] - s.g[i]) + Math.abs(cand.b[i] - s.b[i])) / 765) * w;
      }
      const rgbSim = Math.max(0, 1 - rgbD * 2.25);
      const zSim = (s.lNorm > 0.015 && cand.lNorm > 0.015) ? clamp((zDot / (s.lNorm * cand.lNorm) + 1) * 0.5, 0, 1) : rgbSim;
      const gSim = (s.gNorm > 0.015 && cand.gNorm > 0.015) ? clamp((gDot / (s.gNorm * cand.gNorm) + 1) * 0.5, 0, 1) : rgbSim;
      const vis = 0.42 * zSim + 0.34 * rgbSim + 0.24 * gSim;
      const comb = 0.27 * zSim + 0.23 * rgbSim + 0.34 * discH + 0.16 * gSim;
      if (comb > best) { best = comb; bestVis = vis; bestH = vHist; bestIdx = v; }
    }
    const rawBest = Math.max(0, best);
    let negSim = 0, negIdx = -1;
    if (negBank && negBank.length) {
      for (let n = 0; n < negBank.length; n++) {
        const nSig = negBank[n] && negBank[n].sig ? negBank[n].sig : negBank[n];
        const ns = compareNegMatch(cand, nSig);
        if (ns > negSim) { negSim = ns; negIdx = n; }
      }
      const relMargin = rawBest - negSim;
      const trueClearlyWins = rawBest >= 0.78 && relMargin >= 0.12;
      if (!trueClearlyWins && negSim > 0.62) {
        const closeness = clamp(1 - Math.max(0, relMargin) / 0.25, 0.2, 1.0);
        const pen = Math.pow((negSim - 0.62) / 0.38, 1.35) * 0.42 * closeness;
        const marginPen = relMargin < 0.08 ? (0.08 - relMargin) * 0.65 : 0;
        best = Math.max(0, best - pen - marginPen);
      }
    }
    return { comb: Math.max(0, best), rawBest, vis: bestVis, bestH, idH, bestIdx, negSim, negIdx };
  }

  function makeBoxThumb(box) {
    tCtx.fillStyle = "#090C11"; tCtx.fillRect(0, 0, 48, 48);
    tCtx.drawImage(aCan, box.x * AW, box.y * AH, Math.max(4, box.w * AW), Math.max(4, box.h * AH), 0, 0, 48, 48);
    return tCan.toDataURL("image/jpeg", 0.72);
  }

  function insertBankView(viewObj) {
    if (tr.bank.length < MAX_BANK) { tr.bank.push(viewObj); renderGallery(); return; }
    let evict = -1, minScore = Infinity;
    for (let i = 0; i < tr.bank.length; i++) {
      const b = tr.bank[i];
      if (b.isAnchor || b.isPhoto || b.isCorrection) continue;
      const sc = b.hits * 1000 + b.step;
      if (sc < minScore) { minScore = sc; evict = i; }
    }
    if (evict === -1) evict = tr.bank.findIndex(b => !b.isAnchor);
    if (evict >= 0) tr.bank[evict] = viewObj;
    renderGallery();
  }

  function inferPoseTag(baseH, currH, scaleR, scaleNovel) {
    if (scaleNovel) return scaleR > 1.15 ? "Vicino " + scaleR.toFixed(1) + "x" : "Lontano " + scaleR.toFixed(1) + "x";
    if (baseH === null || currH === null) return "Posa #" + (tr.bank.length + 1);
    let deg = ((currH - baseH) * 180) / Math.PI;
    while (deg > 180) deg -= 360;
    while (deg < -180) deg += 360;
    const a = Math.abs(deg);
    if (a <= 25) return "Fronte";
    if (a >= 150) return "Retro";
    if (a <= 65) return deg > 0 ? "3/4 Dx" : "3/4 Sx";
    if (a <= 115) return deg > 0 ? "Lato Dx" : "Lato Sx";
    return deg > 0 ? "Retro Dx" : "Retro Sx";
  }

  function insertNegEntry(sig, thumb) {
    if (!sig) return;
    let bestI = -1, bestS = 0;
    for (let i = 0; i < tr.negBank.length; i++) {
      const s = compareNegMatch(tr.negBank[i].sig, sig);
      if (s > bestS) { bestS = s; bestI = i; }
    }
    if (bestI >= 0 && bestS > 0.85) {
      tr.negBank[bestI].hits = (tr.negBank[bestI].hits || 1) + 1;
      if (thumb && !tr.negBank[bestI].thumb) tr.negBank[bestI].thumb = thumb;
      return;
    }
    negSeq++;
    const entry = {
      id: "neg-" + Date.now() + "-" + negSeq,
      label: "Imp. #" + negSeq,
      hits: 1,
      thumb: thumb || synthThumbFromSig(sig),
      sig
    };
    if (tr.negBank.length < MAX_NEG) {
      tr.negBank.push(entry);
      return;
    }
    let evict = 0, minHits = Infinity;
    for (let i = 0; i < tr.negBank.length; i++) {
      const h = tr.negBank[i].hits || 1;
      if (h < minHits) { minHits = h; evict = i; }
    }
    tr.negBank[evict] = entry;
  }

  function renderNegGallery() {
    const wrap = document.getElementById("negGalleryWrap");
    const empty = document.getElementById("negGalleryEmpty");
    const head = document.getElementById("negCountHead");
    if (head) head.textContent = tr.negBank.length + "/" + MAX_NEG;
    if (!wrap) return;
    wrap.innerHTML = "";
    if (empty) empty.style.display = tr.negBank.length ? "none" : "block";
    tr.negBank.forEach(n => {
      const card = document.createElement("div");
      card.className = "vcard neg";
      const thumbUrl = n.thumb || synthThumbFromSig(n.sig);
      if (thumbUrl) {
        const im = document.createElement("img");
        im.src = thumbUrl; im.alt = n.label;
        card.appendChild(im);
      }
      const sp = document.createElement("span");
      sp.textContent = (n.hits || 1) > 1 ? (n.label + " ×" + n.hits) : n.label;
      card.appendChild(sp);
      const del = document.createElement("button");
      del.className = "del"; del.textContent = "×"; del.title = "Rimuovi impostore dalla blacklist";
      del.onclick = () => {
        tr.negBank = tr.negBank.filter(x => x.id !== n.id);
        renderGallery(); syncButtons(); scheduleDiskSave();
      };
      card.appendChild(del);
      wrap.appendChild(card);
    });
  }

  function renderGallery() {
    const wrap = document.getElementById("galleryWrap");
    const empty = document.getElementById("galleryEmpty");
    const list = tr.bank;
    wrap.innerHTML = "";
    empty.style.display = list.length ? "none" : "block";
    list.forEach((v, idx) => {
      const card = document.createElement("div");
      card.className = "vcard" + (v.isPhoto ? " photo" : v.isCorrection ? " corr" : "") + (tr.status === "locked" && tr.activeIdx === idx ? " active" : "");
      if (v.thumb) {
        const im = document.createElement("img");
        im.src = v.thumb; im.alt = v.label;
        card.appendChild(im);
      }
      const sp = document.createElement("span");
      sp.textContent = v.label;
      card.appendChild(sp);
      if (v.isPhoto) {
        const del = document.createElement("button");
        del.className = "del"; del.textContent = "×"; del.title = "Rimuovi foto";
        del.onclick = () => {
          userPhotos = userPhotos.filter(p => p.id !== v.id);
          tr.bank = tr.bank.filter(b => b.id !== v.id);
          if (tr.bank.length === 0) tr = makeIdleTracker();
          renderGallery(); syncButtons();
        };
        card.appendChild(del);
      }
      wrap.appendChild(card);
    });
    renderNegGallery();
    document.getElementById("mMem").textContent = tr.bank.length + "/" + MAX_BANK;
    document.getElementById("mNeg").textContent = tr.negBank.length + "/" + MAX_NEG + " · " + tr.corrCount + " corr.";
  }

  function resetController() {
    ctl = { init: false, fx: 0.5, fy: 0.5, fvx: 0, fvy: 0, engaged: false, ax: 0.5, ay: 0.5, pendX: 0, pendY: 0, prevEX: 0, prevEY: 0, prevDx: 0, prevDy: 0 };
  }

  function showHudToast(text) {
    hudToast = { text, until: performance.now() + 2600 };
  }

  function addExclusionZone(box) {
    if (!tr.exclZones) tr.exclZones = [];
    tr.exclZones.push({
      cx: box.x + box.w / 2,
      cy: box.y + box.h / 2,
      r: Math.max(0.055, Math.max(box.w, box.h) * 0.80),
      ttl: EXCL_SEC
    });
    if (tr.exclZones.length > 8) tr.exclZones.shift();
  }

  function recordImpostorAndDepoison(imgData, trueSigOpt, overrideSig, skipExclZone) {
    const wrongSig = overrideSig || extractPatch(imgData, AW, AH, tr.box.x * AW, tr.box.y * AH, tr.box.w * AW, tr.box.h * AH, false);
    const thumb = overrideSig ? synthThumbFromSig(overrideSig) : makeBoxThumb(tr.box);
    insertNegEntry(wrongSig, thumb);
    if (!skipExclZone) addExclusionZone(tr.box);
    // Safe de-poisoning (v8.1): protect user photos, prior corrections, and views matching trueSig; never wipe bank empty
    const filtered = tr.bank.filter(v => {
      if (v.isPhoto || v.isCorrection) return true;
      const simImp = compareNegMatch(v.sig, wrongSig);
      if (trueSigOpt && compareSigs(v.sig, trueSigOpt) >= 0.72) return true;
      if (v.isAnchor) return simImp < 0.78;
      return simImp < 0.72;
    });
    if (filtered.length > 0) tr.bank = filtered;
    else if (tr.bank.length > 0) {
      const keep = tr.bank.filter(v => v.isPhoto || v.isCorrection || v.isAnchor).slice(0, 1);
      tr.bank = keep.length > 0 ? keep : tr.bank.slice(0, 1);
    }
  }

  function applyCorrectionBox(box, sourceTag) {
    if (!stream || vid.readyState < 2) return;
    drawVideoToAnalysis();
    const img = aCtx.getImageData(0, 0, AW, AH).data;
    const w = clamp(box.w, 0.03, 0.65), h = clamp(box.h, 0.03, 0.65);
    const x = clamp(box.x, 0, 1 - w), y = clamp(box.y, 0, 1 - h);
    if (tr.status === "idle") {
      lockBox({ x, y, w, h });
      showHudToast("Aggancio rapido (" + sourceTag + ")");
      return;
    }
    const trueSig = extractPatch(img, AW, AH, x * AW, y * AH, w * AW, h * AH, true);
    const oldCx = tr.box.x + tr.box.w / 2, oldCy = tr.box.y + tr.box.h / 2;
    const newCx = x + w / 2, newCy = y + h / 2;

    // Step A (v8.1): User correction ALWAYS wins — auto-purge conflicting impostors & overlapping exclusion zones!
    const beforeNegCount = tr.negBank.length;
    tr.negBank = tr.negBank.filter(n => compareNegMatch(n.sig, trueSig) < 0.65);
    const purgedNegs = beforeNegCount - tr.negBank.length;
    const clearRad = Math.max(w, h) * 0.6;
    tr.exclZones = (tr.exclZones || []).filter(z => Math.hypot(newCx - z.cx, newCy - z.cy) > z.r + clearRad);

    // Step B (v8.1): Only capture previous box as impostor if tracker was actually LOCKED on a genuinely distinct object
    // (NEVER when searching/lost, NEVER on overlapping re-centering, and NEVER if it matches trueSig or verified views!)
    if (tr.status === "locked") {
      const dist = Math.hypot(newCx - oldCx, newCy - oldCy);
      const wellSeparated = dist >= Math.max(tr.box.w, tr.box.h, w, h) * 1.05;
      const frameOldSig = extractPatch(img, AW, AH, tr.box.x * AW, tr.box.y * AH, tr.box.w * AW, tr.box.h * AH, false);
      const prevLockedSig = tr.lastSig || (tr.bank[tr.activeIdx] && tr.bank[tr.activeIdx].sig) || null;
      const usePrevSig = !wellSeparated && prevLockedSig && compareNegMatch(prevLockedSig, trueSig) < 0.55;
      const candidateOldSig = usePrevSig ? prevLockedSig : frameOldSig;
      const selfConflictSim = compareNegMatch(candidateOldSig, trueSig);
      const matchesVerifiedView = tr.bank.some(v => (v.isPhoto || v.isCorrection) && compareNegMatch(v.sig, candidateOldSig) >= 0.65);
      if (selfConflictSim < 0.55 && !matchesVerifiedView && (wellSeparated || usePrevSig)) {
        recordImpostorAndDepoison(img, trueSig, usePrevSig ? prevLockedSig : null, !wellSeparated);
      }
    }
    tr.lastSig = trueSig;

    tr.corrCount++;
    const needsAnchor = !tr.bank.some(b => b.isAnchor);
    const corrView = {
      id: "corr-" + Date.now() + "-" + tr.corrCount,
      label: "Corr. #" + tr.corrCount,
      isAnchor: needsAnchor, isPhoto: false, isCorrection: true,
      sig: trueSig, scale: needsAnchor ? 1 : (tr.scaleRatio || 1), heading: null,
      hits: 4, step: tr.step, thumb: makeBoxThumb({ x, y, w, h })
    };
    if (needsAnchor) { tr.bank.unshift(corrView); tr.anchorSize = { w, h }; }
    else insertBankView(corrView);
    tr.status = "locked";
    tr.box = { x, y, w, h };
    tr.cx = newCx; tr.cy = newCy;
    tr.vx = 0; tr.vy = 0; tr.conf = 0.99; tr.peakMargin = 0.35;
    tr.lost = 0; tr.streak = 0; tr.pending = null;
    tr.corrGrace = 0.65;
    tr.trail = [{ x: newCx, y: newCy }];
    tr.activeIdx = Math.max(0, tr.bank.findIndex(b => b.id === corrView.id));
    learnFlashUntil = performance.now() + 1400;
    resetController();
    const purgeNote = purgedNegs > 0 ? (" · puliti " + purgedNegs + " conflitti") : "";
    pushLogEvent("learning", "learning", "Correzione " + sourceTag + " #" + tr.corrCount, "Impostori: " + tr.negBank.length + "/" + MAX_NEG + purgeNote + " · aggancio protetto");
    showHudToast("CORREZIONE " + sourceTag + " #" + tr.corrCount + " · Impostori (" + tr.negBank.length + "/" + MAX_NEG + ")" + purgeNote);
    renderGallery();
    syncButtons();
    scheduleDiskSave();
  }

  function applyInGamePoint(screenNx, screenNy, sourceTag) {
    if (!stream || vid.readyState < 2) return;
    const cr = contentRect;
    const ax = clamp(cr.x + screenNx * cr.w, 0.04, 0.96);
    const ay = clamp(cr.y + screenNy * cr.h, 0.04, 0.96);
    const bw = tr.status !== "idle" ? Math.max(tr.box.w, (tr.anchorSize.w || 0.09) * 0.78) : 0.09;
    const bh = tr.status !== "idle" ? Math.max(tr.box.h, (tr.anchorSize.h || 0.12) * 0.78) : 0.12;
    applyCorrectionBox({ x: ax - bw / 2, y: ay - bh / 2, w: bw, h: bh }, sourceTag);
  }

  function blacklistCurrentAndSearch(sourceTag) {
    if (!stream || vid.readyState < 2 || tr.status === "idle") return;
    // v8.1 Safety: If not currently locked, NEVER pollute negBank with an empty/stale box!
    if (tr.status !== "locked") {
      tr.exclZones = [];
      tr.status = "lost"; tr.lost = 1.6; tr.streak = 0; tr.pending = null; tr.conf = 0; tr.corrGrace = 0;
      resetController();
      pushLogEvent("warning", "searching", "Ricerca Pulita (" + sourceTag + ")", "Nessun bersaglio agganciato: zone escluse azzerate · ricerca Re-ID avviata");
      showHudToast("RICERCA PULITA (" + sourceTag + ") · nessun impostore aggiunto");
      renderGallery();
      syncButtons();
      return;
    }
    drawVideoToAnalysis();
    const img = aCtx.getImageData(0, 0, AW, AH).data;
    recordImpostorAndDepoison(img, null);
    tr.status = "lost"; tr.lost = 1.6; tr.streak = 0; tr.pending = null; tr.conf = 0; tr.corrGrace = 0;
    resetController();
    pushLogEvent("warning", "searching", "Impostore Bloccato (" + sourceTag + ")", "Blacklist " + tr.negBank.length + "/" + MAX_NEG + " · esclusione zona 2.8s · ricerca avviata");
    showHudToast("IMPOSTORE BLOCCATO (" + sourceTag + ") · " + tr.negBank.length + "/" + MAX_NEG);
    renderGallery();
    syncButtons();
    scheduleDiskSave();
  }

  function handleBridgeActions(actions) {
    if (!Array.isArray(actions) || !actions.length) return;
    for (const act of actions) {
      const keyTag = act.key ? hkLabel(act.key) : "";
      if (act.type === "correct_auto") {
        if (cfg.mode === "relative_fps") applyInGamePoint(0.5, 0.5, keyTag || hkLabel(cfg.hotkeys.correctAuto));
        else applyInGamePoint(act.nx, act.ny, keyTag || hkLabel(cfg.hotkeys.correctAuto));
      } else if (act.type === "correct_cursor") {
        applyInGamePoint(act.nx, act.ny, keyTag || hkLabel(cfg.hotkeys.correctCursor));
      } else if (act.type === "correct_center") {
        applyInGamePoint(0.5, 0.5, keyTag || hkLabel(cfg.hotkeys.correctCenter));
      } else if (act.type === "correct_mouse4") {
        if (!cfg.useMouse4) continue;
        if (cfg.mode === "relative_fps") applyInGamePoint(0.5, 0.5, "Mouse4");
        else applyInGamePoint(act.nx, act.ny, "Mouse4");
      } else if (act.type === "blacklist_current") {
        blacklistCurrentAndSearch(keyTag || hkLabel(cfg.hotkeys.blacklist));
      }
    }
  }

  function lockBox(box) {
    if (!stream || vid.readyState < 2) return;
    drawVideoToAnalysis();
    const img = aCtx.getImageData(0, 0, AW, AH).data;
    const w = clamp(box.w, 0.03, 0.65), h = clamp(box.h, 0.03, 0.65);
    const x = clamp(box.x, 0, 1 - w), y = clamp(box.y, 0, 1 - h);
    const sig = extractPatch(img, AW, AH, x * AW, y * AH, w * AW, h * AH, true);
    const anchor = { id: "anchor-" + Date.now(), label: "Iniziale", isAnchor: true, isPhoto: false, isCorrection: false, sig, scale: 1, heading: null, hits: 1, step: 0, thumb: makeBoxThumb({ x, y, w, h }) };
    const keptViews = tr.status === "idle"
      ? tr.bank.map(b => b.isAnchor ? { ...b, isAnchor: false } : b)
      : tr.bank.filter(b => b.isPhoto || b.isCorrection);
    const keptNegs = tr.negBank.filter(n => compareNegMatch(n.sig, sig) < 0.65).slice(0, MAX_NEG);
    const keptCorr = tr.corrCount || 0;
    tr = {
      status: "locked",
      box: { x, y, w, h },
      anchorSize: { w, h },
      vx: 0, vy: 0, cx: x + w / 2, cy: y + h / 2,
      conf: 0.99, peakMargin: 0.3, scaleRatio: 1, depthTrend: "steady",
      lost: 0, step: 0, lastLearnStep: 0, lastLearnPos: { x: x + w / 2, y: y + h / 2 },
      baseHeading: null, activeIdx: 0,
      streak: 0, pending: null,
      bank: [anchor, ...keptViews].slice(0, MAX_BANK),
      negBank: keptNegs,
      exclZones: [],
      corrCount: keptCorr,
      corrGrace: 0.45,
      lastSig: sig,
      trail: [{ x: x + w / 2, y: y + h / 2 }]
    };
    resetController();
    renderGallery();
    syncButtons();
  }

  async function handlePhotoUpload(files) {
    const imgs = Array.from(files || []).filter(f => f.type.startsWith("image/"));
    if (!imgs.length) return;
    const off = document.createElement("canvas");
    off.width = 96; off.height = 96;
    const octx = off.getContext("2d", { willReadFrequently: true });
    for (const file of imgs) {
      await new Promise(resolve => {
        const url = URL.createObjectURL(file);
        const im = new Image();
        im.onload = () => {
          try {
            const sc = Math.max(96 / Math.max(1, im.width), 96 / Math.max(1, im.height));
            const dw = im.width * sc, dh = im.height * sc;
            octx.fillStyle = "#090C11"; octx.fillRect(0, 0, 96, 96);
            octx.drawImage(im, (96 - dw) / 2, (96 - dh) / 2, dw, dh);
            const data = octx.getImageData(0, 0, 96, 96).data;
            const sig = extractPatch(data, 96, 96, 6, 6, 84, 84, true);
            photoSeq++;
            const photoObj = {
              id: "photo-" + Date.now() + "-" + photoSeq,
              label: "Foto #" + photoSeq,
              isAnchor: false, isPhoto: true,
              sig, scale: 1, heading: null, hits: 3, step: 0,
              thumb: off.toDataURL("image/jpeg", 0.78)
            };
            userPhotos.push(photoObj);
            if (userPhotos.length > MAX_BANK - 1) userPhotos.shift();
            insertBankView(photoObj);
          } finally { URL.revokeObjectURL(url); resolve(); }
        };
        im.onerror = () => { URL.revokeObjectURL(url); resolve(); };
        im.src = url;
      });
    }
    renderGallery();
    syncButtons();
  }

  function isInHudEdge(cx, cy) {
    if (!cfg.ignoreHud) return false;
    if (cx < 0.035 || cx > 0.965 || cy < 0.035 || cy > 0.965) return true;
    return (cx < 0.22 || cx > 0.78) && (cy < 0.20 || cy > 0.82);
  }
  function isInExclZone(cx, cy) {
    if (!tr.exclZones || !tr.exclZones.length) return false;
    for (let i = 0; i < tr.exclZones.length; i++) {
      const z = tr.exclZones[i];
      if (Math.hypot(cx - z.cx, cy - z.cy) < z.r) return true;
    }
    return false;
  }

  function stepCV(dt) {
    if (tr.status === "idle" || tr.bank.length === 0) return;
    tr.step++;
    tr.corrGrace = Math.max(0, (tr.corrGrace || 0) - dt);
    const inGrace = tr.corrGrace > 0;
    if (tr.exclZones && tr.exclZones.length) {
      tr.exclZones = tr.exclZones.map(z => ({ ...z, ttl: z.ttl - dt })).filter(z => z.ttl > 0);
    }
    const img = aCtx.getImageData(0, 0, AW, AH).data;
    const bw = Math.max(6, tr.box.w * AW), bh = Math.max(6, tr.box.h * AH);

    const sw = window.screen.width || 1920, sh = window.screen.height || 1080;
    const camShiftX = (cfg.armed && !pausedF8 && !userHandOverride && cfg.mode === "relative_fps") ? -(lastCmd.dx / sw) * 1.15 : 0;
    const camShiftY = (cfg.armed && !pausedF8 && !userHandOverride && cfg.mode === "relative_fps") ? -(lastCmd.dy / sh) * (cfg.invY ? -1.15 : 1.15) : 0;

    const predCx = clamp(tr.cx + tr.vx * dt * 0.65 + camShiftX, tr.box.w / 2, 1 - tr.box.w / 2);
    const predCy = clamp(tr.cy + tr.vy * dt * 0.65 + camShiftY, tr.box.h / 2, 1 - tr.box.h / 2);
    const px = predCx * AW - bw / 2, py = predCy * AH - bh / 2;
    const rec = tr.status === "searching" || tr.status === "lost";
    const verify = rec && tr.pending !== null;
    const globalScan = rec && !verify && (tr.status === "lost" || tr.step % 2 === 0);

    let minX, maxX, minY, maxY, step;
    if (verify) {
      const ppx = tr.pending.x * AW, ppy = tr.pending.y * AH;
      minX = Math.max(0, Math.floor(ppx - bw * 0.8)); maxX = Math.min(Math.floor(AW - bw), Math.ceil(ppx + bw * 0.8));
      minY = Math.max(0, Math.floor(ppy - bh * 0.8)); maxY = Math.min(Math.floor(AH - bh), Math.ceil(ppy + bh * 0.8));
      step = 3;
    } else if (globalScan) {
      minX = 0; maxX = Math.max(0, Math.floor(AW - bw)); minY = 0; maxY = Math.max(0, Math.floor(AH - bh));
      step = Math.max(6, Math.round(Math.min(bw, bh) * 0.42));
    } else {
      const boost = Math.hypot(lastCmd.dx, lastCmd.dy) * 0.72 + (userHandOverride ? 24 : 0);
      const rx = rec ? AW * 0.36 : Math.max(24, bw * 0.90 + boost);
      const ry = rec ? AH * 0.36 : Math.max(20, bh * 0.90 + boost);
      minX = Math.max(0, Math.floor(px - rx)); maxX = Math.min(Math.floor(AW - bw), Math.ceil(px + rx));
      minY = Math.max(0, Math.floor(py - ry)); maxY = Math.min(Math.floor(AH - bh), Math.ceil(py + ry));
      step = rec ? 5 : 3;
    }

    let bestObj = -1, bestM = { comb: 0, rawBest: 0, vis: 0, bestH: 0, idH: 0, bestIdx: 0, negSim: 0, negIdx: -1 }, bx = clamp(px, 0, AW - bw), by = clamp(py, 0, AH - bh);
    const coarsePeaks = [];
    const diag = Math.max(1, Math.hypot(maxX - minX, maxY - minY));
    for (let sy = minY; sy <= maxY; sy += step) {
      const candCy = (sy + bh * 0.5) / AH;
      for (let sx = minX; sx <= maxX; sx += step) {
        const candCx = (sx + bw * 0.5) / AW;
        if (rec && isInExclZone(candCx, candCy)) continue;
        if (globalScan && isInHudEdge(candCx, candCy)) continue;
        const m = scoreGallery(extractPatch(img, AW, AH, sx, sy, bw, bh, false), tr.bank, tr.negBank);
        if (m.idH < 0.35 && m.bestH < 0.45) continue;
        if (m.comb > 0.35) coarsePeaks.push({ x: sx, y: sy, s: m.comb });
        const obj = m.comb - (globalScan ? 0 : (Math.hypot(sx - px, sy - py) / diag) * 0.12);
        if (obj > bestObj) { bestObj = obj; bestM = m; bx = sx; by = sy; }
      }
    }
    const sepD = Math.max(bw, bh) * 0.85;
    let secondBest = 0;
    for (let i = 0; i < coarsePeaks.length; i++) {
      const cp = coarsePeaks[i];
      if (cp.s > secondBest && Math.hypot(cp.x - bx, cp.y - by) >= sepD) secondBest = cp.s;
    }
    if (bestObj > 0) {
      const fMinX = Math.max(0, Math.floor(bx - step)), fMaxX = Math.min(Math.floor(AW - bw), Math.ceil(bx + step));
      const fMinY = Math.max(0, Math.floor(by - step)), fMaxY = Math.min(Math.floor(AH - bh), Math.ceil(by + step));
      for (let sy = fMinY; sy <= fMaxY; sy++) {
        const candCy = (sy + bh * 0.5) / AH;
        for (let sx = fMinX; sx <= fMaxX; sx++) {
          const candCx = (sx + bw * 0.5) / AW;
          if (rec && isInExclZone(candCx, candCy)) continue;
          if (globalScan && isInHudEdge(candCx, candCy)) continue;
          const m = scoreGallery(extractPatch(img, AW, AH, sx, sy, bw, bh, false), tr.bank, tr.negBank);
          if (m.idH < 0.35 && m.bestH < 0.45) continue;
          const obj = m.comb - (globalScan ? 0 : (Math.hypot(sx - px, sy - py) / diag) * 0.06);
          if (obj > bestObj) { bestObj = obj; bestM = m; bx = sx; by = sy; }
        }
      }
    }
    tr.conf = clamp(bestM.comb, 0, 1);
    tr.peakMargin = Math.max(0, tr.conf - secondBest);

    const bestCx = (bx + bw * 0.5) / AW, bestCy = (by + bh * 0.5) / AH;
    const relMargin = bestM.rawBest - bestM.negSim;
    const trueClearlyWins = bestM.rawBest >= 0.78 && relMargin >= 0.12;
    const trueClearlyWinsRec = bestM.rawBest >= 0.80 && relMargin >= 0.14;
    const blockedByNeg = !inGrace && !trueClearlyWins && ((bestM.negSim >= 0.66 && relMargin < 0.10) || (bestM.negSim >= 0.84 && relMargin < 0.16));
    const blockedByNegRec = !trueClearlyWinsRec && ((bestM.negSim >= 0.62 && relMargin < 0.14) || (bestM.negSim >= 0.80 && relMargin < 0.20));
    if ((blockedByNeg || (rec && blockedByNegRec)) && bestM.negIdx >= 0 && tr.negBank[bestM.negIdx] && tr.step % 15 === 0) {
      tr.negBank[bestM.negIdx].hits = Math.min(999, (tr.negBank[bestM.negIdx].hits || 1) + 1);
    }

    // Strict 3-frame Re-acquisition (v8.1: relative anti-impostor + relaxed uniqueness for real 3D scenes)
    if (rec && !blockedByNegRec && !isInExclZone(bestCx, bestCy) && tr.conf >= 0.68 && bestM.idH >= 0.54 && bestM.vis >= 0.58 && (tr.peakMargin >= 0.025 || tr.conf >= 0.76)) {
      const cBox = { x: clamp(bx / AW, 0, 1 - tr.box.w), y: clamp(by / AH, 0, 1 - tr.box.h), w: tr.box.w, h: tr.box.h };
      const ok = tr.pending && Math.hypot(cBox.x - tr.pending.x, cBox.y - tr.pending.y) < 0.12;
      tr.streak = ok ? tr.streak + 1 : 1;
      tr.pending = cBox;
      if (tr.streak >= 3) {
        tr.status = "locked"; tr.box = cBox; tr.cx = cBox.x + cBox.w / 2; tr.cy = cBox.y + cBox.h / 2;
        tr.vx = 0; tr.vy = 0; tr.lost = 0; tr.streak = 0; tr.pending = null; tr.corrGrace = 0; tr.trail = [{ x: tr.cx, y: tr.cy }];
        tr.activeIdx = bestM.bestIdx;
        if (tr.bank[bestM.bestIdx]) tr.bank[bestM.bestIdx].hits++;
        resetController(); renderGallery(); syncButtons();
      }
      return;
    }

    // Single-frame teleport / jump guard so passing lookalikes can't steal the box!
    const jumpDist = Math.hypot(bx - px, by - py);
    const largeJump = !rec && jumpDist > Math.max(bw, bh) * 1.35;
    const passLock = !rec && !blockedByNeg && (inGrace
      ? bestM.rawBest >= 0.42
      : (tr.conf >= (largeJump ? 0.76 : 0.56) &&
         bestM.idH >= (largeJump ? 0.62 : 0.45) &&
         bestM.vis >= (largeJump ? 0.66 : 0.44)));

    if (passLock) {
      // Conservative Foreground-Dominant Scale Adaptation (clamped >= MIN_SCALE = 0.65x to prevent box collapse)
      let nextW = tr.box.w, nextH = tr.box.h;
      if (tr.conf >= 0.74 && tr.peakMargin >= 0.06) {
        const cpx = bx + bw / 2, cpy = by + bh / 2;
        const refSig = (tr.bank[bestM.bestIdx] || tr.bank[0]).sig;
        const baseScore = 0.36 * bestM.comb + 0.36 * scoreRingContrast(img, bx, by, bw, bh, refSig) + 0.28 * scoreScaleContext(img, bx, by, bw, bh, refSig);
        let bestSc = baseScore, bfw = 1, bfh = 1;
        const cands = (tr.step % 3 === 0) ? [[0.93, 0.93], [1.07, 1.07], [0.95, 1.0], [1.05, 1.0]] : [[0.93, 0.93], [1.07, 1.07]];
        for (const [fw, fh] of cands) {
          const cw = tr.box.w * fw, ch = tr.box.h * fh;
          const rw = cw / Math.max(0.02, tr.anchorSize.w), rh = ch / Math.max(0.02, tr.anchorSize.h);
          const asp = rw / Math.max(0.05, rh);
          if (rw < MIN_SCALE || rw > 2.40 || rh < MIN_SCALE || rh > 2.40 || asp < 0.65 || asp > 1.55) continue;
          const cbw = cw * AW, cbh = ch * AH, cx0 = cpx - cbw / 2, cy0 = cpy - cbh / 2;
          if (cbw < 6 || cbh < 6 || cx0 < 0 || cy0 < 0 || cx0 + cbw > AW || cy0 + cbh > AH) continue;
          const sm = scoreGallery(extractPatch(img, AW, AH, cx0, cy0, cbw, cbh, false), tr.bank, tr.negBank);
          const sc = 0.36 * sm.comb + 0.36 * scoreRingContrast(img, cx0, cy0, cbw, cbh, refSig) + 0.28 * scoreScaleContext(img, cx0, cy0, cbw, cbh, refSig);
          if (sc > bestSc + 0.010) { bestSc = sc; bfw = fw; bfh = fh; }
        }
        if (bfw !== 1 || bfh !== 1) {
          const tw = clamp(tr.box.w * bfw, Math.max(0.024, tr.anchorSize.w * MIN_SCALE), Math.min(0.68, tr.anchorSize.w * 2.40));
          const th = clamp(tr.box.h * bfh, Math.max(0.028, tr.anchorSize.h * MIN_SCALE), Math.min(0.68, tr.anchorSize.h * 2.40));
          nextW = tr.box.w + (tw - tr.box.w) * 0.18;
          nextH = tr.box.h + (th - tr.box.h) * 0.18;
        }
        const aDelta = (nextW * nextH - tr.box.w * tr.box.h) / Math.max(1e-5, tr.box.w * tr.box.h);
        if (aDelta > 0.01) tr.depthTrend = "approaching";
        else if (aDelta < -0.01) tr.depthTrend = "receding";
        else if (tr.step % 6 === 0) tr.depthTrend = "steady";
      }

      tr.box.w = nextW; tr.box.h = nextH;
      tr.scaleRatio = Number(Math.sqrt((nextW * nextH) / Math.max(1e-4, tr.anchorSize.w * tr.anchorSize.h)).toFixed(2));

      const mx = (bx + bw / 2) / AW, my = (by + bh / 2) / AH;
      const g = clamp(0.62 + tr.conf * 0.30, 0.62, 0.92);
      const ncx = clamp(predCx + g * (mx - predCx), nextW / 2, 1 - nextW / 2);
      const ncy = clamp(predCy + g * (my - predCy), nextH / 2, 1 - nextH / 2);
      tr.vx = clamp(tr.vx * 0.5 + ((ncx - tr.cx) / dt) * 0.5, -1.8, 1.8);
      tr.vy = clamp(tr.vy * 0.5 + ((ncy - tr.cy) / dt) * 0.5, -1.8, 1.8);
      tr.cx = ncx; tr.cy = ncy;
      tr.box.x = clamp(ncx - nextW / 2, 0, 1 - nextW);
      tr.box.y = clamp(ncy - nextH / 2, 0, 1 - nextH);
      tr.lost = 0; tr.streak = 0; tr.pending = null;
      tr.activeIdx = bestM.bestIdx;
      if (tr.bank[bestM.bestIdx]) tr.bank[bestM.bestIdx].hits++;
      if (tr.step % 4 === 0 || !tr.lastSig) {
        tr.lastSig = extractPatch(img, AW, AH, tr.box.x * AW, tr.box.y * AH, tr.box.w * AW, tr.box.h * AH, false);
      }

      tr.trail.push({ x: ncx, y: ncy });
      if (tr.trail.length > 36) tr.trail.shift();

      // Anti-Poisoning Event-Driven 16-View Learning
      const spd = Math.hypot(tr.vx, tr.vy);
      const currH = spd > 0.045 ? Math.atan2(tr.vy, tr.vx) : null;
      if (tr.baseHeading === null && currH !== null) tr.baseHeading = currH;
      const movedDist = tr.lastLearnPos ? Math.hypot(ncx - tr.lastLearnPos.x, ncy - tr.lastLearnPos.y) : 1;

      if (tr.conf >= 0.72 && bestM.idH >= 0.64 && tr.peakMargin >= 0.08 && bestM.negSim < 0.60 && tr.step - tr.lastLearnStep >= 22) {
        const headingNovel = currH !== null && movedDist >= 0.025 && tr.bank.every(b => b.heading === null || angDist(b.heading, currH) >= (38 * Math.PI) / 180);
        const scaleNovel = tr.bank.every(b => Math.abs(tr.scaleRatio - (b.scale || 1)) / Math.max(0.35, b.scale || 1) >= 0.22);
        const poseNovel = bestM.vis < 0.82 && (spd > 0.025 || movedDist >= 0.018 || bestM.vis < 0.74);
        const notDuplicate = bestM.vis < 0.87 || scaleNovel;

        if (notDuplicate && (headingNovel || scaleNovel || poseNovel)) {
          const fresh = extractPatch(img, AW, AH, tr.box.x * AW, tr.box.y * AH, tr.box.w * AW, tr.box.h * AH, true);
          const tag = inferPoseTag(tr.baseHeading, currH, tr.scaleRatio, scaleNovel && !headingNovel);
          insertBankView({
            id: "auto-" + tr.step,
            label: tag,
            isAnchor: false, isPhoto: false, isCorrection: false,
            sig: fresh, scale: tr.scaleRatio, heading: currH,
            hits: 1, step: tr.step,
            thumb: makeBoxThumb(tr.box)
          });
          tr.lastLearnStep = tr.step;
          tr.lastLearnPos = { x: ncx, y: ncy };
          syncButtons();
        }
      }
      return;
    }

    tr.lost += dt; tr.streak = 0; tr.pending = null; tr.depthTrend = "steady"; tr.corrGrace = 0;
    tr.status = tr.lost > 1.5 ? "lost" : "searching";
  }

  function sendMouse(dt) {
    const active = tr.status === "locked" && tr.conf >= cfg.minC && !userHandOverride;
    if (!active) {
      ctl.engaged = false; ctl.pendX *= 0.5; ctl.pendY *= 0.5; ctl.prevDx = 0; ctl.prevDy = 0;
      lastCmd = { active: false, engaged: false, nx: ctl.fx, ny: ctl.fy, dx: 0, dy: 0 };
      return;
    }
    const cr = contentRect;
    const rawX = clamp((tr.cx - cr.x) / Math.max(0.01, cr.w), 0, 1);
    const rawY = clamp((tr.cy - cr.y) / Math.max(0.01, cr.h), 0, 1);
    const sw = window.screen.width || 1920, sh = window.screen.height || 1080;

    if (!ctl.init) {
      ctl.init = true; ctl.fx = rawX; ctl.fy = rawY; ctl.ax = rawX; ctl.ay = rawY;
      ctl.prevEX = (rawX - 0.5) * sw; ctl.prevEY = (rawY - 0.5) * sh * (cfg.invY ? -1 : 1);
    } else {
      const rvx = (rawX - ctl.fx) / dt, rvy = (rawY - ctl.fy) / dt;
      const da = lpAlpha(dt, 2.2);
      ctl.fvx += da * (rvx - ctl.fvx); ctl.fvy += da * (rvy - ctl.fvy);
      const spd = Math.hypot(ctl.fvx, ctl.fvy);
      const minCut = 2.8 - cfg.smooth * 2.2;
      const beta = 4.5 * (1 - cfg.smooth * 0.55);
      const a = lpAlpha(dt, minCut + beta * spd);
      ctl.fx += a * (rawX - ctl.fx); ctl.fy += a * (rawY - ctl.fy);
    }

    const ex = (ctl.fx - 0.5) * sw;
    const ey = (ctl.fy - 0.5) * sh * (cfg.invY ? -1 : 1);
    const rad = Math.hypot(ex, ey);
    const movedPx = Math.hypot((ctl.fx - ctl.ax) * sw, (ctl.fy - ctl.ay) * sh);

    const wakeR = cfg.dead + Math.max(4, cfg.minM * 1.1);
    const stopR = Math.max(2, cfg.dead * 0.75);
    if (cfg.mode === "absolute_cursor") {
      if (!ctl.engaged && movedPx >= cfg.minM) ctl.engaged = true;
      else if (ctl.engaged && movedPx < Math.max(1.5, cfg.minM * 0.45)) { ctl.engaged = false; ctl.ax = ctl.fx; ctl.ay = ctl.fy; }
      if (ctl.engaged) { ctl.ax = ctl.fx; ctl.ay = ctl.fy; }
    } else {
      if (!ctl.engaged) {
        if ((rad > wakeR && movedPx >= cfg.minM) || rad > wakeR * 2.2) ctl.engaged = true;
      } else if (rad <= stopR) {
        ctl.engaged = false; ctl.ax = ctl.fx; ctl.ay = ctl.fy;
      }
    }

    const pDecay = Math.pow(0.08, dt * 3.2);
    ctl.pendX *= pDecay; ctl.pendY *= pDecay;

    let dx = 0, dy = 0;
    if (ctl.engaged && cfg.mode === "relative_fps") {
      const latW = cfg.antiW * 2.6;
      const pex = ex - ctl.pendX * latW;
      const pey = ey - ctl.pendY * latW;
      const evx = (ex - ctl.prevEX) / dt, evy = (ey - ctl.prevEY) / dt;
      const kd = 0.045 * cfg.antiW;
      const pdx = pex + evx * kd, pdy = pey + evy * kd;
      const pm = Math.hypot(pdx, pdy);

      if (pm > stopR) {
        const exc = pm - stopR;
        const normE = Math.min(1, exc / 260);
        const shaped = Math.pow(normE, 1.32) * 260 + Math.max(0, exc - 260);
        const sc = (shaped / pm) * 0.095 * cfg.sens;
        let tdx = pdx * sc, tdy = pdy * sc;
        if (tdx * ex < 0) tdx = 0;
        if (tdy * ey < 0) tdy = 0;
        const mag = Math.hypot(tdx, tdy);
        if (mag > cfg.maxStep) { tdx *= cfg.maxStep / mag; tdy *= cfg.maxStep / mag; }

        const maxAcc = Math.max(2.5, cfg.maxStep * 0.28);
        const dfx = tdx - ctl.prevDx, dfy = tdy - ctl.prevDy;
        const dm = Math.hypot(dfx, dfy);
        if (dm > maxAcc) { dx = ctl.prevDx + dfx * (maxAcc / dm); dy = ctl.prevDy + dfy * (maxAcc / dm); }
        else { dx = tdx; dy = tdy; }
      } else {
        dx = ctl.prevDx * 0.35; dy = ctl.prevDy * 0.35;
      }
      dx = Math.abs(dx) < 0.25 ? 0 : Number(dx.toFixed(2));
      dy = Math.abs(dy) < 0.25 ? 0 : Number(dy.toFixed(2));
      ctl.pendX += dx; ctl.pendY += dy;
    }
    ctl.prevEX = ex; ctl.prevEY = ey; ctl.prevDx = dx; ctl.prevDy = dy;
    lastCmd = { active: true, engaged: ctl.engaged, nx: ctl.fx, ny: ctl.fy, dx, dy };

    const shouldSend = cfg.armed && ctl.engaged && (cfg.mode === "absolute_cursor" || dx !== 0 || dy !== 0);
    if (shouldSend && !inFlight) {
      inFlight = true;
      fetch("/aim", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ active: true, mode: cfg.mode, normX: ctl.fx, normY: ctl.fy, deltaX: dx, deltaY: dy }),
      }).then(r => r.json()).then(d => {
        bridgeErr = false;
        pausedF8 = Boolean(d.paused);
        userHandOverride = Boolean(d.userOverride);
        if (d.actions && d.actions.length) handleBridgeActions(d.actions);
        if (userHandOverride) { ctl.pendX = 0; ctl.pendY = 0; ctl.prevDx = 0; ctl.prevDy = 0; ctl.engaged = false; }
        updateBridgeBadge();
      }).catch(() => { bridgeErr = true; updateBridgeBadge(); }).finally(() => { inFlight = false; });
    }
  }

  function updateBridgeBadge() {
    const el = document.getElementById("bridgeStatus");
    const pLbl = hkLabel(cfg.hotkeys.pause);
    const hkSum = [hkLabel(cfg.hotkeys.correctAuto), hkLabel(cfg.hotkeys.blacklist), pLbl].filter(x => x !== "Disattivo").join(" / ");
    if (bridgeErr) { el.textContent = "Errore connessione bridge locale"; el.className = "badge"; el.style.color = "#F43F5E"; }
    else if (pausedF8) { el.textContent = "In pausa (premi " + pLbl + " per riprendere)"; el.className = "badge paused"; el.style.color = ""; }
    else if (userHandOverride) { el.textContent = "Mano utente rilevata (pausa 0.4s)"; el.className = "badge hand"; el.style.color = ""; }
    else { el.textContent = "Bridge Attivo · " + (hkSum || "Tasti Personalizzati"); el.className = "badge"; el.style.color = ""; }
  }

  // Always poll /ping quickly when streaming so in-game hotkeys (NumPad / Mouse4) work immediately!
  let lastPing = 0;
  setInterval(() => {
    const now = performance.now();
    const interval = stream ? 170 : 1200;
    if (now - lastPing < interval || inFlight) return;
    lastPing = now;
    fetch("/ping").then(r => r.json()).then(d => {
      bridgeErr = false;
      pausedF8 = Boolean(d.paused);
      userHandOverride = Boolean(d.userOverride);
      if (d.actions && d.actions.length) handleBridgeActions(d.actions);
      updateBridgeBadge();
    }).catch(() => { bridgeErr = true; updateBridgeBadge(); });
  }, 160);

  function drawVideoToAnalysis() {
    aCtx.fillStyle = "#090C11"; aCtx.fillRect(0, 0, AW, AH);
    const vw = vid.videoWidth || SW, vh = vid.videoHeight || SH;
    const sc = Math.min(AW / vw, AH / vh);
    const dw = vw * sc, dh = vh * sc, dx = (AW - dw) / 2, dy = (AH - dh) / 2;
    contentRect = { x: dx / AW, y: dy / AH, w: dw / AW, h: dh / AH };
    aCtx.drawImage(vid, dx, dy, dw, dh);
  }

  function drawBrackets(x, y, w, h, len) {
    ctx.beginPath();
    ctx.moveTo(x, y + len); ctx.lineTo(x, y); ctx.lineTo(x + len, y);
    ctx.moveTo(x + w - len, y); ctx.lineTo(x + w, y); ctx.lineTo(x + w, y + len);
    ctx.moveTo(x + w, y + h - len); ctx.lineTo(x + w, y + h); ctx.lineTo(x + w - len, y + h);
    ctx.moveTo(x + len, y + h); ctx.lineTo(x, y + h); ctx.lineTo(x, y + h - len);
    ctx.stroke();
  }

  let lastT = performance.now(), lastUi = 0, lastLogUi = 0, lastIdleDraw = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    if (!stream && now - lastIdleDraw < 140) return;
    if (!stream) lastIdleDraw = now;
    const dt = clamp((now - lastT) / 1000, 0.01, 0.05);
    lastT = now;
    ctx.fillStyle = "#090C11"; ctx.fillRect(0, 0, SW, SH);
    const vis = resolveBoxVisual(now);
    if (stream && vid.readyState >= 2 && vid.videoWidth > 0) {
      drawVideoToAnalysis();
      stepCV(dt);
      sendMouse(dt);
      const liveVis = resolveBoxVisual(now);
      stepSessionLog(now, liveVis);
      const cr = contentRect;
      ctx.drawImage(vid, cr.x * SW, cr.y * SH, cr.w * SW, cr.h * SH);

      const dzR = Math.max(8, (cfg.dead / (window.screen.width || 1920)) * SW);
      ctx.strokeStyle = lastCmd.engaged ? "rgba(245,158,11,0.5)" : "rgba(16,185,129,0.45)";
      ctx.lineWidth = 1.25; ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.arc(SW / 2, SH / 2, dzR, 0, Math.PI * 2); ctx.stroke();
      ctx.setLineDash([]);
      ctx.strokeStyle = "rgba(148,163,184,0.4)"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(SW / 2 - 12, SH / 2); ctx.lineTo(SW / 2 + 12, SH / 2);
      ctx.moveTo(SW / 2, SH / 2 - 12); ctx.lineTo(SW / 2, SH / 2 + 12); ctx.stroke();

      if (tr.exclZones && tr.exclZones.length) {
        ctx.save();
        ctx.strokeStyle = "rgba(244,63,94,0.65)";
        ctx.fillStyle = "rgba(244,63,94,0.08)";
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 4]);
        for (const z of tr.exclZones) {
          const rx = z.r * SW, ry = z.r * SH;
          ctx.beginPath();
          ctx.ellipse(z.cx * SW, z.cy * SH, rx, ry, 0, 0, Math.PI * 2);
          ctx.fill(); ctx.stroke();
        }
        ctx.restore();
      }

      if (tr.trail.length > 1) {
        ctx.strokeStyle = liveVis.trail; ctx.lineWidth = 2;
        ctx.beginPath();
        for (let i = 0; i < tr.trail.length; i++) {
          const tx = tr.trail[i].x * SW, ty = tr.trail[i].y * SH;
          if (i === 0) ctx.moveTo(tx, ty); else ctx.lineTo(tx, ty);
        }
        ctx.stroke();
      }

      if (tr.status !== "idle") {
        const x = tr.box.x * SW, y = tr.box.y * SH, w = tr.box.w * SW, h = tr.box.h * SH;
        if (liveVis.code !== "optimal") { ctx.fillStyle = liveVis.fill; ctx.fillRect(x, y, w, h); }
        ctx.strokeStyle = liveVis.hex;
        ctx.lineWidth = (liveVis.code === "learning" || liveVis.code === "error") ? 3 : 2.5;
        drawBrackets(x, y, w, h, Math.min(22, Math.max(10, Math.min(w, h) * 0.28)));
        ctx.save();
        ctx.strokeStyle = liveVis.hex;
        ctx.globalAlpha = liveVis.dashed ? 0.72 : 0.34;
        ctx.lineWidth = liveVis.dashed ? 1.5 : 1;
        if (liveVis.dashed) ctx.setLineDash([6, 4]);
        ctx.strokeRect(x, y, w, h);
        ctx.restore();

        const txt = "[" + liveVis.tag + "] " + Math.round(tr.conf * 100) + "% · " + tr.scaleRatio.toFixed(2) + "x";
        ctx.font = "600 12px monospace";
        const tw = ctx.measureText(txt).width + 18;
        const ty = Math.max(0, y - 24);
        ctx.fillStyle = "rgba(9,12,17,0.9)"; ctx.fillRect(x, ty, tw, 21);
        ctx.fillStyle = liveVis.hex; ctx.fillRect(x, ty, 4, 21);
        ctx.fillStyle = "#F8FAFC"; ctx.fillText(txt, x + 9, ty + 14);
      }
      if (drag.active) {
        const x = Math.min(drag.x0, drag.x1) * SW, y = Math.min(drag.y0, drag.y1) * SH;
        const w = Math.abs(drag.x1 - drag.x0) * SW, h = Math.abs(drag.y1 - drag.y0) * SH;
        ctx.strokeStyle = "#F59E0B"; ctx.lineWidth = 2; ctx.strokeRect(x, y, w, h);
      }
      if (hudToast.until > now) {
        ctx.font = "600 13px monospace";
        const tw = ctx.measureText(hudToast.text).width + 24;
        const tx = Math.max(12, (SW - tw) / 2);
        ctx.fillStyle = "rgba(9,12,17,0.92)"; ctx.fillRect(tx, 14, tw, 28);
        ctx.strokeStyle = "#38BDF8"; ctx.lineWidth = 1.5; ctx.strokeRect(tx, 14, tw, 28);
        ctx.fillStyle = "#E0F2FE"; ctx.fillText(hudToast.text, tx + 12, 32);
      }
    } else {
      stepSessionLog(now, vis);
    }
    if (now - lastUi > 110) {
      lastUi = now;
      const curVis = resolveBoxVisual(now);
      const stEl = document.getElementById("statusText");
      stEl.textContent = curVis.tag;
      stEl.style.color = curVis.hex;
      document.getElementById("mConf").textContent = tr.status === "idle" ? "--%" : Math.round(tr.conf * 100) + "%";
      document.getElementById("mMem").textContent = tr.bank.length + "/" + MAX_BANK;
      document.getElementById("mNeg").textContent = tr.negBank.length + "/" + MAX_NEG + " · " + tr.corrCount + " corr.";
      document.getElementById("mDelta").textContent = lastCmd.dx.toFixed(1) + " / " + lastCmd.dy.toFixed(1) + " px";

      const scEl = document.getElementById("mScale");
      const dTxt = tr.depthTrend === "approaching" ? "Avvicinamento" : tr.depthTrend === "receding" ? "Allontanamento" : "Stabile";
      scEl.textContent = tr.scaleRatio.toFixed(2) + "x · " + dTxt;
      scEl.style.color = tr.depthTrend === "approaching" ? "#10B981" : tr.depthTrend === "receding" ? "#38BDF8" : "#E2E8F0";

      const engEl = document.getElementById("mEngage");
      if (userHandOverride) { engEl.textContent = "MANO UTENTE"; engEl.style.color = "#A78BFA"; }
      else if (lastCmd.engaged) { engEl.textContent = "INSEGUIMENTO"; engEl.style.color = "#10B981"; }
      else if (tr.status === "locked") { engEl.textContent = "ZONA CALMA"; engEl.style.color = "#94A3B8"; }
      else { engEl.textContent = "FERMO"; engEl.style.color = "#64748B"; }
    }
    if (now - lastLogUi > 600 && !document.getElementById("paneLog").classList.contains("hidden")) {
      lastLogUi = now;
      renderLogPanel();
    }
  }
  requestAnimationFrame(loop);

  function syncButtons() {
    const hasAuto = tr.bank.some(b => !b.isAnchor && !b.isPhoto && !b.isCorrection);
    document.getElementById("btnStop").disabled = !stream;
    document.getElementById("btnUnlock").disabled = tr.status === "idle";
    document.getElementById("btnSaveView").disabled = tr.status !== "locked";
    document.getElementById("btnMarkError").disabled = tr.status === "idle";
    document.getElementById("btnClearNeg").disabled = tr.negBank.length === 0;
    document.getElementById("btnResetMem").disabled = !hasAuto;
    document.getElementById("btnSearchPhotos").disabled = !(stream && tr.bank.length > 0 && tr.status === "idle");
  }

  async function startShare() {
    try {
      if (stream) stream.getTracks().forEach(t => t.stop());
      stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 60 } }, audio: false });
      vid.srcObject = stream; await vid.play();
      overlay.classList.add("hidden");
      stream.getVideoTracks()[0].onended = stopShare;
      syncButtons();
    } catch (e) {}
  }
  function stopShare() {
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    vid.srcObject = null; tr = makeIdleTracker(true);
    resetController(); overlay.classList.remove("hidden"); renderGallery(); syncButtons();
  }

  function normPt(e) {
    const r = view.getBoundingClientRect();
    return { x: clamp((e.clientX - r.left) / r.width, 0, 1), y: clamp((e.clientY - r.top) / r.height, 0, 1) };
  }
  view.addEventListener("pointerdown", e => {
    if (!stream) return;
    const p = normPt(e); drag = { active: true, x0: p.x, y0: p.y, x1: p.x, y1: p.y };
  });
  view.addEventListener("pointermove", e => { if (!drag.active) return; const p = normPt(e); drag.x1 = p.x; drag.y1 = p.y; });
  view.addEventListener("pointerup", e => {
    if (!drag.active) return; drag.active = false;
    const w = Math.abs(drag.x1 - drag.x0), h = Math.abs(drag.y1 - drag.y0);
    const box = (w > 0.025 && h > 0.025)
      ? { x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w, h }
      : { x: drag.x0 - 0.04, y: drag.y0 - 0.05, w: 0.08, h: 0.1 };
    if (e.shiftKey && tr.status !== "idle") applyCorrectionBox(box, "Shift+Click");
    else lockBox(box);
  });

  document.getElementById("btnStartOverlay").onclick = startShare;
  document.getElementById("btnPhotoOverlay").onclick = () => filePhotos.click();
  document.getElementById("btnUploadPhotos").onclick = () => filePhotos.click();
  filePhotos.onchange = async e => { await handlePhotoUpload(e.target.files); e.target.value = ""; };
  document.getElementById("btnSearchPhotos").onclick = () => {
    if (!stream || !tr.bank.length) return;
    tr = { ...makeIdleTracker(true), status: "lost", lost: 2, box: { x: 0.44, y: 0.42, w: tr.anchorSize.w || 0.12, h: tr.anchorSize.h || 0.16 } };
    resetController(); renderGallery(); syncButtons();
  };
  document.getElementById("btnShare").onclick = startShare;
  document.getElementById("btnStop").onclick = stopShare;
  document.getElementById("btnUnlock").onclick = () => { tr = makeIdleTracker(true); resetController(); renderGallery(); syncButtons(); };
  document.getElementById("btnMarkError").onclick = () => blacklistCurrentAndSearch("Manuale");
  document.getElementById("btnClearNeg").onclick = () => { tr.negBank = []; renderGallery(); syncButtons(); scheduleDiskSave(); showHudToast("Blacklist impostori azzerata"); };
  document.getElementById("btnSaveView").onclick = () => {
    if (tr.status !== "locked" || !stream) return;
    drawVideoToAnalysis();
    const img = aCtx.getImageData(0, 0, AW, AH).data;
    const sig = extractPatch(img, AW, AH, tr.box.x * AW, tr.box.y * AH, tr.box.w * AW, tr.box.h * AH, true);
    insertBankView({ id: "man-" + Date.now(), label: "Vista #" + (tr.bank.length + 1), isAnchor: false, isPhoto: false, isCorrection: false, sig, scale: tr.scaleRatio, heading: null, hits: 2, step: tr.step, thumb: makeBoxThumb(tr.box) });
    syncButtons(); scheduleDiskSave();
  };
  document.getElementById("btnResetMem").onclick = () => {
    tr.bank = tr.bank.filter(b => b.isAnchor || b.isPhoto || b.isCorrection);
    renderGallery(); syncButtons(); scheduleDiskSave();
  };

  // Profile & Separated Session Handlers
  function startNewSessionSameProfile() {
    snapshotActiveProfileToStore();
    archiveCurrentSessToStore();
    const act = getActiveProf();
    sess = makeFreshSession(act);
    viewSessId = "live";
    pushLogEvent("info", "idle", "Nuova Sessione Avviata (" + act.name + ")", "Sessione precedente archiviata · memoria mantenuta (" + tr.bank.length + "v)");
    persistStoreNow(true);
    renderProfileSelectors();
    renderLogPanel();
    showHudToast("Nuova sessione separata avviata");
  }
  document.getElementById("btnProfSave").onclick = () => {
    snapshotActiveProfileToStore();
    const act = getActiveProf();
    pushLogEvent("learning", "learning", "Profilo Salvato: " + act.name, tr.bank.length + " viste · " + tr.negBank.length + " impostori · " + tr.corrCount + " correzioni");
    renderProfileSelectors();
    persistStoreNow(false);
  };
  document.getElementById("profSelect").onchange = e => {
    const nextId = e.target.value;
    if (nextId === pStore.activeProfileId) return;
    const target = pStore.profiles.find(p => p.id === nextId);
    if (!target) return;
    snapshotActiveProfileToStore();
    archiveCurrentSessToStore();
    pStore.activeProfileId = target.id;
    applyProfileToTracker(target);
    sess = makeFreshSession(target);
    viewSessId = "live";
    pushLogEvent("info", "learning", "Profilo Caricato: " + target.name, target.views.length + " viste e " + target.negatives.length + " impostori ripristinati");
    persistStoreNow(true);
    renderProfileSelectors();
    renderLogPanel();
    showHudToast("Profilo caricato: " + target.name);
  };
  document.getElementById("btnProfNewToggle").onclick = () => {
    document.getElementById("profCreateForm").classList.toggle("hidden");
    document.getElementById("inpProfName").focus();
  };
  document.getElementById("btnProfCancel").onclick = () => {
    document.getElementById("profCreateForm").classList.add("hidden");
  };
  document.getElementById("profCreateForm").onsubmit = e => {
    e.preventDefault();
    const name = document.getElementById("inpProfName").value.trim();
    const appName = document.getElementById("inpProfApp").value.trim() || "Gioco / App";
    if (!name) return;
    snapshotActiveProfileToStore();
    archiveCurrentSessToStore();
    const np = {
      id: "prof-" + Date.now() + "-" + Math.floor(Math.random() * 10000),
      name, appName, createdAt: Date.now(), updatedAt: Date.now(),
      cfg: cloneCfgForProfile(),
      anchorSize: { w: 0.1, h: 0.1 }, views: [], negatives: [], corrCount: 0
    };
    pStore.profiles.unshift(np);
    pStore.activeProfileId = np.id;
    applyProfileToTracker(np);
    sess = makeFreshSession(np);
    viewSessId = "live";
    pushLogEvent("info", "idle", "Nuovo Profilo Creato: " + name, "Sessione separata su " + appName + " (memoria pulita)");
    document.getElementById("inpProfName").value = "";
    document.getElementById("inpProfApp").value = "";
    document.getElementById("profCreateForm").classList.add("hidden");
    renderProfileSelectors();
    renderLogPanel();
    persistStoreNow(true);
    showHudToast("Nuovo profilo creato: " + name);
  };
  document.getElementById("btnNewSessSame").onclick = startNewSessionSameProfile;
  document.getElementById("btnLogNewSess").onclick = startNewSessionSameProfile;
  document.getElementById("btnProfDel").onclick = () => {
    if (pStore.profiles.length <= 1) return;
    const rem = pStore.profiles.filter(p => p.id !== pStore.activeProfileId);
    pStore.profiles = rem;
    pStore.activeProfileId = rem[0].id;
    const act = getActiveProf();
    applyProfileToTracker(act);
    sess = makeFreshSession(act);
    viewSessId = "live";
    renderProfileSelectors();
    renderLogPanel();
    persistStoreNow(true);
    showHudToast("Profilo eliminato · Attivo: " + act.name);
  };
  document.getElementById("btnProfExp").onclick = () => {
    snapshotActiveProfileToStore();
    const act = getActiveProf();
    const slug = act.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32) || "profilo";
    dlFile(JSON.stringify({ format: "aerotrack-local-profile-v8", exportedAt: new Date().toISOString(), profile: act, sessions: pStore.sessions.filter(s => s.profileId === act.id) }, null, 2), "aerotrack-profilo-" + slug + ".json", "application/json;charset=utf-8");
  };
  document.getElementById("btnProfImp").onclick = () => document.getElementById("fileImportProf").click();
  document.getElementById("fileImportProf").onchange = e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const rd = new FileReader();
    rd.onload = () => {
      try {
        const d = JSON.parse(String(rd.result || ""));
        if (!d || !d.profile || !d.profile.name) return;
        snapshotActiveProfileToStore();
        archiveCurrentSessToStore();
        const imp = { ...d.profile, id: "prof-imp-" + Date.now() };
        pStore.profiles.unshift(imp);
        pStore.activeProfileId = imp.id;
        if (Array.isArray(d.sessions)) {
          const mapped = d.sessions.map(s => ({ ...s, profileId: imp.id, profileName: imp.name }));
          pStore.sessions = [...mapped, ...pStore.sessions].slice(0, 40);
        }
        applyProfileToTracker(imp);
        sess = makeFreshSession(imp);
        viewSessId = "live";
        renderProfileSelectors();
        renderLogPanel();
        persistStoreNow(true);
        showHudToast("Profilo importato: " + imp.name);
      } catch (err) {}
    };
    rd.readAsText(f);
    e.target.value = "";
  };
  document.getElementById("sessSelect").onchange = e => {
    viewSessId = e.target.value;
    document.getElementById("btnLogDelSess").style.display = viewSessId === "live" ? "none" : "inline-block";
    renderLogPanel();
  };
  document.getElementById("btnLogDelSess").onclick = () => {
    if (viewSessId === "live") return;
    pStore.sessions = pStore.sessions.filter(s => s.id !== viewSessId);
    viewSessId = "live";
    renderProfileSelectors();
    renderLogPanel();
    persistStoreNow(true);
  };

  function bindHkSelect(elId, field) {
    document.getElementById(elId).onchange = e => {
      cfg.hotkeys[field] = e.target.value;
      syncHotkeysUi();
      pushBridgeConfig();
      scheduleDiskSave();
    };
  }
  bindHkSelect("hkCorrectAuto", "correctAuto");
  bindHkSelect("hkBlacklist", "blacklist");
  bindHkSelect("hkPause", "pause");
  bindHkSelect("hkCorrectCursor", "correctCursor");
  bindHkSelect("hkCorrectCenter", "correctCenter");

  document.getElementById("chkArmed").onchange = e => { cfg.armed = e.target.checked; if (!cfg.armed) resetController(); };
  document.getElementById("chkMouse4").onchange = e => { cfg.useMouse4 = e.target.checked; pushBridgeConfig(); scheduleDiskSave(); };
  document.getElementById("chkBeep").onchange = e => { cfg.beep = e.target.checked; pushBridgeConfig(); scheduleDiskSave(); };
  document.getElementById("chkIgnoreHud").onchange = e => { cfg.ignoreHud = e.target.checked; scheduleDiskSave(); };
  document.getElementById("chkInvY").onchange = e => { cfg.invY = e.target.checked; scheduleDiskSave(); };
  document.getElementById("modeRel").onclick = () => {
    cfg.mode = "relative_fps"; resetController(); syncCfgSlidersFromState(); scheduleDiskSave();
  };
  document.getElementById("modeAbs").onclick = () => {
    cfg.mode = "absolute_cursor"; resetController(); syncCfgSlidersFromState(); scheduleDiskSave();
  };
  document.getElementById("rMinM").oninput = e => { cfg.minM = Number(e.target.value); document.getElementById("vMinM").textContent = cfg.minM + " px"; scheduleDiskSave(); };
  document.getElementById("rDead").oninput = e => { cfg.dead = Number(e.target.value); document.getElementById("vDead").textContent = cfg.dead + " px"; scheduleDiskSave(); };
  document.getElementById("rAntiW").oninput = e => { cfg.antiW = Number(e.target.value); document.getElementById("vAntiW").textContent = Math.round(cfg.antiW * 100) + "%"; scheduleDiskSave(); };
  document.getElementById("rSens").oninput = e => { cfg.sens = Number(e.target.value); document.getElementById("vSens").textContent = cfg.sens.toFixed(2) + "x"; scheduleDiskSave(); };
  document.getElementById("rSmooth").oninput = e => { cfg.smooth = Number(e.target.value); document.getElementById("vSmooth").textContent = Math.round(cfg.smooth * 100) + "%"; scheduleDiskSave(); };
  document.getElementById("rMaxS").oninput = e => { cfg.maxStep = Number(e.target.value); document.getElementById("vMaxS").textContent = cfg.maxStep + " px"; scheduleDiskSave(); };
  document.getElementById("tabCtrl").onclick = () => {
    document.getElementById("tabCtrl").className = "active"; document.getElementById("tabLog").className = "";
    document.getElementById("paneCtrl").style.display = "flex"; document.getElementById("paneCtrl").classList.remove("hidden");
    document.getElementById("paneLog").style.display = "none"; document.getElementById("paneLog").classList.add("hidden");
  };
  document.getElementById("tabLog").onclick = () => {
    document.getElementById("tabLog").className = "active"; document.getElementById("tabCtrl").className = "";
    document.getElementById("paneLog").style.display = "flex"; document.getElementById("paneLog").classList.remove("hidden");
    document.getElementById("paneCtrl").style.display = "none"; document.getElementById("paneCtrl").classList.add("hidden");
    renderProfileSelectors();
    renderLogPanel();
  };
  document.querySelectorAll(".win-btn").forEach(btn => {
    btn.onclick = () => {
      logWinMin = Number(btn.getAttribute("data-w"));
      document.querySelectorAll(".win-btn").forEach(b => b.classList.toggle("active", b === btn));
      renderLogPanel();
    };
  });
  document.querySelectorAll(".flt-btn").forEach(btn => {
    btn.onclick = () => {
      logFilter = btn.getAttribute("data-f");
      document.querySelectorAll(".flt-btn").forEach(b => b.classList.toggle("active", b === btn));
      renderLogPanel();
    };
  });
  document.getElementById("btnExpCsv").onclick = () => {
    const curS = getViewedSession();
    const s = getWinItems(curS.samples || []), e = getWinItems(curS.events || []);
    const pN = '"' + (curS.profileName || "").replace(/"/g, '""') + '"';
    const aN = '"' + (curS.appName || "").replace(/"/g, '""') + '"';
    const sN = '"' + (curS.name || "").replace(/"/g, '""') + '"';
    const rows = ["profile,app,session,type,timestamp,elapsed_sec,status,box_state,conf_pct,scale,mem,x,y,kind,title,detail"];
    s.forEach(x => rows.push([pN, aN, sN, "sample", new Date(x.ts).toISOString(), x.el, x.status, x.code, Math.round(x.conf * 100), x.scale.toFixed(2), x.mem, x.x.toFixed(3), x.y.toFixed(3), "", "", ""].join(",")));
    e.forEach(x => rows.push([pN, aN, sN, "event", new Date(x.ts).toISOString(), x.el, "", x.code, x.conf, x.scale.toFixed(2), x.mem, x.x, x.y, x.kind, '"' + x.title + '"', '"' + x.detail + '"'].join(",")));
    dlFile(rows.join("\\n"), "aerotrack-session-log.csv", "text/csv;charset=utf-8");
  };
  document.getElementById("btnExpJson").onclick = () => {
    const curS = getViewedSession();
    dlFile(JSON.stringify({ exportedAt: new Date().toISOString(), profileName: curS.profileName, appName: curS.appName, sessionName: curS.name, samples: getWinItems(curS.samples || []), events: getWinItems(curS.events || []) }, null, 2), "aerotrack-session-log.json", "application/json;charset=utf-8");
  };
  document.getElementById("btnClearLog").onclick = () => {
    if (viewSessId !== "live") {
      pStore.sessions = pStore.sessions.filter(s => s.id !== viewSessId);
      viewSessId = "live";
      renderProfileSelectors();
      persistStoreNow(true);
    } else {
      sess = makeFreshSession(getActiveProf());
    }
    renderLogPanel();
  };
  window.addEventListener("keydown", e => {
    const t = e.target && e.target.tagName;
    if (t === "INPUT" || t === "SELECT" || t === "TEXTAREA") return;
    if (e.key === "Escape") { tr = makeIdleTracker(true); resetController(); renderGallery(); syncButtons(); }
  });
  syncCfgSlidersFromState();
  renderGallery();
  syncButtons();
  loadProfilesFromDisk();
})();
</script>
</body>
</html>`;
}

/**
 * Generates `aerotrack_local.py` — ZERO-DEPENDENCY Python 3 server + native Windows
 * physical-mouse hand-override hook (WH_MOUSE_LL checking LLMHF_INJECTED == 0) +
 * customizable NumPad global hotkeys (Num 1 / Num 2 / Num 3 default, F-keys OFF).
 */
export function generateLocalBridgeScript(port = 8765): string {
  const htmlJson = JSON.stringify(buildStandaloneLocalHtml());

  return `#!/usr/bin/env python3
"""
AeroTrack Locale v8.1 — Anti-Autoavvelenamento, 48 Slot, NumPad & Profili PC (http://127.0.0.1:${port})
Nessuna libreria esterna richiesta su Windows! Usa solo Python 3 standard.
I profili (viste, foto, 48 impostori con miniature, tasti NumPad e log per sessione) vengono salvati
automaticamente nel file locale 'aerotrack_profiles.json' accanto a questo script.

Tasti rapidi globali predefiniti su tastierino numerico (personalizzabili nella console, F1-F12 disattivi):
    - Num 1 (o Mouse4) : Correggi Auto (3D = centro mirino, 2D = cursore) + blocca impostore precedente
    - Num 2            : Blocca subito l'impostore attuale (esclusione zona 2.8s) e cerca il vero soggetto
    - Num 3            : Pausa / Riprendi controllo mouse OS
    - Num 4 / Num 5    : Forza correzione su Cursore / Centro 3D

Avvio (Windows):
    python aerotrack_local.py
"""

import ctypes
import ctypes.wintypes
import json
import math
import os
import platform
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT = ${port}
IS_WINDOWS = platform.system() == "Windows"
LOCAL_HTML = ${htmlJson}.encode("utf-8")
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__)) if "__file__" in globals() else os.getcwd()
PROFILES_PATH = os.path.join(SCRIPT_DIR, "aerotrack_profiles.json")
MAX_PROFILES_BYTES = 20 * 1024 * 1024

paused_by_hotkey = False
beep_enabled = True
user_override_until = 0.0
USER_OVERRIDE_HOLD_SEC = 0.40

actions_lock = threading.Lock()
profiles_lock = threading.Lock()
config_lock = threading.Lock()
pending_actions = []

VK_MAP = {
    "NUMPAD0": 0x60,
    "NUMPAD1": 0x61,
    "NUMPAD2": 0x62,
    "NUMPAD3": 0x63,
    "NUMPAD4": 0x64,
    "NUMPAD5": 0x65,
    "NUMPAD6": 0x66,
    "NUMPAD7": 0x67,
    "NUMPAD8": 0x68,
    "NUMPAD9": 0x69,
    "NUMPAD_MUL": 0x6A,
    "NUMPAD_ADD": 0x6B,
    "NUMPAD_SUB": 0x6D,
    "NUMPAD_DEC": 0x6E,
    "NUMPAD_DIV": 0x6F,
    "MOUSE4": 0x05,
    "MOUSE5": 0x06,
    "F7": 0x76,
    "F8": 0x77,
    "F9": 0x78,
    "F10": 0x79,
}

hotkey_config = {
    "correctAuto": "NUMPAD1",
    "blacklist": "NUMPAD2",
    "pause": "NUMPAD3",
    "correctCursor": "NUMPAD4",
    "correctCenter": "NUMPAD5",
    "useMouse4": True,
}


def load_profiles_file() -> dict:
    with profiles_lock:
        if not os.path.exists(PROFILES_PATH):
            return {"version": 8, "activeProfileId": "profile-default", "profiles": [], "sessions": []}
        try:
            with open(PROFILES_PATH, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("profiles"), list):
                return data
        except Exception as exc:
            print("[AeroTrack v8.1] Avviso lettura profili:", exc)
        return {"version": 8, "activeProfileId": "profile-default", "profiles": [], "sessions": []}


def save_profiles_file(data: dict) -> bool:
    with profiles_lock:
        try:
            tmp_path = PROFILES_PATH + ".tmp"
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False)
            os.replace(tmp_path, PROFILES_PATH)
            return True
        except Exception as exc:
            print("[AeroTrack v8.1] Errore salvataggio profili:", exc)
            return False


def push_action(act: dict) -> None:
    with actions_lock:
        pending_actions.append(act)
        if len(pending_actions) > 16:
            del pending_actions[:-16]


def drain_actions() -> list:
    with actions_lock:
        if not pending_actions:
            return []
        out = list(pending_actions)
        pending_actions.clear()
        return out


def is_user_override_active() -> bool:
    return time.monotonic() < user_override_until


def play_beep(tones):
    if not IS_WINDOWS or not beep_enabled:
        return
    def _run():
        try:
            import winsound
            for freq, dur in tones:
                winsound.Beep(int(freq), int(dur))
        except Exception:
            pass
    threading.Thread(target=_run, daemon=True).start()


if IS_WINDOWS:
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

    MOUSEEVENTF_MOVE = 0x0001
    VK_NUMPAD1 = VK_MAP["NUMPAD1"]
    VK_NUMPAD2 = VK_MAP["NUMPAD2"]
    VK_NUMPAD3 = VK_MAP["NUMPAD3"]
    VK_XBUTTON1 = VK_MAP["MOUSE4"]
    WH_MOUSE_LL = 14
    WM_MOUSEMOVE = 0x0200
    LLMHF_INJECTED = 0x00000001

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [
            ("dx", ctypes.c_long),
            ("dy", ctypes.c_long),
            ("mouseData", ctypes.c_ulong),
            ("dwFlags", ctypes.c_ulong),
            ("time", ctypes.c_ulong),
            ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
        ]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", ctypes.c_ulong), ("mi", MOUSEINPUT)]

    class MSLLHOOKSTRUCT(ctypes.Structure):
        _fields_ = [
            ("pt", ctypes.wintypes.POINT),
            ("mouseData", ctypes.wintypes.DWORD),
            ("flags", ctypes.wintypes.DWORD),
            ("time", ctypes.wintypes.DWORD),
            ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
        ]

    HOOKPROC = ctypes.WINFUNCTYPE(
        ctypes.c_longlong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_long,
        ctypes.c_int,
        ctypes.wintypes.WPARAM,
        ctypes.wintypes.LPARAM,
    )
    user32.CallNextHookEx.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.wintypes.WPARAM, ctypes.wintypes.LPARAM]
    user32.CallNextHookEx.restype = ctypes.c_longlong if ctypes.sizeof(ctypes.c_void_p) == 8 else ctypes.c_long

    def get_cursor_norm():
        pt = ctypes.wintypes.POINT()
        user32.GetCursorPos(ctypes.byref(pt))
        sw = max(1, user32.GetSystemMetrics(0))
        sh = max(1, user32.GetSystemMetrics(1))
        return max(0.0, min(1.0, pt.x / sw)), max(0.0, min(1.0, pt.y / sh))

    def start_physical_mouse_monitor():
        """Detects real physical user mouse movement (LLMHF_INJECTED == 0) so AeroTrack yields immediately."""
        last_pt = [None, None]

        def _proc(nCode, wParam, lParam):
            global user_override_until
            if nCode >= 0 and wParam == WM_MOUSEMOVE:
                info = ctypes.cast(lParam, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                if (info.flags & LLMHF_INJECTED) == 0:
                    px, py = info.pt.x, info.pt.y
                    if last_pt[0] is not None:
                        if abs(px - last_pt[0]) + abs(py - last_pt[1]) >= 3:
                            user_override_until = time.monotonic() + USER_OVERRIDE_HOLD_SEC
                    last_pt[0], last_pt[1] = px, py
            return user32.CallNextHookEx(None, nCode, wParam, lParam)

        cb = HOOKPROC(_proc)
        hmod = kernel32.GetModuleHandleW(None)
        hook = user32.SetWindowsHookExW(WH_MOUSE_LL, cb, hmod, 0)
        if not hook:
            return
        msg = ctypes.wintypes.MSG()
        while user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user32.TranslateMessage(ctypes.byref(msg))
            user32.DispatchMessageW(ctypes.byref(msg))
        user32.UnhookWindowsHookEx(hook)

    def start_hotkey_monitor():
        """Background 40Hz Windows global hotkey listener with live-reconfigurable NumPad/Mouse bindings."""
        global paused_by_hotkey
        prev = {}
        last_fire = {}
        while True:
            now = time.monotonic()
            with config_lock:
                snap = dict(hotkey_config)

            active_binds = []
            for act_name in ("correctAuto", "blacklist", "pause", "correctCursor", "correctCenter"):
                kname = snap.get(act_name, "NONE")
                vk = VK_MAP.get(kname)
                if vk:
                    active_binds.append((act_name, kname, vk))
            if snap.get("useMouse4", True):
                if not any(vk == VK_XBUTTON1 for _, _, vk in active_binds):
                    active_binds.append(("mouse4", "MOUSE4", VK_XBUTTON1))

            seen_vks = set()
            for act_name, kname, vk in active_binds:
                if vk in seen_vks:
                    continue
                seen_vks.add(vk)
                down = bool(user32.GetAsyncKeyState(vk) & 0x8000)
                was_down = prev.get(vk, False)
                if down and not was_down and (now - last_fire.get(vk, 0.0)) >= 0.24:
                    last_fire[vk] = now
                    if act_name == "pause":
                        paused_by_hotkey = not paused_by_hotkey
                        print(f"[AeroTrack v8.1] Controllo mouse ({kname}):", "IN PAUSA" if paused_by_hotkey else "ATTIVO")
                        play_beep([(480, 60)] if paused_by_hotkey else [(760, 60)])
                    elif act_name == "correctAuto":
                        nx, ny = get_cursor_norm()
                        push_action({"type": "correct_auto", "key": kname, "nx": round(nx, 4), "ny": round(ny, 4)})
                        print(f"[AeroTrack v8.1] Correzione Auto ({kname}) ({nx:.2f}, {ny:.2f})")
                        play_beep([(920, 50), (1180, 65)])
                    elif act_name == "correctCursor":
                        nx, ny = get_cursor_norm()
                        push_action({"type": "correct_cursor", "key": kname, "nx": round(nx, 4), "ny": round(ny, 4)})
                        print(f"[AeroTrack v8.1] Correzione Cursore ({kname}) ({nx:.2f}, {ny:.2f})")
                        play_beep([(980, 65)])
                    elif act_name == "correctCenter":
                        push_action({"type": "correct_center", "key": kname, "nx": 0.5, "ny": 0.5})
                        print(f"[AeroTrack v8.1] Correzione Centro 3D ({kname})")
                        play_beep([(880, 50), (1180, 65)])
                    elif act_name == "mouse4":
                        nx, ny = get_cursor_norm()
                        push_action({"type": "correct_mouse4", "key": "MOUSE4", "nx": round(nx, 4), "ny": round(ny, 4)})
                        print(f"[AeroTrack v8.1] Correzione Mouse4 ({nx:.2f}, {ny:.2f})")
                        play_beep([(940, 55)])
                    elif act_name == "blacklist":
                        push_action({"type": "blacklist_current", "key": kname})
                        print(f"[AeroTrack v8.1] Azione Impostore ({kname}) — esclusione sicura & Re-ID")
                        play_beep([(420, 55), (320, 70)])
                prev[vk] = down
            time.sleep(0.025)

    def move_relative(dx: float, dy: float) -> None:
        ix = int(round(dx))
        iy = int(round(dy))
        if ix == 0 and iy == 0:
            return
        extra = ctypes.c_ulong(0)
        inp = INPUT(0, MOUSEINPUT(ix, iy, 0, MOUSEEVENTF_MOVE, 0, ctypes.pointer(extra)))
        user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(inp))

    def move_absolute(norm_x: float, norm_y: float) -> None:
        w = user32.GetSystemMetrics(0)
        h = user32.GetSystemMetrics(1)
        x = max(0, min(w - 1, int(round(norm_x * w))))
        y = max(0, min(h - 1, int(round(norm_y * h))))
        user32.SetCursorPos(x, y)
else:
    try:
        import pyautogui
        pyautogui.FAILSAFE = True
        pyautogui.PAUSE = 0
    except ImportError:
        pyautogui = None
        print("Nota: su macOS/Linux installa pyautogui -> pip3 install pyautogui")

    def start_physical_mouse_monitor():
        pass

    def start_hotkey_monitor():
        pass

    def move_relative(dx: float, dy: float) -> None:
        if pyautogui is None:
            return
        ix = int(round(dx))
        iy = int(round(dy))
        if ix != 0 or iy != 0:
            pyautogui.moveRel(ix, iy, _pause=False)

    def move_absolute(norm_x: float, norm_y: float) -> None:
        if pyautogui is None:
            return
        w, h = pyautogui.size()
        x = max(1, min(w - 2, int(round(norm_x * w))))
        y = max(1, min(h - 2, int(round(norm_y * h))))
        pyautogui.moveTo(x, y, _pause=False)


class BridgeHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send_cors_headers(self):
        origin = self.headers.get("Origin")
        self.send_header("Access-Control-Allow-Origin", origin if origin else "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "86400")
        self.send_header("Cache-Control", "no-store")

    def _send_json(self, code: int, payload: dict):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send_response(204)
        self._send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if self.path == "/" or self.path.startswith("/?"):
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(LOCAL_HTML)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(LOCAL_HTML)
            return

        if self.path.startswith("/ping"):
            self._send_json(200, {
                "ok": True,
                "os": platform.system(),
                "paused": paused_by_hotkey,
                "userOverride": is_user_override_active(),
                "actions": drain_actions(),
            })
            return

        if self.path.startswith("/profiles"):
            self._send_json(200, load_profiles_file())
            return

        self._send_json(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        global beep_enabled
        length = int(self.headers.get("Content-Length", "0"))
        max_len = MAX_PROFILES_BYTES if self.path.startswith("/profiles") else 4096
        if length <= 0 or length > max_len:
            self._send_json(400, {"ok": False, "error": "invalid_length"})
            return

        raw = self.rfile.read(length)
        try:
            msg = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "invalid_json"})
            return

        if self.path.startswith("/profiles"):
            if not isinstance(msg, dict) or not isinstance(msg.get("profiles"), list):
                self._send_json(400, {"ok": False, "error": "invalid_profiles_payload"})
                return
            ok = save_profiles_file(msg)
            self._send_json(200 if ok else 500, {"ok": ok, "path": PROFILES_PATH})
            return

        if self.path.startswith("/config"):
            if isinstance(msg, dict):
                if "beep" in msg:
                    beep_enabled = bool(msg["beep"])
                with config_lock:
                    if "useMouse4" in msg:
                        hotkey_config["useMouse4"] = bool(msg["useMouse4"])
                    hk = msg.get("hotkeys")
                    if isinstance(hk, dict):
                        for field in ("correctAuto", "blacklist", "pause", "correctCursor", "correctCenter"):
                            val = hk.get(field)
                            if isinstance(val, str) and (val == "NONE" or val in VK_MAP):
                                hotkey_config[field] = val
                    snap_hk = dict(hotkey_config)
            else:
                with config_lock:
                    snap_hk = dict(hotkey_config)
            self._send_json(200, {"ok": True, "beep": beep_enabled, "hotkeys": snap_hk})
            return

        if not self.path.startswith("/aim"):
            self._send_json(404, {"ok": False, "error": "not_found"})
            return

        hand_override = is_user_override_active()
        if isinstance(msg, dict) and not paused_by_hotkey and not hand_override and msg.get("active", False):
            mode = msg.get("mode", "relative_fps")
            if mode == "absolute_cursor":
                nx = float(msg.get("normX", 0.5))
                ny = float(msg.get("normY", 0.5))
                if math.isfinite(nx) and math.isfinite(ny) and 0.0 <= nx <= 1.0 and 0.0 <= ny <= 1.0:
                    move_absolute(nx, ny)
            else:
                dx = float(msg.get("deltaX", 0.0))
                dy = float(msg.get("deltaY", 0.0))
                if math.isfinite(dx) and math.isfinite(dy):
                    dx = max(-80.0, min(80.0, dx))
                    dy = max(-80.0, min(80.0, dy))
                    move_relative(dx, dy)

        self._send_json(200, {
            "ok": True,
            "paused": paused_by_hotkey,
            "userOverride": hand_override,
            "actions": drain_actions(),
        })


class ReusableHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


def main():
    if IS_WINDOWS:
        threading.Thread(target=start_physical_mouse_monitor, daemon=True).start()
        threading.Thread(target=start_hotkey_monitor, daemon=True).start()
    url = f"http://{HOST}:{PORT}"
    server = ReusableHTTPServer((HOST, PORT), BridgeHandler)
    print(f"AeroTrack Locale v8.1 (Anti-Autoavvelenamento + 48 Slot + NumPad) attivo su {url}")
    print(f"Archivio profili e log: {PROFILES_PATH}")
    print("Apertura automatica della console nel browser...")
    if IS_WINDOWS:
        print("Tasti globali NumPad (F1-F12 disattivi): Num 1 / Mouse4 = Correggi Auto · Num 2 = Blocca Impostore · Num 3 = Pausa\\n")
    try:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
        server.serve_forever()
    except KeyboardInterrupt:
        print("\\nAeroTrack Locale chiuso.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
`;
}
