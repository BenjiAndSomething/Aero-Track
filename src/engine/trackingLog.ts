import type { DepthTrend, TrackerStatus } from "./trackerCore";
import type { TelemetrySnapshot } from "../types/tracking";

export type TrackingBoxStateCode =
  | "idle"
  | "optimal"
  | "warning"
  | "learning"
  | "searching"
  | "error"
  | "override";

export interface TrackingBoxVisualState {
  code: TrackingBoxStateCode;
  label: string;
  shortLabel: string;
  strokeHex: string;
  fillRgba: string;
  trailRgba: string;
  dashed: boolean;
  severity: "neutral" | "ok" | "info" | "warning" | "error";
}

export interface TrackingBoxStateInput {
  status: TrackerStatus;
  confidence: number;
  peakMargin: number;
  recentlyLearned?: boolean;
  bridgeError?: boolean;
  userOverride?: boolean;
  pausedByHotkey?: boolean;
}

export const TRACKING_BOX_LEGEND: Array<{
  code: TrackingBoxStateCode;
  label: string;
  strokeHex: string;
}> = [
  { code: "optimal", label: "Ottimale", strokeHex: "#10B981" },
  { code: "warning", label: "Bassa conf.", strokeHex: "#F59E0B" },
  { code: "learning", label: "Nuova vista", strokeHex: "#38BDF8" },
  { code: "searching", label: "Ricerca", strokeHex: "#F97316" },
  { code: "error", label: "Perso / Errore", strokeHex: "#F43F5E" },
  { code: "override", label: "Mano / Pausa", strokeHex: "#A78BFA" },
];

/**
 * Resolves the semantic color, stroke style, and HUD label of the tracking box
 * based on live tracking status, confidence quality, margin, AI learning flash,
 * hand override, and bridge/system errors.
 */
export function resolveTrackingBoxVisualState(
  input: TrackingBoxStateInput
): TrackingBoxVisualState {
  if (input.status === "idle") {
    return {
      code: "idle",
      label: "In attesa",
      shortLabel: "PRONTO",
      strokeHex: "#64748B",
      fillRgba: "rgba(100, 116, 139, 0.12)",
      trailRgba: "rgba(100, 116, 139, 0.3)",
      dashed: false,
      severity: "neutral",
    };
  }

  if (input.bridgeError) {
    return {
      code: "error",
      label: "Errore Bridge / Sorgente",
      shortLabel: "ERRORE",
      strokeHex: "#F43F5E",
      fillRgba: "rgba(244, 63, 94, 0.16)",
      trailRgba: "rgba(244, 63, 94, 0.45)",
      dashed: true,
      severity: "error",
    };
  }

  if (input.status === "lost") {
    return {
      code: "error",
      label: "Bersaglio Perso (Re-ID)",
      shortLabel: "PERSO",
      strokeHex: "#F43F5E",
      fillRgba: "rgba(244, 63, 94, 0.15)",
      trailRgba: "rgba(244, 63, 94, 0.45)",
      dashed: true,
      severity: "error",
    };
  }

  if (input.userOverride || input.pausedByHotkey) {
    return {
      code: "override",
      label: input.pausedByHotkey ? "In Pausa (F8)" : "Mano Utente Attiva",
      shortLabel: input.pausedByHotkey ? "PAUSA F8" : "MANO",
      strokeHex: "#A78BFA",
      fillRgba: "rgba(167, 139, 250, 0.14)",
      trailRgba: "rgba(167, 139, 250, 0.45)",
      dashed: false,
      severity: "info",
    };
  }

  if (input.status === "searching") {
    return {
      code: "searching",
      label: "Occlusione / Ricerca Predittiva",
      shortLabel: "RICERCA",
      strokeHex: "#F97316",
      fillRgba: "rgba(249, 115, 22, 0.14)",
      trailRgba: "rgba(249, 115, 22, 0.45)",
      dashed: true,
      severity: "warning",
    };
  }

  if (input.recentlyLearned) {
    return {
      code: "learning",
      label: "Nuova Vista Memorizzata",
      shortLabel: "NUOVA VISTA",
      strokeHex: "#38BDF8",
      fillRgba: "rgba(56, 189, 248, 0.16)",
      trailRgba: "rgba(56, 189, 248, 0.55)",
      dashed: false,
      severity: "info",
    };
  }

  if (input.confidence < 0.76 || (input.peakMargin > 0 && input.peakMargin < 0.055)) {
    const lowMargin = input.peakMargin > 0 && input.peakMargin < 0.055;
    return {
      code: "warning",
      label: lowMargin ? "Rischio Confusione Sfondo" : "Confidenza Ridotta",
      shortLabel: lowMargin ? "AMBIVALENTE" : "CONF. BASSA",
      strokeHex: "#F59E0B",
      fillRgba: "rgba(245, 158, 11, 0.14)",
      trailRgba: "rgba(245, 158, 11, 0.48)",
      dashed: false,
      severity: "warning",
    };
  }

  return {
    code: "optimal",
    label: "Aggancio Ottimale",
    shortLabel: "OTTIMALE",
    strokeHex: "#10B981",
    fillRgba: "rgba(16, 185, 129, 0.10)",
    trailRgba: "rgba(16, 185, 129, 0.48)",
    dashed: false,
    severity: "ok",
  };
}

export type LogWindowMinutes = 1 | 5 | 15 | 0; // 0 = entire session

export type TrackingEventKind =
  | "state"
  | "learning"
  | "warning"
  | "error"
  | "info";

export interface TrackingLogSample {
  ts: number;
  elapsedSec: number;
  status: TrackerStatus;
  boxStateCode: TrackingBoxStateCode;
  confidence: number;
  peakMargin: number;
  scaleRatio: number;
  depthTrend: DepthTrend;
  speedPxPerSec: number;
  panDeg: number;
  tiltDeg: number;
  memoryCount: number;
  targetX: number;
  targetY: number;
}

export interface TrackingMetadataEvent {
  id: string;
  ts: number;
  elapsedSec: number;
  timeLabel: string;
  kind: TrackingEventKind;
  boxStateCode: TrackingBoxStateCode;
  title: string;
  detail: string;
  confidence: number;
  scaleRatio: number;
  poseLabel: string;
  memoryCount: number;
  targetX: number;
  targetY: number;
  speedPxPerSec: number;
}

export interface TrackingSessionContext {
  sessionId?: string;
  sessionName?: string;
  profileId?: string;
  profileName?: string;
  appName?: string;
}

export interface TrackingSessionState {
  sessionId: string;
  sessionName: string;
  profileId: string;
  profileName: string;
  appName: string;
  startedAt: number;
  samples: TrackingLogSample[];
  events: TrackingMetadataEvent[];
  lastSampleTs: number;
  prevStatus: TrackerStatus;
  prevBoxStateCode: TrackingBoxStateCode;
  prevMemoryCount: number;
  prevCorrectionCount: number;
  prevLabel: string;
  eventSeq: number;
}

export interface TrackingSessionSummary {
  durationSec: number;
  sampleCount: number;
  activeSampleCount: number;
  lockPercent: number;
  optimalPercent: number;
  warningPercent: number;
  lostPercent: number;
  avgConfidence: number;
  minConfidence: number;
  maxConfidence: number;
  avgScale: number;
  minScale: number;
  maxScale: number;
  errorCount: number;
  warningCount: number;
  learningCount: number;
  lossCount: number;
}

export const MAX_SESSION_SAMPLES = 3600; // Up to 30 min at 2Hz
export const MAX_SESSION_EVENTS = 400;
const SAMPLE_INTERVAL_MS = 450;

export function createTrackingSession(
  nowMs = Date.now(),
  context: TrackingSessionContext = {}
): TrackingSessionState {
  const d = new Date(nowMs);
  const hh = d.getHours().toString().padStart(2, "0");
  const mm = d.getMinutes().toString().padStart(2, "0");
  const defaultSessionName = `Sessione ${hh}:${mm}`;
  return {
    sessionId:
      context.sessionId ??
      `sess-${nowMs}-${Math.floor(Math.random() * 10000)}`,
    sessionName: context.sessionName ?? defaultSessionName,
    profileId: context.profileId ?? "default",
    profileName: context.profileName ?? "Profilo Predefinito",
    appName: context.appName ?? "Generico",
    startedAt: nowMs,
    samples: [],
    events: [],
    lastSampleTs: 0,
    prevStatus: "idle",
    prevBoxStateCode: "idle",
    prevMemoryCount: 0,
    prevCorrectionCount: 0,
    prevLabel: "",
    eventSeq: 0,
  };
}

/**
 * Appends a manual/system metadata event (e.g. Profile Saved, Profile Loaded, New Session Started)
 * directly to the active session log so every profile/session action is auditable per session.
 */
export function appendSessionMetadataEvent(
  prev: TrackingSessionState,
  kind: TrackingEventKind,
  boxStateCode: TrackingBoxStateCode,
  title: string,
  detail: string,
  meta: {
    confidence?: number;
    scaleRatio?: number;
    poseLabel?: string;
    memoryCount?: number;
    targetX?: number;
    targetY?: number;
    speedPxPerSec?: number;
  } = {},
  nowMs = Date.now()
): TrackingSessionState {
  const elapsedSec = Math.max(0, (nowMs - prev.startedAt) / 1000);
  const nextSeq = prev.eventSeq + 1;
  const ev: TrackingMetadataEvent = {
    id: `ev-${nextSeq}-${nowMs}`,
    ts: nowMs,
    elapsedSec: Number(elapsedSec.toFixed(1)),
    timeLabel: formatElapsedTime(elapsedSec),
    kind,
    boxStateCode,
    title,
    detail,
    confidence: meta.confidence ?? 0,
    scaleRatio: meta.scaleRatio ?? 1,
    poseLabel: meta.poseLabel ?? "--",
    memoryCount: meta.memoryCount ?? prev.prevMemoryCount,
    targetX: meta.targetX ?? 0.5,
    targetY: meta.targetY ?? 0.5,
    speedPxPerSec: meta.speedPxPerSec ?? 0,
  };
  const nextEvents =
    prev.events.length >= MAX_SESSION_EVENTS
      ? [...prev.events.slice(prev.events.length - MAX_SESSION_EVENTS + 1), ev]
      : [...prev.events, ev];
  return {
    ...prev,
    events: nextEvents,
    eventSeq: nextSeq,
  };
}

export function formatElapsedTime(elapsedSec: number): string {
  const safe = Math.max(0, Math.floor(elapsedSec));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, "0")}:${secs
      .toString()
      .padStart(2, "0")}`;
  }
  return `${mins.toString().padStart(2, "0")}:${secs
    .toString()
    .padStart(2, "0")}`;
}

export interface ExtraLogFlags {
  bridgeError?: boolean;
  userOverride?: boolean;
  pausedByHotkey?: boolean;
  recentlyLearned?: boolean;
}

/**
 * Pure session ingestion step: appends downsampled multi-minute telemetry points
 * and emits structured metadata events on state changes, AI learning, warnings, and errors.
 */
export function ingestTelemetrySnapshot(
  prev: TrackingSessionState,
  snapshot: TelemetrySnapshot,
  nowMs = Date.now(),
  flags: ExtraLogFlags = {}
): TrackingSessionState {
  const elapsedSec = Math.max(0, (nowMs - prev.startedAt) / 1000);
  const memCount = snapshot.memorizedViews.length;
  const learnedNewView =
    memCount > prev.prevMemoryCount &&
    (snapshot.status !== "idle" || prev.prevMemoryCount > 0 || memCount > 0);

  const visual = resolveTrackingBoxVisualState({
    status: snapshot.status,
    confidence: snapshot.confidence,
    peakMargin: snapshot.peakMargin,
    recentlyLearned: flags.recentlyLearned || learnedNewView,
    bridgeError: flags.bridgeError,
    userOverride: flags.userOverride,
    pausedByHotkey: flags.pausedByHotkey,
  });

  const shouldSample =
    prev.samples.length === 0 ||
    nowMs - prev.lastSampleTs >= SAMPLE_INTERVAL_MS ||
    snapshot.status !== prev.prevStatus ||
    visual.code !== prev.prevBoxStateCode;

  let nextSamples = prev.samples;
  let nextLastSampleTs = prev.lastSampleTs;

  if (shouldSample) {
    const sample: TrackingLogSample = {
      ts: nowMs,
      elapsedSec: Number(elapsedSec.toFixed(1)),
      status: snapshot.status,
      boxStateCode: visual.code,
      confidence: snapshot.status === "idle" ? 0 : snapshot.confidence,
      peakMargin: snapshot.peakMargin,
      scaleRatio: snapshot.scaleRatio,
      depthTrend: snapshot.depthTrend,
      speedPxPerSec: snapshot.speedPxPerSec,
      panDeg: snapshot.panDeg,
      tiltDeg: snapshot.tiltDeg,
      memoryCount: memCount,
      targetX: snapshot.targetCenterX,
      targetY: snapshot.targetCenterY,
    };
    nextSamples =
      prev.samples.length >= MAX_SESSION_SAMPLES
        ? [...prev.samples.slice(prev.samples.length - MAX_SESSION_SAMPLES + 1), sample]
        : [...prev.samples, sample];
    nextLastSampleTs = nowMs;
  }

  let nextEvents = prev.events;
  let nextSeq = prev.eventSeq;

  const pushEvent = (
    kind: TrackingEventKind,
    boxStateCode: TrackingBoxStateCode,
    title: string,
    detail: string
  ) => {
    nextSeq += 1;
    const ev: TrackingMetadataEvent = {
      id: `ev-${nextSeq}-${nowMs}`,
      ts: nowMs,
      elapsedSec: Number(elapsedSec.toFixed(1)),
      timeLabel: formatElapsedTime(elapsedSec),
      kind,
      boxStateCode,
      title,
      detail,
      confidence: snapshot.confidence,
      scaleRatio: snapshot.scaleRatio,
      poseLabel: snapshot.activePoseLabel || "--",
      memoryCount: memCount,
      targetX: snapshot.targetCenterX,
      targetY: snapshot.targetCenterY,
      speedPxPerSec: snapshot.speedPxPerSec,
    };
    nextEvents =
      nextEvents.length >= MAX_SESSION_EVENTS
        ? [...nextEvents.slice(nextEvents.length - MAX_SESSION_EVENTS + 1), ev]
        : [...nextEvents, ev];
  };

  // 1. Status transition metadata events
  if (snapshot.status !== prev.prevStatus) {
    if (snapshot.status === "locked") {
      const recovered = prev.prevStatus === "searching" || prev.prevStatus === "lost";
      pushEvent(
        "state",
        visual.code === "warning" ? "warning" : "optimal",
        recovered ? "Riaggancio Riuscito" : "Soggetto Agganciato",
        `${snapshot.label || "Bersaglio"} · conf ${Math.round(snapshot.confidence * 100)}% · scala ${snapshot.scaleRatio.toFixed(2)}x`
      );
    } else if (snapshot.status === "searching") {
      pushEvent(
        "warning",
        "searching",
        "Occlusione / Ricerca Predittiva",
        `Confidenza scesa a ${Math.round(snapshot.confidence * 100)}%, predizione traiettoria attiva`
      );
    } else if (snapshot.status === "lost") {
      pushEvent(
        "error",
        "error",
        "Bersaglio Perso — Scansione Re-ID",
        `Ricerca globale su ${memCount} viste in memoria (ultima posa: ${snapshot.activePoseLabel || "Iniziale"})`
      );
    } else if (snapshot.status === "idle" && prev.prevStatus !== "idle") {
      pushEvent(
        "info",
        "idle",
        "Tracking Sbloccato",
        `Sessione su ${prev.prevLabel || "soggetto"} terminata`
      );
    }
  } else if (
    snapshot.status === "locked" &&
    visual.code !== prev.prevBoxStateCode
  ) {
    if (visual.code === "warning") {
      pushEvent(
        "warning",
        "warning",
        visual.label,
        `Confidenza ${Math.round(snapshot.confidence * 100)}% · margine ${(snapshot.peakMargin * 100).toFixed(0)}%`
      );
    } else if (visual.code === "error" && flags.bridgeError) {
      pushEvent(
        "error",
        "error",
        "Errore Connessione Mouse OS",
        "Bridge locale disconnesso durante l'inseguimento"
      );
    } else if (visual.code === "override") {
      pushEvent(
        "info",
        "override",
        visual.label,
        "Controllo ceduto temporaneamente all'operatore"
      );
    }
  }

  // 2. User instant correction + impostor blacklist learning event
  const corrCount = snapshot.correctionCount ?? 0;
  const userCorrected = corrCount > prev.prevCorrectionCount;
  if (userCorrected) {
    pushEvent(
      "learning",
      "learning",
      `Correzione Utente #${corrCount} · Impostore Bloccato`,
      `Errore memorizzato in blacklist (${snapshot.negativeCount ?? 0}/12) · vista corretta protetta · mem ${memCount}/16`
    );
  } else if (learnedNewView) {
    // 3. Multi-view memory / photo learning metadata events
    const newest = snapshot.memorizedViews[snapshot.memorizedViews.length - 1];
    const isPhoto = Boolean(newest?.isUserReference);
    pushEvent(
      "learning",
      "learning",
      isPhoto ? "Foto Riferimento Caricata" : "Nuova Vista AI Memorizzata",
      `${newest?.poseLabel || "Vista"} · scala ${(newest?.scaleRatio ?? snapshot.scaleRatio).toFixed(2)}x · memoria ${memCount}/16`
    );
  }

  return {
    ...prev,
    samples: nextSamples,
    events: nextEvents,
    lastSampleTs: nextLastSampleTs,
    prevStatus: snapshot.status,
    prevBoxStateCode: visual.code,
    prevMemoryCount: memCount,
    prevCorrectionCount: corrCount,
    prevLabel: snapshot.label || prev.prevLabel,
    eventSeq: nextSeq,
  };
}

/**
 * Returns samples within the requested trailing minute window (0 = full session).
 */
export function filterSamplesByWindow(
  samples: TrackingLogSample[],
  windowMinutes: LogWindowMinutes,
  nowMs?: number
): TrackingLogSample[] {
  if (samples.length === 0 || windowMinutes === 0) {
    return samples;
  }
  const refNow = nowMs ?? samples[samples.length - 1].ts;
  const cutoff = refNow - windowMinutes * 60 * 1000;
  return samples.filter((s) => s.ts >= cutoff);
}

/**
 * Returns metadata events within the requested trailing minute window (0 = full session).
 */
export function filterEventsByWindow(
  events: TrackingMetadataEvent[],
  windowMinutes: LogWindowMinutes,
  nowMs?: number
): TrackingMetadataEvent[] {
  if (events.length === 0 || windowMinutes === 0) {
    return events;
  }
  const refNow = nowMs ?? events[events.length - 1].ts;
  const cutoff = refNow - windowMinutes * 60 * 1000;
  return events.filter((e) => e.ts >= cutoff);
}

/**
 * Computes aggregate KPI metrics over the selected window of samples & metadata events.
 */
export function computeSessionSummary(
  samples: TrackingLogSample[],
  events: TrackingMetadataEvent[]
): TrackingSessionSummary {
  const sampleCount = samples.length;
  const durationSec =
    sampleCount >= 2
      ? Math.max(0, (samples[sampleCount - 1].ts - samples[0].ts) / 1000)
      : sampleCount === 1
        ? samples[0].elapsedSec
        : 0;

  let activeCount = 0;
  let lockedCount = 0;
  let optimalCount = 0;
  let warningCountSamples = 0;
  let lostCountSamples = 0;
  let confSum = 0;
  let minConf = 1;
  let maxConf = 0;
  let scaleSum = 0;
  let minScale = Infinity;
  let maxScale = 0;

  for (let i = 0; i < sampleCount; i++) {
    const s = samples[i];
    if (s.status !== "idle") {
      activeCount++;
      confSum += s.confidence;
      if (s.confidence < minConf) minConf = s.confidence;
      if (s.confidence > maxConf) maxConf = s.confidence;
      scaleSum += s.scaleRatio;
      if (s.scaleRatio < minScale) minScale = s.scaleRatio;
      if (s.scaleRatio > maxScale) maxScale = s.scaleRatio;
      if (s.status === "locked") lockedCount++;
      if (s.boxStateCode === "optimal" || s.boxStateCode === "learning") {
        optimalCount++;
      } else if (s.boxStateCode === "warning" || s.boxStateCode === "searching") {
        warningCountSamples++;
      } else if (s.boxStateCode === "error") {
        lostCountSamples++;
      }
    }
  }

  const denom = Math.max(1, activeCount);
  let errorCount = 0;
  let warningCount = 0;
  let learningCount = 0;
  let lossCount = 0;

  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.kind === "error") errorCount++;
    if (e.kind === "warning") warningCount++;
    if (e.kind === "learning") learningCount++;
    if (e.boxStateCode === "error") lossCount++;
  }

  return {
    durationSec,
    sampleCount,
    activeSampleCount: activeCount,
    lockPercent: activeCount > 0 ? Math.round((lockedCount / denom) * 100) : 0,
    optimalPercent:
      activeCount > 0 ? Math.round((optimalCount / denom) * 100) : 0,
    warningPercent:
      activeCount > 0 ? Math.round((warningCountSamples / denom) * 100) : 0,
    lostPercent:
      activeCount > 0 ? Math.round((lostCountSamples / denom) * 100) : 0,
    avgConfidence: activeCount > 0 ? confSum / activeCount : 0,
    minConfidence: activeCount > 0 ? minConf : 0,
    maxConfidence: activeCount > 0 ? maxConf : 0,
    avgScale: activeCount > 0 ? scaleSum / activeCount : 1,
    minScale: activeCount > 0 && Number.isFinite(minScale) ? minScale : 1,
    maxScale: activeCount > 0 && maxScale > 0 ? maxScale : 1,
    errorCount,
    warningCount,
    learningCount,
    lossCount,
  };
}

/**
 * Serializes time-series telemetry samples + metadata events to CSV for external analysis.
 */
export function exportSessionToCsv(
  samples: TrackingLogSample[],
  events: TrackingMetadataEvent[],
  context?: { sessionName?: string; profileName?: string; appName?: string }
): string {
  const esc = (v: string | number) => {
    const s = String(v);
    return s.includes(",") || s.includes('"') || s.includes("\n")
      ? `"${s.replace(/"/g, '""')}"`
      : s;
  };

  const pName = context?.profileName ?? "";
  const aName = context?.appName ?? "";
  const sName = context?.sessionName ?? "";

  const lines: string[] = [
    "profile_name,app_name,session_name,record_type,timestamp_iso,elapsed_sec,status,box_state,confidence_pct,peak_margin_pct,scale_ratio,depth_trend,speed_px_s,pan_deg,tilt_deg,memory_views,target_x,target_y,event_kind,title,detail",
  ];

  for (const s of samples) {
    lines.push(
      [
        pName,
        aName,
        sName,
        "sample",
        new Date(s.ts).toISOString(),
        s.elapsedSec.toFixed(1),
        s.status,
        s.boxStateCode,
        Math.round(s.confidence * 100),
        Math.round(s.peakMargin * 100),
        s.scaleRatio.toFixed(2),
        s.depthTrend,
        Math.round(s.speedPxPerSec),
        s.panDeg.toFixed(1),
        s.tiltDeg.toFixed(1),
        s.memoryCount,
        s.targetX.toFixed(4),
        s.targetY.toFixed(4),
        "",
        "",
        "",
      ]
        .map(esc)
        .join(",")
    );
  }

  for (const e of events) {
    lines.push(
      [
        pName,
        aName,
        sName,
        "event",
        new Date(e.ts).toISOString(),
        e.elapsedSec.toFixed(1),
        e.poseLabel,
        e.boxStateCode,
        Math.round(e.confidence * 100),
        "",
        e.scaleRatio.toFixed(2),
        "",
        Math.round(e.speedPxPerSec),
        "",
        "",
        e.memoryCount,
        e.targetX.toFixed(4),
        e.targetY.toFixed(4),
        e.kind,
        e.title,
        e.detail,
      ]
        .map(esc)
        .join(",")
    );
  }

  return lines.join("\n");
}

/**
 * Serializes full session telemetry and metadata events to structured JSON.
 */
export function exportSessionToJson(
  session: TrackingSessionState,
  summary: TrackingSessionSummary
): string {
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      sessionId: session.sessionId,
      sessionName: session.sessionName,
      profileId: session.profileId,
      profileName: session.profileName,
      appName: session.appName,
      startedAt: new Date(session.startedAt).toISOString(),
      summary,
      events: session.events,
      samples: session.samples,
    },
    null,
    2
  );
}
