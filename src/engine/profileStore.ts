import {
  DEFAULT_GIMBAL_CONFIG,
  type GimbalConfig,
} from "./gimbalPhysics";
import {
  DEFAULT_MOUSE_BRIDGE_CONFIG,
  type MouseBridgeConfig,
} from "./mouseBridge";
import {
  MAX_MEMORY_VIEWS,
  MAX_NEGATIVE_VIEWS,
  type AppearanceView,
  type NegativeEntry,
  type TargetSignature,
} from "./trackerCore";
import {
  computeSessionSummary,
  type TrackingLogSample,
  type TrackingMetadataEvent,
  type TrackingSessionState,
  type TrackingSessionSummary,
} from "./trackingLog";

export const PROFILE_STORE_STORAGE_KEY = "aerotrack_v7_profile_store";
export const MAX_ARCHIVED_SESSIONS = 40;
const MAX_STORED_SAMPLES_PER_SESSION = 600;

export interface SerializedTargetSignature {
  patchSize: number;
  patchR: number[];
  patchG: number[];
  patchB: number[];
  lumaCentered: number[];
  lumaNorm: number;
  gradX: number[];
  gradY: number[];
  gradNorm: number;
  weights: number[];
  histogram: number[];
  discWeights: number[];
  scaleCtxR: number[];
  scaleCtxG: number[];
  scaleCtxB: number[];
  meanR: number;
  meanG: number;
  meanB: number;
}

export interface SerializedAppearanceView {
  id: string;
  poseLabel: string;
  isAnchor: boolean;
  isUserReference?: boolean;
  signature: SerializedTargetSignature;
  headingRad: number | null;
  scaleRatio: number;
  matchCount: number;
  learnedAtStep: number;
  previewRgb: number[];
  previewSize: number;
  previewDataUrl?: string;
}

export interface SerializedNegativeEntry {
  id: string;
  label: string;
  signature: SerializedTargetSignature;
  previewRgb: number[];
  previewSize: number;
  previewDataUrl?: string;
  hitCount: number;
  createdAt: number;
}

export interface TrackerKnowledgeSnapshot {
  memoryBank: AppearanceView[];
  negativeBank: NegativeEntry[];
  correctionCount: number;
  anchorSize: { w: number; h: number };
  label: string;
}

export interface SavedSessionRecord {
  sessionId: string;
  sessionName: string;
  profileId: string;
  profileName: string;
  appName: string;
  startedAt: number;
  endedAt: number;
  summary: TrackingSessionSummary;
  samples: TrackingLogSample[];
  events: TrackingMetadataEvent[];
}

export interface TrackingProfile {
  id: string;
  name: string;
  appName: string;
  subjectName: string;
  createdAt: number;
  updatedAt: number;
  gimbalConfig: GimbalConfig;
  mouseConfig: MouseBridgeConfig;
  views: SerializedAppearanceView[];
  negatives: Array<SerializedNegativeEntry | SerializedTargetSignature>;
  correctionCount: number;
  anchorSize: { w: number; h: number };
  label: string;
}

export interface ProfileStoreState {
  version: 7;
  activeProfileId: string;
  profiles: TrackingProfile[];
  archivedSessions: SavedSessionRecord[];
}

function roundArray(arr: Float32Array, decimals = 3): number[] {
  const mult = Math.pow(10, decimals);
  const out = new Array<number>(arr.length);
  for (let i = 0; i < arr.length; i++) {
    out[i] = Math.round(arr[i] * mult) / mult;
  }
  return out;
}

export function serializeTargetSignature(
  sig: TargetSignature
): SerializedTargetSignature {
  return {
    patchSize: sig.patchSize,
    patchR: roundArray(sig.patchR, 1),
    patchG: roundArray(sig.patchG, 1),
    patchB: roundArray(sig.patchB, 1),
    lumaCentered: roundArray(sig.lumaCentered, 2),
    lumaNorm: Math.round(sig.lumaNorm * 1000) / 1000,
    gradX: roundArray(sig.gradX, 2),
    gradY: roundArray(sig.gradY, 2),
    gradNorm: Math.round(sig.gradNorm * 1000) / 1000,
    weights: roundArray(sig.weights, 5),
    histogram: roundArray(sig.histogram, 4),
    discWeights: roundArray(sig.discWeights, 3),
    scaleCtxR: roundArray(sig.scaleCtxR, 1),
    scaleCtxG: roundArray(sig.scaleCtxG, 1),
    scaleCtxB: roundArray(sig.scaleCtxB, 1),
    meanR: Math.round(sig.meanR * 10) / 10,
    meanG: Math.round(sig.meanG * 10) / 10,
    meanB: Math.round(sig.meanB * 10) / 10,
  };
}

export function deserializeTargetSignature(
  raw: SerializedTargetSignature
): TargetSignature {
  return {
    patchSize: raw.patchSize || 12,
    patchR: Float32Array.from(raw.patchR ?? []),
    patchG: Float32Array.from(raw.patchG ?? []),
    patchB: Float32Array.from(raw.patchB ?? []),
    lumaCentered: Float32Array.from(raw.lumaCentered ?? []),
    lumaNorm: Number(raw.lumaNorm) || 0,
    gradX: Float32Array.from(raw.gradX ?? []),
    gradY: Float32Array.from(raw.gradY ?? []),
    gradNorm: Number(raw.gradNorm) || 0,
    weights: Float32Array.from(raw.weights ?? []),
    histogram: Float32Array.from(raw.histogram ?? []),
    discWeights: Float32Array.from(raw.discWeights ?? []),
    scaleCtxR: Float32Array.from(raw.scaleCtxR ?? []),
    scaleCtxG: Float32Array.from(raw.scaleCtxG ?? []),
    scaleCtxB: Float32Array.from(raw.scaleCtxB ?? []),
    meanR: Number(raw.meanR) || 0,
    meanG: Number(raw.meanG) || 0,
    meanB: Number(raw.meanB) || 0,
  };
}

export function serializeAppearanceView(
  view: AppearanceView
): SerializedAppearanceView {
  return {
    id: view.id,
    poseLabel: view.poseLabel,
    isAnchor: view.isAnchor,
    isUserReference: Boolean(view.isUserReference),
    signature: serializeTargetSignature(view.signature),
    headingRad: view.headingRad,
    scaleRatio: view.scaleRatio,
    matchCount: view.matchCount,
    learnedAtStep: view.learnedAtStep,
    previewRgb: view.previewRgb.slice(),
    previewSize: view.previewSize,
    previewDataUrl: view.previewDataUrl,
  };
}

export function deserializeAppearanceView(
  raw: SerializedAppearanceView
): AppearanceView {
  return {
    id: raw.id,
    poseLabel: raw.poseLabel,
    isAnchor: Boolean(raw.isAnchor),
    isUserReference: Boolean(raw.isUserReference),
    signature: deserializeTargetSignature(raw.signature),
    headingRad: typeof raw.headingRad === "number" ? raw.headingRad : null,
    scaleRatio: Number(raw.scaleRatio) || 1,
    matchCount: Number(raw.matchCount) || 1,
    learnedAtStep: Number(raw.learnedAtStep) || 0,
    previewRgb: Array.isArray(raw.previewRgb) ? raw.previewRgb.slice() : [],
    previewSize: Number(raw.previewSize) || 6,
    previewDataUrl: raw.previewDataUrl,
  };
}

export function serializeNegativeEntry(
  entry: NegativeEntry
): SerializedNegativeEntry {
  return {
    id: entry.id,
    label: entry.label,
    signature: serializeTargetSignature(entry.signature),
    previewRgb: entry.previewRgb.slice(),
    previewSize: entry.previewSize || 6,
    previewDataUrl: entry.previewDataUrl,
    hitCount: entry.hitCount || 1,
    createdAt: entry.createdAt || Date.now(),
  };
}

export function deserializeNegativeEntry(
  raw: SerializedNegativeEntry | SerializedTargetSignature,
  index = 0
): NegativeEntry {
  // Backward compatibility: support legacy v7 raw SerializedTargetSignature objects
  if ("signature" in raw && raw.signature) {
    return {
      id: raw.id || `neg-restored-${index}`,
      label: raw.label || `Imp. #${index + 1}`,
      signature: deserializeTargetSignature(raw.signature),
      previewRgb: Array.isArray(raw.previewRgb) ? raw.previewRgb.slice() : [],
      previewSize: Number(raw.previewSize) || 6,
      previewDataUrl: raw.previewDataUrl,
      hitCount: Math.max(1, Number(raw.hitCount) || 1),
      createdAt: Number(raw.createdAt) || Date.now(),
    };
  }
  const sig = deserializeTargetSignature(raw as SerializedTargetSignature);
  // Synthesize a 6x6 RGB preview swatch from the 12x12 signature so legacy impostors show thumbnails too
  const previewRgb: number[] = [];
  const pSize = sig.patchSize || 12;
  for (let py = 0; py < 6; py++) {
    const sy = Math.min(pSize - 1, Math.floor(((py + 0.5) / 6) * pSize));
    for (let px = 0; px < 6; px++) {
      const sx = Math.min(pSize - 1, Math.floor(((px + 0.5) / 6) * pSize));
      const idx = sy * pSize + sx;
      previewRgb.push(
        Math.round(sig.patchR[idx] ?? sig.meanR ?? 40),
        Math.round(sig.patchG[idx] ?? sig.meanG ?? 40),
        Math.round(sig.patchB[idx] ?? sig.meanB ?? 48)
      );
    }
  }
  return {
    id: `neg-legacy-${index}`,
    label: `Imp. #${index + 1}`,
    signature: sig,
    previewRgb,
    previewSize: 6,
    hitCount: 1,
    createdAt: Date.now(),
  };
}

export function extractProfileKnowledge(
  profile: TrackingProfile
): TrackerKnowledgeSnapshot {
  return {
    memoryBank: profile.views
      .slice(0, MAX_MEMORY_VIEWS)
      .map(deserializeAppearanceView),
    negativeBank: profile.negatives
      .slice(0, MAX_NEGATIVE_VIEWS)
      .map((n, idx) => deserializeNegativeEntry(n, idx)),
    correctionCount: Number(profile.correctionCount) || 0,
    anchorSize:
      profile.anchorSize &&
      profile.anchorSize.w > 0 &&
      profile.anchorSize.h > 0
        ? { ...profile.anchorSize }
        : { w: 0.1, h: 0.1 },
    label: profile.label || profile.subjectName || profile.name,
  };
}

export function createDefaultProfile(nowMs = Date.now()): TrackingProfile {
  return {
    id: "profile-default",
    name: "Profilo Predefinito",
    appName: "Simulazione / Generico",
    subjectName: "",
    createdAt: nowMs,
    updatedAt: nowMs,
    gimbalConfig: { ...DEFAULT_GIMBAL_CONFIG },
    mouseConfig: { ...DEFAULT_MOUSE_BRIDGE_CONFIG },
    views: [],
    negatives: [],
    correctionCount: 0,
    anchorSize: { w: 0.1, h: 0.1 },
    label: "",
  };
}

export function createInitialProfileStore(
  nowMs = Date.now()
): ProfileStoreState {
  const def = createDefaultProfile(nowMs);
  return {
    version: 7,
    activeProfileId: def.id,
    profiles: [def],
    archivedSessions: [],
  };
}

export function getActiveProfile(store: ProfileStoreState): TrackingProfile {
  return (
    store.profiles.find((p) => p.id === store.activeProfileId) ??
    store.profiles[0] ??
    createDefaultProfile()
  );
}

export function createNewProfileInStore(
  store: ProfileStoreState,
  params: {
    name: string;
    appName?: string;
    subjectName?: string;
    gimbalConfig?: GimbalConfig;
    mouseConfig?: MouseBridgeConfig;
  },
  nowMs = Date.now()
): { store: ProfileStoreState; profile: TrackingProfile } {
  const cleanName = params.name.trim() || `Profilo ${store.profiles.length + 1}`;
  const cleanApp = (params.appName ?? "").trim() || "Applicazione / Gioco";
  const cleanSubject = (params.subjectName ?? "").trim();

  const profile: TrackingProfile = {
    id: `prof-${nowMs}-${Math.floor(Math.random() * 10000)}`,
    name: cleanName,
    appName: cleanApp,
    subjectName: cleanSubject,
    createdAt: nowMs,
    updatedAt: nowMs,
    gimbalConfig: { ...(params.gimbalConfig ?? DEFAULT_GIMBAL_CONFIG) },
    mouseConfig: { ...(params.mouseConfig ?? DEFAULT_MOUSE_BRIDGE_CONFIG) },
    views: [],
    negatives: [],
    correctionCount: 0,
    anchorSize: { w: 0.1, h: 0.1 },
    label: cleanSubject,
  };

  return {
    profile,
    store: {
      ...store,
      activeProfileId: profile.id,
      profiles: [profile, ...store.profiles],
    },
  };
}

export function saveActiveProfileInStore(
  store: ProfileStoreState,
  knowledge: TrackerKnowledgeSnapshot,
  gimbalConfig: GimbalConfig,
  mouseConfig: MouseBridgeConfig,
  nowMs = Date.now()
): ProfileStoreState {
  const active = getActiveProfile(store);
  const updated: TrackingProfile = {
    ...active,
    updatedAt: nowMs,
    gimbalConfig: { ...gimbalConfig },
    mouseConfig: { ...mouseConfig },
    views: knowledge.memoryBank
      .slice(0, MAX_MEMORY_VIEWS)
      .map(serializeAppearanceView),
    negatives: knowledge.negativeBank
      .slice(0, MAX_NEGATIVE_VIEWS)
      .map(serializeNegativeEntry),
    correctionCount: knowledge.correctionCount,
    anchorSize: { ...knowledge.anchorSize },
    label: knowledge.label || active.label,
    subjectName: active.subjectName || knowledge.label || "",
  };

  const exists = store.profiles.some((p) => p.id === active.id);
  const nextProfiles = exists
    ? store.profiles.map((p) => (p.id === active.id ? updated : p))
    : [updated, ...store.profiles];

  return {
    ...store,
    activeProfileId: updated.id,
    profiles: nextProfiles,
  };
}

export function deleteProfileFromStore(
  store: ProfileStoreState,
  profileId: string,
  nowMs = Date.now()
): ProfileStoreState {
  const remaining = store.profiles.filter((p) => p.id !== profileId);
  if (remaining.length === 0) {
    const def = createDefaultProfile(nowMs);
    return {
      ...store,
      activeProfileId: def.id,
      profiles: [def],
    };
  }
  const nextActiveId =
    store.activeProfileId === profileId ? remaining[0].id : store.activeProfileId;
  return {
    ...store,
    activeProfileId: nextActiveId,
    profiles: remaining,
  };
}

function downsampleSamples(
  samples: TrackingLogSample[],
  maxCount: number
): TrackingLogSample[] {
  if (samples.length <= maxCount) return samples;
  const step = samples.length / maxCount;
  const out: TrackingLogSample[] = [];
  for (let i = 0; i < maxCount; i++) {
    out.push(samples[Math.floor(i * step)]);
  }
  return out;
}

/**
 * Archives a tracking session separately so every subject/profile/run retains its own
 * independent graphical log and metadata events without mixing across sessions.
 */
export function archiveSessionInStore(
  store: ProfileStoreState,
  session: TrackingSessionState,
  nowMs = Date.now()
): ProfileStoreState {
  if (session.samples.length === 0 && session.events.length === 0) {
    return store;
  }
  const summary = computeSessionSummary(session.samples, session.events);
  const record: SavedSessionRecord = {
    sessionId: session.sessionId,
    sessionName: session.sessionName,
    profileId: session.profileId,
    profileName: session.profileName,
    appName: session.appName,
    startedAt: session.startedAt,
    endedAt: nowMs,
    summary,
    samples: downsampleSamples(session.samples, MAX_STORED_SAMPLES_PER_SESSION),
    events: session.events.slice(-200),
  };

  const filtered = store.archivedSessions.filter(
    (s) => s.sessionId !== record.sessionId
  );
  return {
    ...store,
    archivedSessions: [record, ...filtered].slice(0, MAX_ARCHIVED_SESSIONS),
  };
}

export function deleteArchivedSessionFromStore(
  store: ProfileStoreState,
  sessionId: string
): ProfileStoreState {
  return {
    ...store,
    archivedSessions: store.archivedSessions.filter(
      (s) => s.sessionId !== sessionId
    ),
  };
}

export function savedSessionToTrackingState(
  rec: SavedSessionRecord
): TrackingSessionState {
  const lastSample = rec.samples[rec.samples.length - 1];
  return {
    sessionId: rec.sessionId,
    sessionName: rec.sessionName,
    profileId: rec.profileId,
    profileName: rec.profileName,
    appName: rec.appName,
    startedAt: rec.startedAt,
    samples: rec.samples,
    events: rec.events,
    lastSampleTs: lastSample?.ts ?? rec.endedAt,
    prevStatus: lastSample?.status ?? "idle",
    prevBoxStateCode: lastSample?.boxStateCode ?? "idle",
    prevMemoryCount: lastSample?.memoryCount ?? 0,
    prevCorrectionCount: 0,
    prevLabel: rec.profileName,
    eventSeq: rec.events.length,
  };
}

export interface ExportedProfileBundle {
  format: "aerotrack-profile-v7";
  exportedAt: string;
  profile: TrackingProfile;
  sessions: SavedSessionRecord[];
}

export function exportProfileBundleJson(
  profile: TrackingProfile,
  archivedSessions: SavedSessionRecord[]
): string {
  const bundle: ExportedProfileBundle = {
    format: "aerotrack-profile-v7",
    exportedAt: new Date().toISOString(),
    profile,
    sessions: archivedSessions.filter((s) => s.profileId === profile.id),
  };
  return JSON.stringify(bundle, null, 2);
}

export function importProfileBundleJson(
  jsonText: string,
  store: ProfileStoreState,
  nowMs = Date.now()
): { store: ProfileStoreState; importedProfile: TrackingProfile } | null {
  try {
    const parsed = JSON.parse(jsonText) as Partial<ExportedProfileBundle>;
    if (!parsed || !parsed.profile || typeof parsed.profile.name !== "string") {
      return null;
    }
    const raw = parsed.profile;
    const newId = `prof-imp-${nowMs}-${Math.floor(Math.random() * 10000)}`;
    const importedProfile: TrackingProfile = {
      id: newId,
      name: raw.name.trim() || "Profilo Importato",
      appName: (raw.appName ?? "Importato").trim(),
      subjectName: (raw.subjectName ?? "").trim(),
      createdAt: Number(raw.createdAt) || nowMs,
      updatedAt: nowMs,
      gimbalConfig: { ...DEFAULT_GIMBAL_CONFIG, ...(raw.gimbalConfig ?? {}) },
      mouseConfig: {
        ...DEFAULT_MOUSE_BRIDGE_CONFIG,
        ...(raw.mouseConfig ?? {}),
        armed: false,
      },
      views: Array.isArray(raw.views)
        ? raw.views.slice(0, MAX_MEMORY_VIEWS)
        : [],
      negatives: Array.isArray(raw.negatives)
        ? raw.negatives.slice(0, MAX_NEGATIVE_VIEWS)
        : [],
      correctionCount: Number(raw.correctionCount) || 0,
      anchorSize:
        raw.anchorSize && raw.anchorSize.w > 0 && raw.anchorSize.h > 0
          ? { w: raw.anchorSize.w, h: raw.anchorSize.h }
          : { w: 0.1, h: 0.1 },
      label: raw.label || raw.subjectName || raw.name,
    };

    const importedSessions: SavedSessionRecord[] = Array.isArray(parsed.sessions)
      ? parsed.sessions.map((s) => ({
          ...s,
          profileId: newId,
          profileName: importedProfile.name,
        }))
      : [];

    const nextStore: ProfileStoreState = {
      ...store,
      activeProfileId: importedProfile.id,
      profiles: [importedProfile, ...store.profiles],
      archivedSessions: [...importedSessions, ...store.archivedSessions].slice(
        0,
        MAX_ARCHIVED_SESSIONS
      ),
    };

    return { store: nextStore, importedProfile };
  } catch {
    return null;
  }
}

export function loadProfileStoreFromStorage(): ProfileStoreState {
  if (typeof window === "undefined" || !window.localStorage) {
    return createInitialProfileStore();
  }
  try {
    const raw = window.localStorage.getItem(PROFILE_STORE_STORAGE_KEY);
    if (!raw) return createInitialProfileStore();
    const parsed = JSON.parse(raw) as Partial<ProfileStoreState>;
    if (
      !parsed ||
      !Array.isArray(parsed.profiles) ||
      parsed.profiles.length === 0
    ) {
      return createInitialProfileStore();
    }
    const activeId =
      typeof parsed.activeProfileId === "string" &&
      parsed.profiles.some((p) => p.id === parsed.activeProfileId)
        ? parsed.activeProfileId
        : parsed.profiles[0].id;
    return {
      version: 7,
      activeProfileId: activeId,
      profiles: parsed.profiles,
      archivedSessions: Array.isArray(parsed.archivedSessions)
        ? parsed.archivedSessions
        : [],
    };
  } catch {
    return createInitialProfileStore();
  }
}

export function persistProfileStoreToStorage(store: ProfileStoreState): boolean {
  if (typeof window === "undefined" || !window.localStorage) {
    return false;
  }
  try {
    window.localStorage.setItem(
      PROFILE_STORE_STORAGE_KEY,
      JSON.stringify(store)
    );
    return true;
  } catch {
    // Quota fallback: trim older archived session samples while keeping profiles & events intact
    try {
      const compact: ProfileStoreState = {
        ...store,
        archivedSessions: store.archivedSessions.slice(0, 12).map((s) => ({
          ...s,
          samples: downsampleSamples(s.samples, 120),
          events: s.events.slice(-80),
        })),
      };
      window.localStorage.setItem(
        PROFILE_STORE_STORAGE_KEY,
        JSON.stringify(compact)
      );
      return true;
    } catch {
      return false;
    }
  }
}
