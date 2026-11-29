import type {
  FramingPreset,
  GimbalMode,
  NormalizedBox,
} from "../engine/gimbalPhysics";
import type { TrackerStatus } from "../engine/trackerCore";

export type InputSource = "simulation" | "webcam" | "screen" | "video";
export type InspectorTab = "gimbal" | "mouse" | "ai" | "voice";

export interface MemorizedViewSummary {
  id: string;
  poseLabel: string;
  isAnchor: boolean;
  matchCount: number;
  previewRgb: number[]; // Compact 6x6x3 RGB swatch for crisp visual preview in UI
  previewSize: number;
}

export interface LiveTrackFrame {
  status: TrackerStatus;
  /** Target center in source content normalized space [0..1] (un-letterboxed) */
  sourceX: number;
  sourceY: number;
  /** Target box width/height in normalized space */
  boxW: number;
  boxH: number;
  confidence: number;
  peakMargin: number;
  timestamp: number;
}

export interface TelemetrySnapshot {
  status: TrackerStatus;
  label: string;
  confidence: number;
  panDeg: number;
  tiltDeg: number;
  rollDeg: number;
  zoom: number;
  speedPxPerSec: number;
  targetCenterX: number;
  targetCenterY: number;
  cursorX: number;
  cursorY: number;
  activePoseLabel: string;
  memorizedViews: MemorizedViewSummary[];
  peakMargin: number;
  scaleRatio: number;
}

export interface AiDetectedTarget {
  id: string;
  label: string;
  category: string;
  confidence: number;
  box: NormalizedBox;
}

export interface VoiceCommandResult {
  action:
    | "lock_target"
    | "unlock"
    | "set_mode"
    | "set_zoom"
    | "set_framing"
    | "reset_camera"
    | "note_only";
  mode?: GimbalMode;
  zoom?: number;
  framing?: FramingPreset;
  targetLabel?: string;
  targetBox?: NormalizedBox;
  summary: string;
}

export interface VoiceLogEntry {
  id: string;
  timestamp: string;
  transcript: string;
  appliedSummary?: string;
}
