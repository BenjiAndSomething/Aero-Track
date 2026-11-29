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
<title>AeroTrack Locale v4 — Scala Adattiva, Foto AI &amp; Mouse OS</title>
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
  .overlay p { font-size: 12px; color: #94A3B8; max-width: 460px; line-height: 1.5; }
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
  aside { width: 368px; flex-shrink: 0; background: #111620; border: 1px solid #1E2736; border-radius: 8px; padding: 14px; display: flex; flex-direction: column; gap: 11px; max-height: calc(100vh - 78px); overflow-y: auto; }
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
  .gallery { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; max-height: 126px; overflow-y: auto; padding-right: 2px; }
  .vcard { position: relative; background: #0B0F17; border: 1px solid #1E2736; border-radius: 5px; padding: 3px; display: flex; flex-direction: column; align-items: center; gap: 3px; }
  .vcard.photo { border-color: rgba(56,189,248,0.55); }
  .vcard.active { border-color: #10B981; }
  .vcard img { width: 100%; aspect-ratio: 1/1; object-fit: cover; border-radius: 3px; display: block; }
  .vcard span { font-size: 9.5px; color: #CBD5E1; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .vcard .del { position: absolute; top: -4px; right: -4px; width: 16px; height: 16px; padding: 0; border-radius: 99px; font-size: 10px; line-height: 14px; background: #0D1118; border: 1px solid #475569; color: #CBD5E1; }
  .vcard .del:hover { color: #FB7185; border-color: #FB7185; }
  @media (max-width: 960px) { main { flex-direction: column; } aside { width: 100%; max-height: none; } }
</style>
</head>
<body>
<header>
  <div class="brand">AeroTrack Locale · v4 Scala Adattiva &amp; Foto AI</div>
  <div id="bridgeStatus" class="badge">Bridge Attivo · Precedenza mano ON</div>
</header>
<main>
  <section class="stage">
    <div class="viewport">
      <canvas id="view" width="1280" height="720"></canvas>
      <div id="overlay" class="overlay">
        <h2>Seleziona la finestra del gioco o lo schermo</h2>
        <p>Motore v4 con scala adattiva (avvicinamento/allontanamento), memoria intelligente 16 viste senza doppioni, foto riferimento personalizzate e controllo Anti-Wobble.</p>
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
        <button id="btnResetMem" disabled>Azzera Auto</button>
        <button id="btnUnlock" class="danger" disabled>Sblocca (Esc)</button>
      </div>
    </div>
  </section>

  <aside>
    <div class="sec">
      <div class="sec-head">
        <span>Telemetria v4</span>
        <span id="statusText" class="mono" style="color:#94A3B8">Pronto</span>
      </div>
      <div class="grid2">
        <div class="metric"><span>Confidenza</span><span id="mConf" class="mono">--%</span></div>
        <div class="metric"><span>Memoria Aspetti</span><span id="mMem" class="mono">0/16</span></div>
        <div class="metric"><span>Scala / Distanza</span><span id="mScale" class="mono" style="color:#E2E8F0">1.00x · Stabile</span></div>
        <div class="metric"><span>Stato Motore</span><span id="mEngage" class="mono" style="color:#94A3B8">FERMO</span></div>
      </div>
    </div>

    <div class="sec">
      <div class="sec-head">
        <span>Memoria Multi-Vista &amp; Foto AI</span>
        <span id="mDelta" class="mono" style="color:#F59E0B">0.0 / 0.0 px</span>
      </div>
      <div id="galleryWrap" class="gallery"></div>
      <p id="galleryEmpty" class="hint">Salva solo su cambi reali di posa, direzione o distanza (0 doppioni). Carica foto del soggetto (fronte, retro, lato) per aiutare l'AI!</p>
      <input id="filePhotos" type="file" accept="image/*" multiple style="display:none" />
    </div>

    <div class="sec">
      <div class="switch-row">
        <div>
          <strong style="color:#F8FAFC">Abilita Input Mouse OS Reale</strong>
          <small>Cede automaticamente quando muovi tu il mouse · F8 = pausa</small>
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
  </aside>
</main>
<video id="vid" playsinline muted style="display:none"></video>
<script>
(() => {
  const SW = 1280, SH = 720, AW = 300, AH = 168, P = 10, PLEN = P * P, BINS = 24, CTX_N = 8, CTX_LEN = 64, MAX_BANK = 16;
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

  const cfg = { armed: false, mode: "relative_fps", sens: 0.65, smooth: 0.45, dead: 16, minM: 5, antiW: 0.65, maxStep: 22, minC: 0.58, invY: false };
  let stream = null, contentRect = { x: 0, y: 0, w: 1, h: 1 };
  let drag = { active: false, x0: 0, y0: 0, x1: 0, y1: 0 };
  let userPhotos = []; // Persisted user-uploaded reference photos across locks/unlocks
  let tr = makeIdleTracker();
  let ctl = { init: false, fx: 0.5, fy: 0.5, fvx: 0, fvy: 0, engaged: false, ax: 0.5, ay: 0.5, pendX: 0, pendY: 0, prevEX: 0, prevEY: 0, prevDx: 0, prevDy: 0 };
  let lastCmd = { active: false, engaged: false, nx: 0.5, ny: 0.5, dx: 0, dy: 0 };
  let inFlight = false, pausedF8 = false, userHandOverride = false;
  let photoSeq = 0;

  function makeIdleTracker() {
    return {
      status: "idle",
      box: { x: 0.45, y: 0.45, w: 0.1, h: 0.1 },
      anchorSize: { w: 0.1, h: 0.1 },
      vx: 0, vy: 0, cx: 0.5, cy: 0.5,
      conf: 0, scaleRatio: 1, depthTrend: "steady",
      lost: 0, step: 0, lastLearnStep: 0, lastLearnPos: null,
      baseHeading: null, activeIdx: 0,
      streak: 0, pending: null,
      bank: userPhotos.slice(0, MAX_BANK),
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

  function scoreGallery(cand, bank) {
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
      if (v === 0 || bank[v].isAnchor || bank[v].isPhoto) idH = Math.max(idH, vHist);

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
    return { comb: best, vis: bestVis, bestH, idH, bestIdx };
  }

  function makeBoxThumb(box) {
    tCtx.fillStyle = "#090C11"; tCtx.fillRect(0, 0, 48, 48);
    tCtx.drawImage(aCan, box.x * AW, box.y * AH, Math.max(4, box.w * AW), Math.max(4, box.h * AH), 0, 0, 48, 48);
    return tCan.toDataURL("image/jpeg", 0.72);
  }

  function insertBankView(viewObj) {
    if (tr.bank.length < MAX_BANK) { tr.bank.push(viewObj); renderGallery(); return; }
    // Smart LRU eviction: never evict Anchor or User Reference Photos if auto views exist
    let evict = -1, minScore = Infinity;
    for (let i = 0; i < tr.bank.length; i++) {
      const b = tr.bank[i];
      if (b.isAnchor || b.isPhoto) continue;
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

  function renderGallery() {
    const wrap = document.getElementById("galleryWrap");
    const empty = document.getElementById("galleryEmpty");
    const list = tr.bank;
    wrap.innerHTML = "";
    empty.style.display = list.length ? "none" : "block";
    list.forEach((v, idx) => {
      const card = document.createElement("div");
      card.className = "vcard" + (v.isPhoto ? " photo" : "") + (tr.status === "locked" && tr.activeIdx === idx ? " active" : "");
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
    document.getElementById("mMem").textContent = tr.bank.length + "/" + MAX_BANK;
  }

  function resetController() {
    ctl = { init: false, fx: 0.5, fy: 0.5, fvx: 0, fvy: 0, engaged: false, ax: 0.5, ay: 0.5, pendX: 0, pendY: 0, prevEX: 0, prevEY: 0, prevDx: 0, prevDy: 0 };
  }

  function lockBox(box) {
    if (!stream || vid.readyState < 2) return;
    drawVideoToAnalysis();
    const img = aCtx.getImageData(0, 0, AW, AH).data;
    const w = clamp(box.w, 0.03, 0.65), h = clamp(box.h, 0.03, 0.65);
    const x = clamp(box.x, 0, 1 - w), y = clamp(box.y, 0, 1 - h);
    const sig = extractPatch(img, AW, AH, x * AW, y * AH, w * AW, h * AH, true);
    const anchor = { id: "anchor-" + Date.now(), label: "Iniziale", isAnchor: true, isPhoto: false, sig, scale: 1, heading: null, hits: 1, step: 0, thumb: makeBoxThumb({ x, y, w, h }) };
    tr = {
      status: "locked",
      box: { x, y, w, h },
      anchorSize: { w, h },
      vx: 0, vy: 0, cx: x + w / 2, cy: y + h / 2,
      conf: 0.99, scaleRatio: 1, depthTrend: "steady",
      lost: 0, step: 0, lastLearnStep: 0, lastLearnPos: { x: x + w / 2, y: y + h / 2 },
      baseHeading: null, activeIdx: 0,
      streak: 0, pending: null,
      bank: [anchor, ...userPhotos.slice(0, MAX_BANK - 1)],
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

  function stepCV(dt) {
    if (tr.status === "idle" || tr.bank.length === 0) return;
    tr.step++;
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
      const boost = Math.hypot(lastCmd.dx, lastCmd.dy) * 0.75 + (userHandOverride ? 26 : 0);
      const rx = rec ? AW * 0.36 : Math.max(28, bw * 1.05 + boost);
      const ry = rec ? AH * 0.36 : Math.max(24, bh * 1.05 + boost);
      minX = Math.max(0, Math.floor(px - rx)); maxX = Math.min(Math.floor(AW - bw), Math.ceil(px + rx));
      minY = Math.max(0, Math.floor(py - ry)); maxY = Math.min(Math.floor(AH - bh), Math.ceil(py + ry));
      step = rec ? 5 : 3;
    }

    let bestObj = -1, bestM = { comb: 0, vis: 0, bestH: 0, idH: 0, bestIdx: 0 }, bx = clamp(px, 0, AW - bw), by = clamp(py, 0, AH - bh);
    const diag = Math.max(1, Math.hypot(maxX - minX, maxY - minY));
    for (let sy = minY; sy <= maxY; sy += step) {
      for (let sx = minX; sx <= maxX; sx += step) {
        const m = scoreGallery(extractPatch(img, AW, AH, sx, sy, bw, bh, false), tr.bank);
        if (m.idH < 0.35 && m.bestH < 0.45) continue;
        const obj = m.comb - (globalScan ? 0 : (Math.hypot(sx - px, sy - py) / diag) * 0.045);
        if (obj > bestObj) { bestObj = obj; bestM = m; bx = sx; by = sy; }
      }
    }
    if (bestObj > 0) {
      const fMinX = Math.max(0, Math.floor(bx - step)), fMaxX = Math.min(Math.floor(AW - bw), Math.ceil(bx + step));
      const fMinY = Math.max(0, Math.floor(by - step)), fMaxY = Math.min(Math.floor(AH - bh), Math.ceil(by + step));
      for (let sy = fMinY; sy <= fMaxY; sy++) {
        for (let sx = fMinX; sx <= fMaxX; sx++) {
          const m = scoreGallery(extractPatch(img, AW, AH, sx, sy, bw, bh, false), tr.bank);
          if (m.idH < 0.35 && m.bestH < 0.45) continue;
          const obj = m.comb - (globalScan ? 0 : (Math.hypot(sx - px, sy - py) / diag) * 0.025);
          if (obj > bestObj) { bestObj = obj; bestM = m; bx = sx; by = sy; }
        }
      }
    }
    tr.conf = clamp(bestM.comb, 0, 1);

    // Re-acquisition (2-frame confirmation against anchor OR uploaded reference photos)
    if (rec && tr.conf >= 0.65 && bestM.idH >= 0.52) {
      const cBox = { x: clamp(bx / AW, 0, 1 - tr.box.w), y: clamp(by / AH, 0, 1 - tr.box.h), w: tr.box.w, h: tr.box.h };
      const ok = tr.pending && Math.hypot(cBox.x - tr.pending.x, cBox.y - tr.pending.y) < 0.14;
      tr.streak = ok ? tr.streak + 1 : 1;
      tr.pending = cBox;
      if (tr.streak >= 2) {
        tr.status = "locked"; tr.box = cBox; tr.cx = cBox.x + cBox.w / 2; tr.cy = cBox.y + cBox.h / 2;
        tr.vx = 0; tr.vy = 0; tr.lost = 0; tr.streak = 0; tr.pending = null; tr.trail = [{ x: tr.cx, y: tr.cy }];
        tr.activeIdx = bestM.bestIdx;
        if (tr.bank[bestM.bestIdx]) tr.bank[bestM.bestIdx].hits++;
        resetController(); renderGallery(); syncButtons();
      }
      return;
    }

    if (!rec && tr.conf >= 0.53 && bestM.idH >= 0.40) {
      // Adaptive Multi-Scale & Aspect-Ratio Tracking (0.40x..2.40x) with Boundary Context + Ring Contrast
      let nextW = tr.box.w, nextH = tr.box.h;
      if (tr.conf >= 0.58) {
        const cpx = bx + bw / 2, cpy = by + bh / 2;
        const refSig = (tr.bank[bestM.bestIdx] || tr.bank[0]).sig;
        const baseScore = 0.30 * bestM.comb + 0.48 * scoreScaleContext(img, bx, by, bw, bh, refSig) + 0.22 * scoreRingContrast(img, bx, by, bw, bh, refSig);
        let bestSc = baseScore, bfw = 1, bfh = 1;
        const cands = (tr.step % 3 === 0) ? [[0.92, 0.92], [1.08, 1.08], [0.94, 1.0], [1.06, 1.0]] : [[0.92, 0.92], [1.08, 1.08]];
        for (const [fw, fh] of cands) {
          const cw = tr.box.w * fw, ch = tr.box.h * fh;
          const rw = cw / Math.max(0.02, tr.anchorSize.w), rh = ch / Math.max(0.02, tr.anchorSize.h);
          const asp = rw / Math.max(0.05, rh);
          if (rw < 0.40 || rw > 2.40 || rh < 0.40 || rh > 2.40 || asp < 0.65 || asp > 1.55) continue;
          const cbw = cw * AW, cbh = ch * AH, cx0 = cpx - cbw / 2, cy0 = cpy - cbh / 2;
          if (cbw < 6 || cbh < 6 || cx0 < 0 || cy0 < 0 || cx0 + cbw > AW || cy0 + cbh > AH) continue;
          const sm = scoreGallery(extractPatch(img, AW, AH, cx0, cy0, cbw, cbh, false), tr.bank);
          const sc = 0.30 * sm.comb + 0.48 * scoreScaleContext(img, cx0, cy0, cbw, cbh, refSig) + 0.22 * scoreRingContrast(img, cx0, cy0, cbw, cbh, refSig);
          if (sc > bestSc + 0.005) { bestSc = sc; bfw = fw; bfh = fh; }
        }
        if (bfw !== 1 || bfh !== 1) {
          const tw = clamp(tr.box.w * bfw, Math.max(0.024, tr.anchorSize.w * 0.40), Math.min(0.68, tr.anchorSize.w * 2.40));
          const th = clamp(tr.box.h * bfh, Math.max(0.028, tr.anchorSize.h * 0.40), Math.min(0.68, tr.anchorSize.h * 2.40));
          nextW = tr.box.w + (tw - tr.box.w) * 0.36;
          nextH = tr.box.h + (th - tr.box.h) * 0.36;
        }
        const aDelta = (nextW * nextH - tr.box.w * tr.box.h) / Math.max(1e-5, tr.box.w * tr.box.h);
        if (aDelta > 0.012) tr.depthTrend = "approaching";
        else if (aDelta < -0.012) tr.depthTrend = "receding";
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

      tr.trail.push({ x: ncx, y: ncy });
      if (tr.trail.length > 36) tr.trail.shift();

      // Event-Driven Zero-Duplicate 16-View Learning (NO timer spam when stationary!)
      const spd = Math.hypot(tr.vx, tr.vy);
      const currH = spd > 0.045 ? Math.atan2(tr.vy, tr.vx) : null;
      if (tr.baseHeading === null && currH !== null) tr.baseHeading = currH;
      const movedDist = tr.lastLearnPos ? Math.hypot(ncx - tr.lastLearnPos.x, ncy - tr.lastLearnPos.y) : 1;

      if (tr.conf >= 0.62 && bestM.idH >= 0.58 && tr.step - tr.lastLearnStep >= 16) {
        const headingNovel = currH !== null && movedDist >= 0.022 && tr.bank.every(b => b.heading === null || angDist(b.heading, currH) >= (35 * Math.PI) / 180);
        const scaleNovel = tr.bank.every(b => Math.abs(tr.scaleRatio - (b.scale || 1)) / Math.max(0.35, b.scale || 1) >= 0.20);
        const poseNovel = bestM.vis < 0.83 && (spd > 0.025 || movedDist >= 0.015 || bestM.vis < 0.75);
        const notDuplicate = bestM.vis < 0.88 || scaleNovel;

        if (notDuplicate && (headingNovel || scaleNovel || poseNovel)) {
          const fresh = extractPatch(img, AW, AH, tr.box.x * AW, tr.box.y * AH, tr.box.w * AW, tr.box.h * AH, true);
          const tag = inferPoseTag(tr.baseHeading, currH, tr.scaleRatio, scaleNovel && !headingNovel);
          insertBankView({
            id: "auto-" + tr.step,
            label: tag,
            isAnchor: false, isPhoto: false,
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

    tr.lost += dt; tr.streak = 0; tr.pending = null; tr.depthTrend = "steady";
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
        pausedF8 = Boolean(d.paused);
        userHandOverride = Boolean(d.userOverride);
        if (userHandOverride) { ctl.pendX = 0; ctl.pendY = 0; ctl.prevDx = 0; ctl.prevDy = 0; ctl.engaged = false; }
        updateBridgeBadge();
      }).catch(() => {}).finally(() => { inFlight = false; });
    }
  }

  function updateBridgeBadge() {
    const el = document.getElementById("bridgeStatus");
    if (pausedF8) { el.textContent = "In pausa (premi F8 per riprendere)"; el.className = "badge paused"; }
    else if (userHandOverride) { el.textContent = "Mano utente rilevata (pausa 0.4s)"; el.className = "badge hand"; }
    else { el.textContent = "Bridge Attivo · Precedenza mano ON"; el.className = "badge"; }
  }

  setInterval(() => {
    if (!cfg.armed || inFlight) return;
    fetch("/ping").then(r => r.json()).then(d => {
      pausedF8 = Boolean(d.paused);
      userHandOverride = Boolean(d.userOverride);
      updateBridgeBadge();
    }).catch(() => {});
  }, 350);

  function drawVideoToAnalysis() {
    aCtx.fillStyle = "#090C11"; aCtx.fillRect(0, 0, AW, AH);
    const vw = vid.videoWidth || SW, vh = vid.videoHeight || SH;
    const sc = Math.min(AW / vw, AH / vh);
    const dw = vw * sc, dh = vh * sc, dx = (AW - dw) / 2, dy = (AH - dh) / 2;
    contentRect = { x: dx / AW, y: dy / AH, w: dw / AW, h: dh / AH };
    aCtx.drawImage(vid, dx, dy, dw, dh);
  }

  let lastT = performance.now(), lastUi = 0;
  function loop(now) {
    requestAnimationFrame(loop);
    const dt = clamp((now - lastT) / 1000, 0.01, 0.05);
    lastT = now;
    ctx.fillStyle = "#090C11"; ctx.fillRect(0, 0, SW, SH);
    if (stream && vid.readyState >= 2 && vid.videoWidth > 0) {
      drawVideoToAnalysis();
      stepCV(dt);
      sendMouse(dt);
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

      if (tr.trail.length > 1) {
        ctx.strokeStyle = "rgba(56,189,248,0.65)"; ctx.lineWidth = 2;
        ctx.beginPath();
        for (let i = 0; i < tr.trail.length; i++) {
          const tx = tr.trail[i].x * SW, ty = tr.trail[i].y * SH;
          if (i === 0) ctx.moveTo(tx, ty); else ctx.lineTo(tx, ty);
        }
        ctx.stroke();
      }

      if (tr.status !== "idle") {
        const x = tr.box.x * SW, y = tr.box.y * SH, w = tr.box.w * SW, h = tr.box.h * SH;
        ctx.strokeStyle = tr.status === "locked" ? "#10B981" : "#F59E0B";
        ctx.lineWidth = 2.5; ctx.strokeRect(x, y, w, h);
        ctx.fillStyle = "rgba(9,12,17,0.88)"; ctx.fillRect(x, Math.max(0, y - 22), 210, 20);
        ctx.fillStyle = "#F8FAFC"; ctx.font = "12px monospace";
        const tag = tr.status === "locked" ? (lastCmd.engaged ? "INSEGUIMENTO " : "ZONA CALMA ") : "CERCA ";
        ctx.fillText(tag + Math.round(tr.conf * 100) + "% · " + tr.scaleRatio.toFixed(2) + "x", x + 6, Math.max(14, y - 8));
      }
      if (drag.active) {
        const x = Math.min(drag.x0, drag.x1) * SW, y = Math.min(drag.y0, drag.y1) * SH;
        const w = Math.abs(drag.x1 - drag.x0) * SW, h = Math.abs(drag.y1 - drag.y0) * SH;
        ctx.strokeStyle = "#F59E0B"; ctx.lineWidth = 2; ctx.strokeRect(x, y, w, h);
      }
    }
    if (now - lastUi > 110) {
      lastUi = now;
      document.getElementById("statusText").textContent = tr.status === "locked" ? "Agganciato" : tr.status === "searching" ? "Ricerca..." : tr.status === "lost" ? "In attesa rientro" : "Pronto";
      document.getElementById("mConf").textContent = tr.status === "idle" ? "--%" : Math.round(tr.conf * 100) + "%";
      document.getElementById("mMem").textContent = tr.bank.length + "/" + MAX_BANK;
      document.getElementById("mDelta").textContent = lastCmd.dx.toFixed(1) + " / " + lastCmd.dy.toFixed(1) + " px";

      const scEl = document.getElementById("mScale");
      const dTxt = tr.depthTrend === "approaching" ? "Avvicinamento" : tr.depthTrend === "receding" ? "Allontanamento" : "Stabile";
      scEl.textContent = tr.scaleRatio.toFixed(2) + "x · " + dTxt;
      scEl.style.color = tr.depthTrend === "approaching" ? "#10B981" : tr.depthTrend === "receding" ? "#38BDF8" : "#E2E8F0";

      const engEl = document.getElementById("mEngage");
      if (userHandOverride) { engEl.textContent = "MANO UTENTE"; engEl.style.color = "#38BDF8"; }
      else if (lastCmd.engaged) { engEl.textContent = "INSEGUIMENTO"; engEl.style.color = "#10B981"; }
      else if (tr.status === "locked") { engEl.textContent = "ZONA CALMA"; engEl.style.color = "#94A3B8"; }
      else { engEl.textContent = "FERMO"; engEl.style.color = "#64748B"; }
    }
  }
  requestAnimationFrame(loop);

  function syncButtons() {
    const hasAuto = tr.bank.some(b => !b.isAnchor && !b.isPhoto);
    document.getElementById("btnStop").disabled = !stream;
    document.getElementById("btnUnlock").disabled = tr.status === "idle";
    document.getElementById("btnSaveView").disabled = tr.status !== "locked";
    document.getElementById("btnResetMem").disabled = !hasAuto;
    document.getElementById("btnSearchPhotos").disabled = !(stream && userPhotos.length > 0 && tr.status === "idle");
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
    vid.srcObject = null; tr = makeIdleTracker();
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
  view.addEventListener("pointerup", () => {
    if (!drag.active) return; drag.active = false;
    const w = Math.abs(drag.x1 - drag.x0), h = Math.abs(drag.y1 - drag.y0);
    if (w > 0.025 && h > 0.025) lockBox({ x: Math.min(drag.x0, drag.x1), y: Math.min(drag.y0, drag.y1), w, h });
    else lockBox({ x: drag.x0 - 0.04, y: drag.y0 - 0.05, w: 0.08, h: 0.1 });
  });

  document.getElementById("btnStartOverlay").onclick = startShare;
  document.getElementById("btnPhotoOverlay").onclick = () => filePhotos.click();
  document.getElementById("btnUploadPhotos").onclick = () => filePhotos.click();
  filePhotos.onchange = async e => { await handlePhotoUpload(e.target.files); e.target.value = ""; };
  document.getElementById("btnSearchPhotos").onclick = () => {
    if (!stream || !userPhotos.length) return;
    tr = { ...makeIdleTracker(), status: "lost", lost: 2, box: { x: 0.44, y: 0.42, w: 0.12, h: 0.16 }, anchorSize: { w: 0.12, h: 0.16 }, bank: userPhotos.slice(0, MAX_BANK) };
    resetController(); renderGallery(); syncButtons();
  };
  document.getElementById("btnShare").onclick = startShare;
  document.getElementById("btnStop").onclick = stopShare;
  document.getElementById("btnUnlock").onclick = () => { tr = makeIdleTracker(); resetController(); renderGallery(); syncButtons(); };
  document.getElementById("btnSaveView").onclick = () => {
    if (tr.status !== "locked" || !stream) return;
    drawVideoToAnalysis();
    const img = aCtx.getImageData(0, 0, AW, AH).data;
    const sig = extractPatch(img, AW, AH, tr.box.x * AW, tr.box.y * AH, tr.box.w * AW, tr.box.h * AH, true);
    insertBankView({ id: "man-" + Date.now(), label: "Vista #" + (tr.bank.length + 1), isAnchor: false, isPhoto: false, sig, scale: tr.scaleRatio, heading: null, hits: 2, step: tr.step, thumb: makeBoxThumb(tr.box) });
    syncButtons();
  };
  document.getElementById("btnResetMem").onclick = () => {
    tr.bank = tr.bank.filter(b => b.isAnchor || b.isPhoto);
    renderGallery(); syncButtons();
  };
  document.getElementById("chkArmed").onchange = e => { cfg.armed = e.target.checked; if (!cfg.armed) resetController(); };
  document.getElementById("chkInvY").onchange = e => { cfg.invY = e.target.checked; };
  document.getElementById("modeRel").onclick = () => {
    cfg.mode = "relative_fps"; resetController();
    document.getElementById("modeRel").className = "active"; document.getElementById("modeAbs").className = "";
    document.getElementById("modeDesc").textContent = "Inseguimento morbido con freno predittivo PD (SendInput) e compensazione ritardo.";
  };
  document.getElementById("modeAbs").onclick = () => {
    cfg.mode = "absolute_cursor"; resetController();
    document.getElementById("modeAbs").className = "active"; document.getElementById("modeRel").className = "";
    document.getElementById("modeDesc").textContent = "Sposta il cursore solo oltre la Soglia Movimento (giochi 2D, MOBA, app).";
  };
  document.getElementById("rMinM").oninput = e => { cfg.minM = Number(e.target.value); document.getElementById("vMinM").textContent = cfg.minM + " px"; };
  document.getElementById("rDead").oninput = e => { cfg.dead = Number(e.target.value); document.getElementById("vDead").textContent = cfg.dead + " px"; };
  document.getElementById("rAntiW").oninput = e => { cfg.antiW = Number(e.target.value); document.getElementById("vAntiW").textContent = Math.round(cfg.antiW * 100) + "%"; };
  document.getElementById("rSens").oninput = e => { cfg.sens = Number(e.target.value); document.getElementById("vSens").textContent = cfg.sens.toFixed(2) + "x"; };
  document.getElementById("rSmooth").oninput = e => { cfg.smooth = Number(e.target.value); document.getElementById("vSmooth").textContent = Math.round(cfg.smooth * 100) + "%"; };
  document.getElementById("rMaxS").oninput = e => { cfg.maxStep = Number(e.target.value); document.getElementById("vMaxS").textContent = cfg.maxStep + " px"; };
  window.addEventListener("keydown", e => { if (e.key === "Escape") { tr = makeIdleTracker(); resetController(); renderGallery(); syncButtons(); } });
  renderGallery();
  syncButtons();
})();
</script>
</body>
</html>`;
}

/**
 * Generates `aerotrack_local.py` — ZERO-DEPENDENCY Python 3 server + native Windows
 * physical-mouse hand-override hook (WH_MOUSE_LL checking LLMHF_INJECTED == 0).
 */
export function generateLocalBridgeScript(port = 8765): string {
  const htmlJson = JSON.stringify(buildStandaloneLocalHtml());

  return `#!/usr/bin/env python3
"""
AeroTrack Locale v4 — Scala Adattiva, Foto AI & Gimbal Anti-Wobble (http://127.0.0.1:${port})
Nessuna libreria esterna richiesta su Windows! Usa solo Python 3 standard.

Novità v4:
    - Scala adattiva continua (0.40x..2.40x) per riconoscere avvicinamento e allontanamento
    - Memoria 16 viste guidata da eventi reali (zero doppioni a soggetto fermo)
    - Caricamento foto/immagini del soggetto per aiutare l'AI e cercare direttamente da foto
    - Anti-Wobble v3 (One-Euro + Soglia Movimento + Freno PD + Precedenza mano WH_MOUSE_LL)

Avvio (Windows):
    python aerotrack_local.py
"""

import ctypes
import ctypes.wintypes
import json
import math
import platform
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = "127.0.0.1"
PORT = ${port}
IS_WINDOWS = platform.system() == "Windows"
LOCAL_HTML = ${htmlJson}.encode("utf-8")

paused_by_hotkey = False
user_override_until = 0.0
USER_OVERRIDE_HOLD_SEC = 0.40


def is_user_override_active() -> bool:
    return time.monotonic() < user_override_until


if IS_WINDOWS:
    user32 = ctypes.windll.user32
    kernel32 = ctypes.windll.kernel32
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

    MOUSEEVENTF_MOVE = 0x0001
    VK_F8 = 0x77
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

    def start_physical_mouse_monitor():
        """Detects real physical user mouse movement (LLMHF_INJECTED == 0) so AeroTrack yields immediately."""
        last_pt = [None, None]

        def _proc(nCode, wParam, lParam):
            global user_override_until
            if nCode >= 0 and wParam == WM_MOUSEMOVE:
                info = ctypes.cast(lParam, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                # Only trigger override for REAL physical mouse hardware (never our own SendInput!)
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

    def poll_f8_pressed() -> bool:
        return bool(user32.GetAsyncKeyState(VK_F8) & 0x0001)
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

    def poll_f8_pressed() -> bool:
        return False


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
        global paused_by_hotkey
        if poll_f8_pressed():
            paused_by_hotkey = not paused_by_hotkey
            print("[AeroTrack Locale] Controllo mouse:", "IN PAUSA (F8)" if paused_by_hotkey else "ATTIVO (F8)")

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
            })
            return

        self._send_json(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        global paused_by_hotkey
        if poll_f8_pressed():
            paused_by_hotkey = not paused_by_hotkey
            print("[AeroTrack Locale] Controllo mouse:", "IN PAUSA (F8)" if paused_by_hotkey else "ATTIVO (F8)")

        if not self.path.startswith("/aim"):
            self._send_json(404, {"ok": False, "error": "not_found"})
            return

        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 4096:
            self._send_json(400, {"ok": False, "error": "invalid_length"})
            return

        raw = self.rfile.read(length)
        try:
            msg = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json(400, {"ok": False, "error": "invalid_json"})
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
        })


class ReusableHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


def main():
    if IS_WINDOWS:
        t = threading.Thread(target=start_physical_mouse_monitor, daemon=True)
        t.start()
    url = f"http://{HOST}:{PORT}"
    server = ReusableHTTPServer((HOST, PORT), BridgeHandler)
    print(f"AeroTrack Locale v4 (Scala Adattiva + Foto AI + Anti-Wobble) attivo su {url}")
    print("Apertura automatica della console nel browser...")
    if IS_WINDOWS:
        print("Precedenza mano utente attiva (0.40s). Premi F8 per pausa rapida, Ctrl+C per chiudere.\\n")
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
