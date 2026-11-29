/**
 * Precision Multi-View Computer Vision Object Tracker (v3) with:
 *  - 12x12 Gaussian-weighted spatial patch
 *  - Zero-Mean Normalized Cross-Correlation (ZNCC) for lighting & shadow invariance
 *  - Directional Edge Gradient (Gx, Gy) cosine matching for silhouette lock
 *  - Foreground-vs-Surround Discriminative 24-bin Color Histogram (suppresses background clutter)
 *  - 2D Parabolic Sub-Pixel Peak Refinement (eliminates pixel quantization jitter)
 *  - Adaptive Multi-Scale Tracking (0.94x / 1.0x / 1.06x) for approaching/receding targets
 *  - Peak-to-Sidelobe Margin (PSR) ambiguity gate
 *  - Direction-Reversal Damped Kalman Filter for fast strafing/dodging targets
 *  - Immutable Slot-0 Anchor + 8-Sector Multi-View Appearance Memory Bank + Anti-Impostor Re-ID
 */

import { clamp, type NormalizedBox } from "./gimbalPhysics";

export type TrackerStatus = "idle" | "locked" | "searching" | "lost";
export type DepthTrend = "approaching" | "receding" | "steady";

export interface FrameBuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface Kalman2D {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface TargetSignature {
  patchSize: number;
  patchR: Float32Array;
  patchG: Float32Array;
  patchB: Float32Array;
  lumaCentered: Float32Array; // Weighted zero-mean luminance for illumination-invariant ZNCC
  lumaNorm: number;
  gradX: Float32Array; // Directional horizontal edge gradient
  gradY: Float32Array; // Directional vertical edge gradient
  gradNorm: number;
  weights: Float32Array;
  histogram: Float32Array; // 24 bins (18 hue + 6 achromatic luma)
  discWeights: Float32Array; // Foreground-vs-surround distinctiveness weight per histogram bin
  scaleCtxR: Float32Array; // 8x8 padded (1.44x) boundary-aware scale context
  scaleCtxG: Float32Array;
  scaleCtxB: Float32Array;
  meanR: number;
  meanG: number;
  meanB: number;
}

export interface AppearanceView {
  id: string;
  poseLabel: string;
  isAnchor: boolean;
  isUserReference?: boolean;
  signature: TargetSignature;
  headingRad: number | null;
  scaleRatio: number;
  matchCount: number;
  learnedAtStep: number;
  previewRgb: number[]; // Compact 6x6x3 swatch for inspector gallery
  previewSize: number;
  previewDataUrl?: string;
}

export interface NegativeEntry {
  id: string;
  label: string;
  signature: TargetSignature;
  previewRgb: number[];
  previewSize: number;
  previewDataUrl?: string;
  hitCount: number;
  createdAt: number;
}

export interface ExclusionZone {
  x: number; // Normalized center X [0..1]
  y: number; // Normalized center Y [0..1]
  radius: number; // Normalized exclusion radius
  remainingSec: number;
}

export interface TrackerOptions {
  ignoreHudEdges?: boolean;
  minScaleRatio?: number;
}

export interface TrackerState {
  status: TrackerStatus;
  box: NormalizedBox;
  anchorSize: { w: number; h: number };
  kalman: Kalman2D;
  signature: TargetSignature | null;
  memoryBank: AppearanceView[];
  negativeBank: NegativeEntry[];
  exclusionZones: ExclusionZone[];
  correctionCount: number;
  activeViewId: string | null;
  activePoseLabel: string;
  baseHeadingRad: number | null;
  stepCount: number;
  lastLearnedStep: number;
  lastLearnedPos: { x: number; y: number } | null;
  reacquireStreak: number;
  pendingReacquireBox: NormalizedBox | null;
  confidence: number; // 0..1
  peakMargin: number; // Best peak minus best distant distractor peak
  scaleRatio: number; // Current box scale vs initial anchor box
  depthTrend: DepthTrend;
  lostSeconds: number;
  correctionGraceSec?: number;
  label: string;
  trail: Array<{ x: number; y: number }>;
}

const PATCH_SIZE = 12;
const PATCH_LEN = PATCH_SIZE * PATCH_SIZE;
const SCALE_CTX_SIZE = 8;
const SCALE_CTX_LEN = SCALE_CTX_SIZE * SCALE_CTX_SIZE;
const SCALE_CTX_PAD = 1.44;
const PREVIEW_SIZE = 6;
const HIST_BINS = 24;
export const MAX_MEMORY_VIEWS = 16;
export const MAX_NEGATIVE_VIEWS = 48;
export const MIN_SCALE_RATIO = 0.65;
export const EXCLUSION_ZONE_SEC = 2.8;

// Precompute Gaussian spatial weights so central target pixels dominate over corner background
const GAUSSIAN_WEIGHTS = (() => {
  const weights = new Float32Array(PATCH_LEN);
  let sum = 0;
  const center = (PATCH_SIZE - 1) / 2;
  const sigma = PATCH_SIZE * 0.34;
  for (let py = 0; py < PATCH_SIZE; py++) {
    for (let px = 0; px < PATCH_SIZE; px++) {
      const dx = px - center;
      const dy = py - center;
      const w = Math.exp(-(dx * dx + dy * dy) / (2 * sigma * sigma));
      weights[py * PATCH_SIZE + px] = w;
      sum += w;
    }
  }
  for (let i = 0; i < PATCH_LEN; i++) {
    weights[i] /= sum;
  }
  return weights;
})();

// Reusable scratch buffers for zero-GC hot loops
interface ScratchBuffers {
  r: Float32Array;
  g: Float32Array;
  b: Float32Array;
  luma: Float32Array;
  lumaCentered: Float32Array;
  gradX: Float32Array;
  gradY: Float32Array;
  hist: Float32Array;
  lumaNorm: number;
  gradNorm: number;
}

function createScratch(): ScratchBuffers {
  return {
    r: new Float32Array(PATCH_LEN),
    g: new Float32Array(PATCH_LEN),
    b: new Float32Array(PATCH_LEN),
    luma: new Float32Array(PATCH_LEN),
    lumaCentered: new Float32Array(PATCH_LEN),
    gradX: new Float32Array(PATCH_LEN),
    gradY: new Float32Array(PATCH_LEN),
    hist: new Float32Array(HIST_BINS),
    lumaNorm: 0,
    gradNorm: 0,
  };
}

export function createIdleTracker(
  preservedViews: AppearanceView[] = [],
  preservedNegatives: NegativeEntry[] = [],
  preservedCorrectionCount = 0,
  preservedLabel = "",
  preservedAnchorSize: { w: number; h: number } = { w: 0.1, h: 0.1 }
): TrackerState {
  const bank = preservedViews.slice(0, MAX_MEMORY_VIEWS);
  const negatives = preservedNegatives.slice(0, MAX_NEGATIVE_VIEWS);
  return {
    status: "idle",
    box: { x: 0.45, y: 0.45, w: preservedAnchorSize.w, h: preservedAnchorSize.h },
    anchorSize: { ...preservedAnchorSize },
    kalman: { x: 0.5, y: 0.5, vx: 0, vy: 0 },
    signature: bank[0]?.signature ?? null,
    memoryBank: bank,
    negativeBank: negatives,
    exclusionZones: [],
    correctionCount: preservedCorrectionCount,
    activeViewId: bank[0]?.id ?? null,
    activePoseLabel: bank[0]?.poseLabel ?? "",
    baseHeadingRad: null,
    stepCount: 0,
    lastLearnedStep: 0,
    lastLearnedPos: null,
    reacquireStreak: 0,
    pendingReacquireBox: null,
    confidence: 0,
    peakMargin: 0,
    scaleRatio: 1,
    depthTrend: "steady",
    lostSeconds: 0,
    correctionGraceSec: 0,
    label: preservedLabel,
    trail: [],
  };
}

function extractPreviewSwatch(
  frame: FrameBuffer,
  box: NormalizedBox
): number[] {
  const rgb: number[] = [];
  const bx = clamp(box.x, 0, 0.98) * frame.width;
  const by = clamp(box.y, 0, 0.98) * frame.height;
  const bw = Math.max(4, clamp(box.w, 0.02, 1) * frame.width);
  const bh = Math.max(4, clamp(box.h, 0.02, 1) * frame.height);

  for (let py = 0; py < PREVIEW_SIZE; py++) {
    const sy = clamp(
      Math.floor(by + ((py + 0.5) / PREVIEW_SIZE) * bh),
      0,
      frame.height - 1
    );
    for (let px = 0; px < PREVIEW_SIZE; px++) {
      const sx = clamp(
        Math.floor(bx + ((px + 0.5) / PREVIEW_SIZE) * bw),
        0,
        frame.width - 1
      );
      const off = (sy * frame.width + sx) * 4;
      rgb.push(frame.data[off], frame.data[off + 1], frame.data[off + 2]);
    }
  }
  return rgb;
}

/**
 * Samples the immediate surrounding ring around a bounding box to compute
 * foreground-vs-background discriminative histogram weights.
 */
function computeSurroundDiscWeights(
  frame: FrameBuffer,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  fgHist: Float32Array
): Float32Array {
  const bgHist = new Float32Array(HIST_BINS);
  const padX = Math.max(4, bw * 0.45);
  const padY = Math.max(4, bh * 0.45);
  const outerMinX = Math.max(0, Math.floor(bx - padX));
  const outerMaxX = Math.min(frame.width - 1, Math.ceil(bx + bw + padX));
  const outerMinY = Math.max(0, Math.floor(by - padY));
  const outerMaxY = Math.min(frame.height - 1, Math.ceil(by + bh + padY));

  const innerMinX = bx;
  const innerMaxX = bx + bw;
  const innerMinY = by;
  const innerMaxY = by + bh;

  const stepX = Math.max(2, Math.floor((outerMaxX - outerMinX) / 14));
  const stepY = Math.max(2, Math.floor((outerMaxY - outerMinY) / 14));
  let bgCount = 0;

  for (let sy = outerMinY; sy <= outerMaxY; sy += stepY) {
    const rowOff = sy * frame.width;
    for (let sx = outerMinX; sx <= outerMaxX; sx += stepX) {
      if (
        sx >= innerMinX &&
        sx <= innerMaxX &&
        sy >= innerMinY &&
        sy <= innerMaxY
      ) {
        continue;
      }
      const off = (rowOff + sx) * 4;
      const bin = rgbToHistBin(
        frame.data[off],
        frame.data[off + 1],
        frame.data[off + 2]
      );
      bgHist[bin] += 1;
      bgCount += 1;
    }
  }

  const discWeights = new Float32Array(HIST_BINS);
  if (bgCount === 0) {
    discWeights.fill(1);
    return discWeights;
  }

  let meanW = 0;
  for (let b = 0; b < HIST_BINS; b++) {
    const fg = fgHist[b];
    const bg = bgHist[b] / bgCount;
    // Discriminative foreground ratio: colors unique to the target get boosted,
    // colors shared heavily with surrounding background get suppressed.
    const ratio = (fg + 0.015) / (fg + bg + 0.03);
    const w = clamp(0.4 + ratio * 1.35, 0.45, 1.75);
    discWeights[b] = w;
    meanW += w;
  }
  // Normalize average bin weight to ~1.0
  meanW /= HIST_BINS;
  if (meanW > 0) {
    for (let b = 0; b < HIST_BINS; b++) {
      discWeights[b] /= meanW;
    }
  }
  return discWeights;
}

/**
 * Extracts a 4-cue discriminative visual signature (ZNCC luma + RGB + directional gradient +
 * foreground-vs-surround discriminative 24-bin histogram) from a normalized bounding box.
 */
export function extractSignature(
  frame: FrameBuffer,
  box: NormalizedBox
): TargetSignature {
  const bx = clamp(box.x, 0, 0.98) * frame.width;
  const by = clamp(box.y, 0, 0.98) * frame.height;
  const bw = Math.max(4, clamp(box.w, 0.02, 1) * frame.width);
  const bh = Math.max(4, clamp(box.h, 0.02, 1) * frame.height);

  const scratch = createScratch();
  sampleCandidateIntoScratch(frame, bx, by, bw, bh, scratch);

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  for (let i = 0; i < PATCH_LEN; i++) {
    const w = GAUSSIAN_WEIGHTS[i];
    sumR += scratch.r[i] * w;
    sumG += scratch.g[i] * w;
    sumB += scratch.b[i] * w;
  }

  const discWeights = computeSurroundDiscWeights(
    frame,
    bx,
    by,
    bw,
    bh,
    scratch.hist
  );

  const scaleCtx = extractPaddedScaleContext(frame, bx, by, bw, bh);

  return {
    patchSize: PATCH_SIZE,
    patchR: scratch.r,
    patchG: scratch.g,
    patchB: scratch.b,
    lumaCentered: scratch.lumaCentered,
    lumaNorm: scratch.lumaNorm,
    gradX: scratch.gradX,
    gradY: scratch.gradY,
    gradNorm: scratch.gradNorm,
    weights: GAUSSIAN_WEIGHTS,
    histogram: scratch.hist,
    discWeights,
    scaleCtxR: scaleCtx.r,
    scaleCtxG: scaleCtx.g,
    scaleCtxB: scaleCtx.b,
    meanR: sumR,
    meanG: sumG,
    meanB: sumB,
  };
}

function extractPaddedScaleContext(
  frame: FrameBuffer,
  bx: number,
  by: number,
  bw: number,
  bh: number
): { r: Float32Array; g: Float32Array; b: Float32Array } {
  const r = new Float32Array(SCALE_CTX_LEN);
  const g = new Float32Array(SCALE_CTX_LEN);
  const b = new Float32Array(SCALE_CTX_LEN);
  const pw = bw * SCALE_CTX_PAD;
  const ph = bh * SCALE_CTX_PAD;
  const px0 = bx + bw * 0.5 - pw * 0.5;
  const py0 = by + bh * 0.5 - ph * 0.5;

  for (let py = 0; py < SCALE_CTX_SIZE; py++) {
    const sy = clamp(
      Math.floor(py0 + ((py + 0.5) / SCALE_CTX_SIZE) * ph),
      0,
      frame.height - 1
    );
    const rowOff = sy * frame.width;
    for (let px = 0; px < SCALE_CTX_SIZE; px++) {
      const sx = clamp(
        Math.floor(px0 + ((px + 0.5) / SCALE_CTX_SIZE) * pw),
        0,
        frame.width - 1
      );
      const off = (rowOff + sx) * 4;
      const idx = py * SCALE_CTX_SIZE + px;
      r[idx] = frame.data[off];
      g[idx] = frame.data[off + 1];
      b[idx] = frame.data[off + 2];
    }
  }
  return { r, g, b };
}

function scoreScaleContext(
  frame: FrameBuffer,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  ref: TargetSignature
): number {
  const pw = bw * SCALE_CTX_PAD;
  const ph = bh * SCALE_CTX_PAD;
  const px0 = bx + bw * 0.5 - pw * 0.5;
  const py0 = by + bh * 0.5 - ph * 0.5;
  let diff = 0;

  for (let py = 0; py < SCALE_CTX_SIZE; py++) {
    const sy = clamp(
      Math.floor(py0 + ((py + 0.5) / SCALE_CTX_SIZE) * ph),
      0,
      frame.height - 1
    );
    const rowOff = sy * frame.width;
    for (let px = 0; px < SCALE_CTX_SIZE; px++) {
      const sx = clamp(
        Math.floor(px0 + ((px + 0.5) / SCALE_CTX_SIZE) * pw),
        0,
        frame.width - 1
      );
      const off = (rowOff + sx) * 4;
      const idx = py * SCALE_CTX_SIZE + px;
      diff +=
        (Math.abs(frame.data[off] - ref.scaleCtxR[idx]) +
          Math.abs(frame.data[off + 1] - ref.scaleCtxG[idx]) +
          Math.abs(frame.data[off + 2] - ref.scaleCtxB[idx])) /
        (3 * 255);
    }
  }
  return Math.max(0, 1 - (diff / SCALE_CTX_LEN) * 2.2);
}

/**
 * Measures foreground-vs-outer-ring contrast for a candidate box.
 * Prevents the bounding box from swallowing background when a subject recedes
 * (moves away and gets smaller) while rewarding tight foreground enclosure.
 */
function scoreRingContrast(
  frame: FrameBuffer,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  ref: TargetSignature
): number {
  const padX = Math.max(2, bw * 0.28);
  const padY = Math.max(2, bh * 0.28);
  const rx0 = Math.max(0, Math.floor(bx - padX));
  const ry0 = Math.max(0, Math.floor(by - padY));
  const rx1 = Math.min(frame.width - 1, Math.ceil(bx + bw + padX));
  const ry1 = Math.min(frame.height - 1, Math.ceil(by + bh + padY));

  let fgMatch = 0;
  let fgCount = 0;
  let bgDiff = 0;
  let bgCount = 0;

  const stepX = Math.max(1, Math.floor((rx1 - rx0) / 8));
  const stepY = Math.max(1, Math.floor((ry1 - ry0) / 8));

  for (let sy = ry0; sy <= ry1; sy += stepY) {
    const rowOff = sy * frame.width;
    const inY = sy >= by && sy <= by + bh;
    for (let sx = rx0; sx <= rx1; sx += stepX) {
      const inBox = inY && sx >= bx && sx <= bx + bw;
      const off = (rowOff + sx) * 4;
      const d =
        (Math.abs(frame.data[off] - ref.meanR) +
          Math.abs(frame.data[off + 1] - ref.meanG) +
          Math.abs(frame.data[off + 2] - ref.meanB)) /
        765;
      if (inBox) {
        fgMatch += Math.max(0, 1 - d * 2.1);
        fgCount++;
      } else {
        bgDiff += Math.min(1, d * 2.1);
        bgCount++;
      }
    }
  }

  const fgScore = fgCount > 0 ? fgMatch / fgCount : 0.5;
  const bgScore = bgCount > 0 ? bgDiff / bgCount : 0.5;
  return 0.58 * fgScore + 0.42 * bgScore;
}

/**
 * Initializes manual tracking on a user-drawn bounding box, seeding slot 0
 * of the 16-View Appearance Memory Bank as the immutable Anchor view while
 * preserving any user-uploaded subject reference photos.
 */
export function initTrackerOnBox(
  frame: FrameBuffer,
  rawBox: NormalizedBox,
  label = "Soggetto selezionato",
  preservedViews: AppearanceView[] = [],
  preservedNegatives: NegativeEntry[] = [],
  preservedCorrectionCount = 0
): TrackerState {
  const w = clamp(rawBox.w, 0.03, 0.65);
  const h = clamp(rawBox.h, 0.03, 0.65);
  const x = clamp(rawBox.x, 0, 1 - w);
  const y = clamp(rawBox.y, 0, 1 - h);
  const box: NormalizedBox = { x, y, w, h };

  const signature = extractSignature(frame, box);
  const previewRgb = extractPreviewSwatch(frame, box);
  const cx = x + w * 0.5;
  const cy = y + h * 0.5;

  const anchorView: AppearanceView = {
    id: `anchor-${Date.now()}`,
    poseLabel: "Iniziale",
    isAnchor: true,
    isUserReference: false,
    signature,
    headingRad: null,
    scaleRatio: 1,
    matchCount: 1,
    learnedAtStep: 0,
    previewRgb,
    previewSize: PREVIEW_SIZE,
  };

  // Preserve user photos, saved corrections, and profile views (demoting old anchors to normal protected views)
  const keptViews = preservedViews
    .map((v) => (v.isAnchor ? { ...v, isAnchor: false } : v))
    .slice(0, MAX_MEMORY_VIEWS - 1);

  return {
    status: "locked",
    box,
    anchorSize: { w, h },
    kalman: { x: cx, y: cy, vx: 0, vy: 0 },
    signature,
    memoryBank: [anchorView, ...keptViews],
    negativeBank: preservedNegatives.slice(0, MAX_NEGATIVE_VIEWS),
    exclusionZones: [],
    correctionCount: preservedCorrectionCount,
    activeViewId: anchorView.id,
    activePoseLabel: "Iniziale",
    baseHeadingRad: null,
    stepCount: 0,
    lastLearnedStep: 0,
    lastLearnedPos: { x: cx, y: cy },
    reacquireStreak: 0,
    pendingReacquireBox: null,
    confidence: 0.99,
    peakMargin: 0.35,
    scaleRatio: 1,
    depthTrend: "steady",
    lostSeconds: 0,
    correctionGraceSec: 0,
    label,
    trail: [{ x: cx, y: cy }],
  };
}

/**
 * Extracts a protected reference AppearanceView from a user-uploaded photo/image
 * of the subject (front, back, side, close-up) to help the AI recognize & re-acquire it.
 */
export function createReferenceViewFromFrame(
  refFrame: FrameBuffer,
  label = "Foto Rif.",
  previewDataUrl?: string
): AppearanceView {
  // Sample tight interior [6%..94%] so border padding acts as outer surround ring
  const box: NormalizedBox = { x: 0.06, y: 0.06, w: 0.88, h: 0.88 };
  const signature = extractSignature(refFrame, box);
  const previewRgb = extractPreviewSwatch(refFrame, box);
  return {
    id: `ref-photo-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
    poseLabel: label,
    isAnchor: false,
    isUserReference: true,
    signature,
    headingRad: null,
    scaleRatio: 1,
    matchCount: 3,
    learnedAtStep: 0,
    previewRgb,
    previewSize: PREVIEW_SIZE,
    previewDataUrl,
  };
}

/**
 * Adds a user-uploaded reference photo into the tracker's Multi-View Memory Bank.
 * Works both while locked/searching AND before selecting a target (idle pre-seeding).
 */
export function addReferenceViewToTracker(
  prev: TrackerState,
  refView: AppearanceView
): TrackerState {
  const nextBank = insertIntoMemoryBank(prev.memoryBank, refView, false);
  return {
    ...prev,
    signature: prev.signature ?? refView.signature,
    memoryBank: nextBank,
  };
}

/**
 * Removes a single user-uploaded reference photo from the memory bank.
 */
export function removeReferenceViewFromTracker(
  prev: TrackerState,
  viewId: string
): TrackerState {
  const nextBank = prev.memoryBank.filter(
    (v) => v.id !== viewId || v.isAnchor
  );
  if (nextBank.length === 0) {
    return createIdleTracker();
  }
  return {
    ...prev,
    memoryBank: nextBank,
    activeViewId:
      prev.activeViewId === viewId ? nextBank[0].id : prev.activeViewId,
  };
}

/**
 * Starts a full-frame search using pre-uploaded user reference photo(s) even before
 * manually drawing a box on screen.
 */
export function startSearchFromReferences(prev: TrackerState): TrackerState {
  if (prev.memoryBank.length === 0) return prev;
  const refs = prev.memoryBank.filter((v) => v.isUserReference);
  const primary = refs[0] ?? prev.memoryBank[0];
  const bw = clamp(prev.anchorSize.w || 0.12, 0.04, 0.45);
  const bh = clamp(prev.anchorSize.h || 0.16, 0.04, 0.45);
  return {
    ...prev,
    status: "lost",
    box: { x: 0.5 - bw * 0.5, y: 0.5 - bh * 0.5, w: bw, h: bh },
    anchorSize: { w: bw, h: bh },
    kalman: { x: 0.5, y: 0.5, vx: 0, vy: 0 },
    signature: primary.signature,
    activeViewId: primary.id,
    activePoseLabel: primary.poseLabel,
    reacquireStreak: 0,
    pendingReacquireBox: null,
    lostSeconds: 2,
    label: prev.label || "Soggetto da Profilo",
  };
}

/**
 * Frequency-aware insertion into the 48-slot Hard-Negative Impostor Blacklist.
 * Deduplicates near-identical impostors by bumping their hitCount, and when full
 * evicts the least-frequently encountered entry so recurring impostors are never forgotten.
 */
export function insertNegativeEntry(
  bank: NegativeEntry[],
  entry: NegativeEntry
): NegativeEntry[] {
  let dupIdx = -1;
  let dupSim = 0;
  for (let i = 0; i < bank.length; i++) {
    const sim = compareNegativeMatch(bank[i].signature, entry.signature);
    if (sim > dupSim) {
      dupSim = sim;
      dupIdx = i;
    }
  }
  if (dupIdx >= 0 && dupSim >= 0.88) {
    const next = [...bank];
    next[dupIdx] = {
      ...bank[dupIdx],
      hitCount: bank[dupIdx].hitCount + 1,
    };
    return next;
  }

  if (bank.length < MAX_NEGATIVE_VIEWS) {
    return [...bank, entry];
  }

  // Frequency-aware LRU eviction: protect recurring impostors with higher hitCount
  let evictIdx = 0;
  let minScore = Infinity;
  for (let i = 0; i < bank.length; i++) {
    const score = bank[i].hitCount * 10000 + i;
    if (score < minScore) {
      minScore = score;
      evictIdx = i;
    }
  }
  const next = [...bank];
  next[evictIdx] = entry;
  return next;
}

/**
 * Direct User Error-Correction & Hard-Negative Impostor Learning (v8):
 * 1) Records the mistaken box into the 48-slot negativeBank (with thumbnail + hitCount) whenever
 *    the corrected box moved away OR visually differs from the old locked patch (critical for
 *    3D games like Roblox where center-crosshair corrections happen near the same screen center).
 * 2) Adds a temporary spatial exclusion zone on the rejected impostor if distinct from the new box.
 * 3) Strictly de-poisons any auto-learned views resembling the impostor without harming good views.
 * 4) Saves the corrected true subject as a protected Correzione #N reference view.
 */
export function applyUserCorrection(
  prev: TrackerState,
  frame: FrameBuffer,
  rawCorrectedBox: NormalizedBox,
  recordWrongBoxAsNegative = true
): TrackerState {
  const w = clamp(rawCorrectedBox.w, 0.03, 0.65);
  const h = clamp(rawCorrectedBox.h, 0.03, 0.65);
  const x = clamp(rawCorrectedBox.x, 0, 1 - w);
  const y = clamp(rawCorrectedBox.y, 0, 1 - h);
  const correctedBox: NormalizedBox = { x, y, w, h };

  const nextCx = x + w * 0.5;
  const nextCy = y + h * 0.5;
  const trueSig = extractSignature(frame, correctedBox);
  const truePreview = extractPreviewSwatch(frame, correctedBox);

  // Step A (v8.1): User's explicit correction ALWAYS wins — auto-purge any conflicting
  // impostor entries and overlapping exclusion zones around the corrected target!
  let nextNegativeBank = prev.negativeBank.filter(
    (neg) => compareNegativeMatch(neg.signature, trueSig) < 0.65
  );
  const clearZoneRad = Math.max(w, h) * 0.6;
  let nextExclusionZones = prev.exclusionZones.filter(
    (z) => Math.hypot(nextCx - z.x, nextCy - z.y) > z.radius + clearZoneRad
  );
  let wrongSig: TargetSignature | null = null;

  // Step B (v8.1): Only capture previous box as an impostor if tracker was actually LOCKED
  // on a genuinely distinct object (never when searching/lost, never on overlapping re-centering,
  // and NEVER if candidateOldSig resembles trueSig under shift-tolerant compareNegativeMatch!).
  if (recordWrongBoxAsNegative && prev.status === "locked") {
    const prevCx = prev.box.x + prev.box.w * 0.5;
    const prevCy = prev.box.y + prev.box.h * 0.5;
    const dist = Math.hypot(nextCx - prevCx, nextCy - prevCy);
    const wellSeparated = dist >= Math.max(prev.box.w, prev.box.h, w, h) * 1.05;
    const frameOldSig = extractSignature(frame, prev.box);
    const candidateOldSig =
      !wellSeparated &&
      prev.signature &&
      compareNegativeMatch(prev.signature, trueSig) < 0.55
        ? prev.signature
        : frameOldSig;

    // Self-immunity guard: never blacklist anything that resembles the true subject
    // OR any user-verified photo/previous correction of the true subject!
    const selfConflictSim = compareNegativeMatch(candidateOldSig, trueSig);
    const matchesVerifiedView = prev.memoryBank.some(
      (v) => v.isUserReference && compareNegativeMatch(v.signature, candidateOldSig) >= 0.65
    );
    const genuinelyDifferentObject =
      selfConflictSim < 0.55 &&
      !matchesVerifiedView &&
      (wellSeparated || candidateOldSig === prev.signature);

    if (genuinelyDifferentObject) {
      wrongSig = candidateOldSig;
      const negIdx = nextNegativeBank.length + 1;
      const negPreview =
        candidateOldSig === frameOldSig
          ? extractPreviewSwatch(frame, prev.box)
          : (() => {
              const rgb: number[] = [];
              const step = PATCH_SIZE / PREVIEW_SIZE;
              for (let py = 0; py < PREVIEW_SIZE; py++) {
                const sy = Math.min(PATCH_SIZE - 1, Math.floor((py + 0.5) * step));
                for (let px = 0; px < PREVIEW_SIZE; px++) {
                  const sx = Math.min(PATCH_SIZE - 1, Math.floor((px + 0.5) * step));
                  const idx = sy * PATCH_SIZE + sx;
                  rgb.push(
                    Math.round(candidateOldSig.patchR[idx]),
                    Math.round(candidateOldSig.patchG[idx]),
                    Math.round(candidateOldSig.patchB[idx])
                  );
                }
              }
              return rgb;
            })();
      const negEntry: NegativeEntry = {
        id: `neg-${Date.now()}-${negIdx}`,
        label: `Imp. #${negIdx}`,
        signature: candidateOldSig,
        previewRgb: negPreview,
        previewSize: PREVIEW_SIZE,
        hitCount: 1,
        createdAt: Date.now(),
      };
      nextNegativeBank = insertNegativeEntry(nextNegativeBank, negEntry);

      // Add a temporary exclusion zone around the rejected impostor when spatially distinct
      if (wellSeparated) {
        nextExclusionZones = [
          ...nextExclusionZones,
          {
            x: prevCx,
            y: prevCy,
            radius: clamp(Math.hypot(prev.box.w, prev.box.h) * 0.9, 0.07, 0.24),
            remainingSec: EXCLUSION_ZONE_SEC,
          },
        ].slice(-8);
      }
    }
  }

  // Strictly de-poison auto-learned views that resemble the rejected impostor, while
  // protecting user references and any view matching trueSig.
  let cleanedBank = prev.memoryBank;
  if (wrongSig) {
    cleanedBank = prev.memoryBank.filter((v) => {
      if (v.isUserReference) return true;
      const simWrong = compareNegativeMatch(v.signature, wrongSig!);
      const simTrue = compareTwoSignatures(v.signature, trueSig);
      return simWrong < 0.72 || simTrue >= 0.72;
    });
  }

  // Positive reinforcement: save corrected target patch as a protected user-verified view
  const nextCorrectionCount = prev.correctionCount + 1;
  const poseLabel = `Correzione #${nextCorrectionCount}`;
  const needsAnchor = !cleanedBank.some((v) => v.isAnchor);

  const correctedView: AppearanceView = {
    id: `corr-${Date.now()}-${nextCorrectionCount}`,
    poseLabel,
    isAnchor: needsAnchor,
    isUserReference: true,
    signature: trueSig,
    headingRad: null,
    scaleRatio:
      !needsAnchor && prev.anchorSize.w > 0
        ? Number(
            Math.sqrt(
              (w * h) / Math.max(1e-4, prev.anchorSize.w * prev.anchorSize.h)
            ).toFixed(2)
          )
        : 1,
    matchCount: 4,
    learnedAtStep: prev.stepCount,
    previewRgb: truePreview,
    previewSize: PREVIEW_SIZE,
  };

  const nextBank = needsAnchor
    ? [correctedView, ...cleanedBank].slice(0, MAX_MEMORY_VIEWS)
    : insertIntoMemoryBank(cleanedBank, correctedView, false);

  return {
    ...prev,
    status: "locked",
    box: correctedBox,
    anchorSize: needsAnchor ? { w, h } : prev.anchorSize,
    kalman: { x: nextCx, y: nextCy, vx: 0, vy: 0 },
    signature: trueSig,
    memoryBank: nextBank,
    negativeBank: nextNegativeBank,
    exclusionZones: nextExclusionZones,
    correctionCount: nextCorrectionCount,
    activeViewId: correctedView.id,
    activePoseLabel: correctedView.poseLabel,
    lastLearnedStep: prev.stepCount,
    lastLearnedPos: { x: nextCx, y: nextCy },
    reacquireStreak: 0,
    pendingReacquireBox: null,
    confidence: 0.99,
    peakMargin: 0.35,
    scaleRatio: correctedView.scaleRatio,
    depthTrend: "steady",
    lostSeconds: 0,
    correctionGraceSec: 0.65,
    label: prev.label || "Soggetto corretto",
    trail: [{ x: nextCx, y: nextCy }],
  };
}

/**
 * Immediately marks the currently tracked box as an impostor, de-poisons matching views,
 * creates a 2.8s spatial exclusion zone so the tracker cannot re-lock the same object
 * 120ms later, and enters Global Re-ID search for the true target.
 */
export function blacklistCurrentTarget(
  prev: TrackerState,
  frame: FrameBuffer
): TrackerState {
  if (prev.status === "idle") return prev;

  // v8.1 Safety: If already searching/lost (nothing locked), NEVER pollute negativeBank with an empty/stale box!
  // Instead clear stale exclusion zones and kick off a clean global Re-ID scan.
  if (prev.status !== "locked") {
    return {
      ...prev,
      status: "lost",
      exclusionZones: [],
      reacquireStreak: 0,
      pendingReacquireBox: null,
      lostSeconds: 1.6,
      correctionGraceSec: 0,
    };
  }

  const wrongSig = extractSignature(frame, prev.box);
  const negIdx = prev.negativeBank.length + 1;
  const negEntry: NegativeEntry = {
    id: `neg-${Date.now()}-${negIdx}`,
    label: `Imp. #${negIdx}`,
    signature: wrongSig,
    previewRgb: extractPreviewSwatch(frame, prev.box),
    previewSize: PREVIEW_SIZE,
    hitCount: 2,
    createdAt: Date.now(),
  };

  const nextNegativeBank = insertNegativeEntry(prev.negativeBank, negEntry);
  const prevCx = prev.box.x + prev.box.w * 0.5;
  const prevCy = prev.box.y + prev.box.h * 0.5;
  const nextExclusionZones = [
    ...prev.exclusionZones,
    {
      x: prevCx,
      y: prevCy,
      radius: clamp(Math.hypot(prev.box.w, prev.box.h) * 0.95, 0.08, 0.26),
      remainingSec: EXCLUSION_ZONE_SEC,
    },
  ].slice(-8);

  // De-poison auto-learned views matching the rejected impostor while preserving user photos & at least 1 anchor/ref
  const filteredBank = prev.memoryBank.filter(
    (v) => v.isUserReference || compareNegativeMatch(v.signature, wrongSig) < 0.72
  );
  const nextBank =
    filteredBank.length > 0
      ? filteredBank
      : prev.memoryBank.filter((v) => v.isAnchor || v.isUserReference).slice(0, 1);

  return {
    ...prev,
    status: "lost",
    memoryBank: nextBank.length > 0 ? nextBank : prev.memoryBank.slice(0, 1),
    negativeBank: nextNegativeBank,
    exclusionZones: nextExclusionZones,
    reacquireStreak: 0,
    pendingReacquireBox: null,
    confidence: 0,
    lostSeconds: 1.6,
    correctionGraceSec: 0,
  };
}

/**
 * Removes a single impostor entry from the blacklist by ID (useful if marked by mistake).
 */
export function removeNegativeFromTracker(
  prev: TrackerState,
  negativeId: string
): TrackerState {
  return {
    ...prev,
    negativeBank: prev.negativeBank.filter((n) => n.id !== negativeId),
  };
}

/**
 * Clears all learned Hard-Negative impostor signatures and active exclusion zones.
 */
export function clearNegativeBank(prev: TrackerState): TrackerState {
  return {
    ...prev,
    negativeBank: [],
    exclusionZones: [],
  };
}

/**
 * Manually snapshots the subject's current appearance into the Multi-View Memory Bank.
 */
export function memorizeCurrentView(
  prev: TrackerState,
  frame: FrameBuffer,
  customPoseLabel?: string
): TrackerState {
  if (prev.status === "idle" || prev.memoryBank.length === 0) {
    return prev;
  }
  const freshSig = extractSignature(frame, prev.box);
  const previewRgb = extractPreviewSwatch(frame, prev.box);
  const speed = Math.hypot(prev.kalman.vx, prev.kalman.vy);
  const headingRad =
    speed > 0.03 ? Math.atan2(prev.kalman.vy, prev.kalman.vx) : null;

  const baseLabel =
    customPoseLabel ??
    inferPoseLabel(prev.baseHeadingRad, headingRad, prev.memoryBank.length);
  const labelExists = prev.memoryBank.some((v) => v.poseLabel === baseLabel);
  const poseLabel =
    customPoseLabel ??
    (labelExists ? `Vista #${prev.memoryBank.length + 1}` : baseLabel);

  const newView: AppearanceView = {
    id: `view-manual-${Date.now()}-${prev.stepCount}`,
    poseLabel,
    isAnchor: false,
    isUserReference: false,
    signature: freshSig,
    headingRad,
    scaleRatio: prev.scaleRatio,
    matchCount: 2,
    learnedAtStep: prev.stepCount,
    previewRgb,
    previewSize: PREVIEW_SIZE,
  };

  const nextBank = insertIntoMemoryBank(prev.memoryBank, newView, false);
  return {
    ...prev,
    memoryBank: nextBank,
    activeViewId: newView.id,
    activePoseLabel: newView.poseLabel,
    lastLearnedStep: prev.stepCount,
    lastLearnedPos: { x: prev.kalman.x, y: prev.kalman.y },
  };
}

/**
 * Resets auto-learned views while preserving both the immutable Anchor AND
 * any user-uploaded reference photos.
 */
export function resetLearnedViews(prev: TrackerState): TrackerState {
  const kept = prev.memoryBank.filter((v) => v.isAnchor || v.isUserReference);
  if (kept.length === 0) return prev;
  return {
    ...prev,
    memoryBank: kept,
    activeViewId: kept[0].id,
    activePoseLabel: kept[0].poseLabel,
  };
}

/**
 * Automatically fits a crisp bounding box around a single clicked point (nx, ny)
 * by measuring local color cohesion relative to the clicked pixel.
 */
export function fitBoxAroundPoint(
  frame: FrameBuffer,
  nx: number,
  ny: number
): NormalizedBox {
  const cx = clamp(Math.floor(nx * frame.width), 0, frame.width - 1);
  const cy = clamp(Math.floor(ny * frame.height), 0, frame.height - 1);

  // Average a 3x3 neighborhood at click center so single noisy pixels don't skew color
  let cr = 0;
  let cg = 0;
  let cb = 0;
  let cnt = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const sy = clamp(cy + dy, 0, frame.height - 1);
    for (let dx = -1; dx <= 1; dx++) {
      const sx = clamp(cx + dx, 0, frame.width - 1);
      const idx = (sy * frame.width + sx) * 4;
      cr += frame.data[idx];
      cg += frame.data[idx + 1];
      cb += frame.data[idx + 2];
      cnt++;
    }
  }
  cr /= cnt;
  cg /= cnt;
  cb /= cnt;

  const maxRx = Math.floor(frame.width * 0.085);
  const maxRy = Math.floor(frame.height * 0.105);
  const colorThresh = 74;

  let minX = cx;
  let maxX = cx;
  let minY = cy;
  let maxY = cy;

  for (let dy = -maxRy; dy <= maxRy; dy += 2) {
    const sy = cy + dy;
    if (sy < 0 || sy >= frame.height) continue;
    for (let dx = -maxRx; dx <= maxRx; dx += 2) {
      const sx = cx + dx;
      if (sx < 0 || sx >= frame.width) continue;
      const idx = (sy * frame.width + sx) * 4;
      const dist =
        Math.abs(frame.data[idx] - cr) +
        Math.abs(frame.data[idx + 1] - cg) +
        Math.abs(frame.data[idx + 2] - cb);
      if (dist <= colorThresh) {
        if (sx < minX) minX = sx;
        if (sx > maxX) maxX = sx;
        if (sy < minY) minY = sy;
        if (sy > maxY) maxY = sy;
      }
    }
  }

  const padX = Math.max(4, Math.round((maxX - minX) * 0.18));
  const padY = Math.max(4, Math.round((maxY - minY) * 0.18));

  const w = clamp((maxX - minX + padX * 2) / frame.width, 0.05, 0.22);
  const h = clamp((maxY - minY + padY * 2) / frame.height, 0.06, 0.26);
  const x = clamp(((minX + maxX) * 0.5) / frame.width - w * 0.5, 0, 1 - w);
  const y = clamp(((minY + maxY) * 0.5) / frame.height - h * 0.5, 0, 1 - h);

  return { x, y, w, h };
}

interface GalleryMatchResult {
  combinedScore: number;
  rawPositiveScore: number;
  bestViewIndex: number;
  bestVisualSim: number; // Combined ZNCC + RGB + gradient spatial score
  bestHistSim: number;
  anchorHistSim: number;
  impostorSim: number;
  matchedNegativeIndex: number;
}

export function isInsideHudEdgeZone(cxNorm: number, cyNorm: number): boolean {
  if (cxNorm < 0.035 || cxNorm > 0.965 || cyNorm < 0.035 || cyNorm > 0.965) {
    return true;
  }
  const inHorizCorner = cxNorm < 0.22 || cxNorm > 0.78;
  const inVertCorner = cyNorm < 0.20 || cyNorm > 0.82;
  return inHorizCorner && inVertCorner;
}

function isInsideExclusionZones(
  cxNorm: number,
  cyNorm: number,
  zones: ExclusionZone[]
): boolean {
  for (let i = 0; i < zones.length; i++) {
    const z = zones[i];
    if (Math.hypot(cxNorm - z.x, cyNorm - z.y) <= z.radius) {
      return true;
    }
  }
  return false;
}

/**
 * Steps the precision multi-view tracker against the next frame buffer:
 *  1. Kalman constant-velocity prediction + decay of temporary spatial exclusion zones
 *  2. Coarse gallery scan with distant-peak distractor margin (PSR) + HUD corner exclusion
 *  3. Fine 1px local refinement
 *  4. 2D Parabolic sub-pixel interpolation
 *  5. Adaptive 3-scale refinement clamped to >= 0.65x minimum scale floor
 *  6. Shift-tolerant Anti-Impostor Gate with positive-vs-negative relative margin + Re-ID uniqueness
 *  7. Direction-reversal damped Kalman update + automatic Multi-View Learning
 */
export function stepTracker(
  prev: TrackerState,
  frame: FrameBuffer,
  dtRaw: number,
  options: TrackerOptions = {}
): TrackerState {
  const gallery = prev.memoryBank;
  const negativeBank = prev.negativeBank;
  if (prev.status === "idle" || gallery.length === 0) {
    return prev;
  }

  const dt = clamp(dtRaw, 0.005, 0.1);
  const stepCount = prev.stepCount + 1;
  const ignoreHudEdges = options.ignoreHudEdges !== false;
  const minScale = clamp(options.minScaleRatio ?? MIN_SCALE_RATIO, 0.45, 0.95);
  const nextGraceSec = Math.max(0, (prev.correctionGraceSec ?? 0) - dt);
  const inCorrectionGrace = nextGraceSec > 0;

  // Decay active temporary spatial exclusion zones
  const activeZones: ExclusionZone[] = [];
  for (let i = 0; i < prev.exclusionZones.length; i++) {
    const rem = prev.exclusionZones[i].remainingSec - dt;
    if (rem > 0) {
      activeZones.push({ ...prev.exclusionZones[i], remainingSec: rem });
    }
  }

  // 1. Constant-velocity Kalman prediction (with velocity decay when searching)
  const decay = prev.status === "searching" ? Math.pow(0.45, dt) : 1.0;
  const predVx = prev.kalman.vx * decay;
  const predVy = prev.kalman.vy * decay;
  const predCx = clamp(
    prev.kalman.x + predVx * dt,
    prev.box.w * 0.5,
    1 - prev.box.w * 0.5
  );
  const predCy = clamp(
    prev.kalman.y + predVy * dt,
    prev.box.h * 0.5,
    1 - prev.box.h * 0.5
  );

  const bwPx = Math.max(4, prev.box.w * frame.width);
  const bhPx = Math.max(4, prev.box.h * frame.height);
  const predX = predCx * frame.width - bwPx * 0.5;
  const predY = predCy * frame.height - bhPx * 0.5;

  const isRecovering = prev.status === "searching" || prev.status === "lost";
  const verifyingPending = isRecovering && prev.pendingReacquireBox !== null;
  const doGlobalScan =
    isRecovering &&
    !verifyingPending &&
    (prev.status === "lost" || stepCount % 2 === 0);

  let minX: number;
  let maxX: number;
  let minY: number;
  let maxY: number;
  let coarseStep: number;

  if (verifyingPending && prev.pendingReacquireBox) {
    const px = prev.pendingReacquireBox.x * frame.width;
    const py = prev.pendingReacquireBox.y * frame.height;
    const padX = Math.max(20, bwPx * 0.85);
    const padY = Math.max(18, bhPx * 0.85);
    minX = Math.max(0, Math.floor(px - padX));
    maxX = Math.min(Math.floor(frame.width - bwPx), Math.ceil(px + padX));
    minY = Math.max(0, Math.floor(py - padY));
    maxY = Math.min(Math.floor(frame.height - bhPx), Math.ceil(py + padY));
    coarseStep = 3;
  } else if (doGlobalScan) {
    minX = 0;
    maxX = Math.max(0, Math.floor(frame.width - bwPx));
    minY = 0;
    maxY = Math.max(0, Math.floor(frame.height - bhPx));
    coarseStep = Math.max(5, Math.round(Math.min(bwPx, bhPx) * 0.38));
  } else {
    const speedPx = Math.hypot(predVx * frame.width, predVy * frame.height) * dt;
    const radiusX = isRecovering
      ? frame.width * 0.36
      : Math.max(24, bwPx * 0.90 + speedPx * 2.6);
    const radiusY = isRecovering
      ? frame.height * 0.36
      : Math.max(20, bhPx * 0.90 + speedPx * 2.6);

    minX = Math.max(0, Math.floor(predX - radiusX));
    maxX = Math.min(Math.floor(frame.width - bwPx), Math.ceil(predX + radiusX));
    minY = Math.max(0, Math.floor(predY - radiusY));
    maxY = Math.min(Math.floor(frame.height - bhPx), Math.ceil(predY + radiusY));
    coarseStep = isRecovering ? 5 : 3;
  }

  const scratch = createScratch();

  let bestObjective = -1;
  let bestMatch: GalleryMatchResult = {
    combinedScore: 0,
    rawPositiveScore: 0,
    bestViewIndex: 0,
    bestVisualSim: 0,
    bestHistSim: 0,
    anchorHistSim: 0,
    impostorSim: 0,
    matchedNegativeIndex: -1,
  };
  let bestX = clamp(predX, 0, frame.width - bwPx);
  let bestY = clamp(predY, 0, frame.height - bhPx);

  // Store coarse candidates to compute peak-to-sidelobe margin (distant distractor score)
  const coarsePeaks: Array<{ x: number; y: number; score: number }> = [];
  const diagNorm = Math.max(1, Math.hypot(maxX - minX, maxY - minY));

  // 2. Coarse Scan across Multi-View Memory Bank + Hard-Negative Blacklist
  for (let sy = minY; sy <= maxY; sy += coarseStep) {
    const candCyNorm = (sy + bhPx * 0.5) / frame.height;
    for (let sx = minX; sx <= maxX; sx += coarseStep) {
      const candCxNorm = (sx + bwPx * 0.5) / frame.width;

      if (isRecovering) {
        if (activeZones.length > 0 && isInsideExclusionZones(candCxNorm, candCyNorm, activeZones)) {
          continue;
        }
        if (doGlobalScan && ignoreHudEdges && isInsideHudEdgeZone(candCxNorm, candCyNorm)) {
          continue;
        }
      }

      sampleCandidateIntoScratch(frame, sx, sy, bwPx, bhPx, scratch);
      const match = scoreScratchAgainstGallery(scratch, gallery, negativeBank);

      // Anti-impostor fast filter
      if (match.anchorHistSim < 0.34 && match.bestHistSim < 0.44) {
        continue;
      }

      const distPenalty = doGlobalScan
        ? 0
        : (Math.hypot(sx - predX, sy - predY) / diagNorm) * 0.095;
      const obj = match.combinedScore - distPenalty;

      if (match.combinedScore > 0.35) {
        coarsePeaks.push({ x: sx, y: sy, score: match.combinedScore });
      }

      if (obj > bestObjective) {
        bestObjective = obj;
        bestMatch = match;
        bestX = sx;
        bestY = sy;
      }
    }
  }

  // Compute Peak-to-Sidelobe Margin against best non-overlapping candidate
  const sepDist = Math.max(bwPx, bhPx) * 0.85;
  let secondBestDistant = 0;
  for (let i = 0; i < coarsePeaks.length; i++) {
    const p = coarsePeaks[i];
    if (
      p.score > secondBestDistant &&
      Math.hypot(p.x - bestX, p.y - bestY) >= sepDist
    ) {
      secondBestDistant = p.score;
    }
  }

  // 3. Fine 1px local refinement around top candidate
  if (bestObjective > 0) {
    const finePad = Math.min(coarseStep, 5);
    const fineMinX = Math.max(0, Math.floor(bestX - finePad));
    const fineMaxX = Math.min(
      Math.floor(frame.width - bwPx),
      Math.ceil(bestX + finePad)
    );
    const fineMinY = Math.max(0, Math.floor(bestY - finePad));
    const fineMaxY = Math.min(
      Math.floor(frame.height - bhPx),
      Math.ceil(bestY + finePad)
    );

    for (let sy = fineMinY; sy <= fineMaxY; sy += 1) {
      const candCyNorm = (sy + bhPx * 0.5) / frame.height;
      for (let sx = fineMinX; sx <= fineMaxX; sx += 1) {
        const candCxNorm = (sx + bwPx * 0.5) / frame.width;
        if (isRecovering) {
          if (activeZones.length > 0 && isInsideExclusionZones(candCxNorm, candCyNorm, activeZones)) {
            continue;
          }
          if (doGlobalScan && ignoreHudEdges && isInsideHudEdgeZone(candCxNorm, candCyNorm)) {
            continue;
          }
        }
        sampleCandidateIntoScratch(frame, sx, sy, bwPx, bhPx, scratch);
        const match = scoreScratchAgainstGallery(scratch, gallery, negativeBank);
        if (match.anchorHistSim < 0.34 && match.bestHistSim < 0.44) {
          continue;
        }
        const distPenalty = doGlobalScan
          ? 0
          : (Math.hypot(sx - predX, sy - predY) / diagNorm) * 0.055;
        const obj = match.combinedScore - distPenalty;
        if (obj > bestObjective) {
          bestObjective = obj;
          bestMatch = match;
          bestX = sx;
          bestY = sy;
        }
      }
    }
  }

  // 4. 2D Parabolic Sub-Pixel Peak Interpolation (eliminates 1px analysis quantization jitter)
  let subX = bestX;
  let subY = bestY;
  if (bestObjective > 0.45) {
    const cScore = bestMatch.combinedScore;
    if (bestX >= 1 && bestX + 1 <= frame.width - bwPx) {
      sampleCandidateIntoScratch(frame, bestX - 1, bestY, bwPx, bhPx, scratch);
      const lScore = scoreScratchAgainstGallery(scratch, gallery, negativeBank).combinedScore;
      sampleCandidateIntoScratch(frame, bestX + 1, bestY, bwPx, bhPx, scratch);
      const rScore = scoreScratchAgainstGallery(scratch, gallery, negativeBank).combinedScore;
      const denomX = lScore - 2 * cScore + rScore;
      if (denomX < -1e-4) {
        subX = bestX + clamp((0.5 * (lScore - rScore)) / denomX, -0.5, 0.5);
      }
    }
    if (bestY >= 1 && bestY + 1 <= frame.height - bhPx) {
      sampleCandidateIntoScratch(frame, bestX, bestY - 1, bwPx, bhPx, scratch);
      const uScore = scoreScratchAgainstGallery(scratch, gallery, negativeBank).combinedScore;
      sampleCandidateIntoScratch(frame, bestX, bestY + 1, bwPx, bhPx, scratch);
      const dScore = scoreScratchAgainstGallery(scratch, gallery, negativeBank).combinedScore;
      const denomY = uScore - 2 * cScore + dScore;
      if (denomY < -1e-4) {
        subY = bestY + clamp((0.5 * (uScore - dScore)) / denomY, -0.5, 0.5);
      }
    }
  }

  const confidence = clamp(bestMatch.combinedScore, 0, 1);
  const peakMargin = Math.max(0, confidence - secondBestDistant);

  // Increment hitCount on frequently encountered impostors so they are protected from eviction
  let updatedNegatives = negativeBank;
  if (bestMatch.matchedNegativeIndex >= 0 && bestMatch.impostorSim >= 0.64) {
    const mIdx = bestMatch.matchedNegativeIndex;
    updatedNegatives = negativeBank.map((neg, idx) =>
      idx === mIdx ? { ...neg, hitCount: neg.hitCount + 1 } : neg
    );
  }

  // 5. Conservative Foreground-Dominant Adaptive Multi-Scale Refinement (minScale..2.40x)
  // Clamped >= 0.65x so the box never collapses into a tiny generic patch
  let adaptedW = prev.box.w;
  let adaptedH = prev.box.h;
  let depthTrend: DepthTrend = prev.depthTrend;

  if (!isRecovering && confidence >= 0.70 && peakMargin >= 0.05) {
    const centerPxX = subX + bwPx * 0.5;
    const centerPxY = subY + bhPx * 0.5;
    const refSig = gallery[bestMatch.bestViewIndex]?.signature ?? gallery[0].signature;

    const baseCtxScore = scoreScaleContext(frame, subX, subY, bwPx, bhPx, refSig);
    const baseRingScore = scoreRingContrast(frame, subX, subY, bwPx, bhPx, refSig);
    let bestFactorW = 1.0;
    let bestFactorH = 1.0;
    let bestScaleScore =
      0.36 * bestMatch.combinedScore + 0.34 * baseRingScore + 0.30 * baseCtxScore;

    const scaleCandidates: Array<[number, number]> =
      stepCount % 3 === 0
        ? [
            [0.93, 0.93],
            [1.07, 1.07],
            [0.95, 1.0],
            [1.05, 1.0],
          ]
        : [
            [0.93, 0.93],
            [1.07, 1.07],
          ];

    for (const [fw, fh] of scaleCandidates) {
      const candW = prev.box.w * fw;
      const candH = prev.box.h * fh;
      const ratioW = candW / Math.max(0.02, prev.anchorSize.w);
      const ratioH = candH / Math.max(0.02, prev.anchorSize.h);
      const aspectShift = ratioW / Math.max(0.05, ratioH);
      if (
        ratioW < minScale ||
        ratioW > 2.4 ||
        ratioH < minScale ||
        ratioH > 2.4 ||
        aspectShift < 0.65 ||
        aspectShift > 1.55
      ) {
        continue;
      }

      const cBw = candW * frame.width;
      const cBh = candH * frame.height;
      const cX = centerPxX - cBw * 0.5;
      const cY = centerPxY - cBh * 0.5;
      if (
        cBw < 6 ||
        cBh < 6 ||
        cX < 0 ||
        cY < 0 ||
        cX + cBw > frame.width ||
        cY + cBh > frame.height
      ) {
        continue;
      }

      sampleCandidateIntoScratch(frame, cX, cY, cBw, cBh, scratch);
      const sMatch = scoreScratchAgainstGallery(scratch, gallery, updatedNegatives);
      const ctxScore = scoreScaleContext(frame, cX, cY, cBw, cBh, refSig);
      const ringScore = scoreRingContrast(frame, cX, cY, cBw, cBh, refSig);
      const combinedScale =
        0.36 * sMatch.combinedScore + 0.34 * ringScore + 0.30 * ctxScore;

      if (combinedScale > bestScaleScore + 0.006) {
        bestScaleScore = combinedScale;
        bestFactorW = fw;
        bestFactorH = fh;
      }
    }

    if (bestFactorW !== 1.0 || bestFactorH !== 1.0) {
      const targetW = clamp(
        prev.box.w * bestFactorW,
        Math.max(0.03, prev.anchorSize.w * minScale),
        Math.min(0.68, prev.anchorSize.w * 2.4)
      );
      const targetH = clamp(
        prev.box.h * bestFactorH,
        Math.max(0.035, prev.anchorSize.h * minScale),
        Math.min(0.68, prev.anchorSize.h * 2.4)
      );
      adaptedW = prev.box.w + (targetW - prev.box.w) * 0.33;
      adaptedH = prev.box.h + (targetH - prev.box.h) * 0.33;
    }

    const areaDelta =
      (adaptedW * adaptedH - prev.box.w * prev.box.h) /
      Math.max(1e-5, prev.box.w * prev.box.h);
    if (areaDelta > 0.01) {
      depthTrend = "approaching";
    } else if (areaDelta < -0.01) {
      depthTrend = "receding";
    } else if (stepCount % 6 === 0) {
      depthTrend = "steady";
    }
  } else {
    depthTrend = "steady";
  }

  const scaleRatio = Number(
    Math.sqrt(
      (adaptedW * adaptedH) /
        Math.max(1e-4, prev.anchorSize.w * prev.anchorSize.h)
    ).toFixed(2)
  );

  // 6. Relative-Margin Anti-Impostor Identity Gate (v8.1: Immune to Shared 3D Background!)
  const jumpDistPx = Math.hypot(subX - predX, subY - predY);
  const largeJump = !isRecovering && jumpDistPx > Math.max(bwPx, bhPx) * 1.45;
  const relMargin = bestMatch.rawPositiveScore - bestMatch.impostorSim;

  // True subject clearly beats impostor -> NEVER hard-block due to shared 3D floor/sky!
  const trueClearlyWins = bestMatch.rawPositiveScore >= 0.78 && relMargin >= 0.12;
  const trueClearlyWinsReId = bestMatch.rawPositiveScore >= 0.80 && relMargin >= 0.14;

  const blockedByNegativeLocked =
    !inCorrectionGrace &&
    !trueClearlyWins &&
    ((bestMatch.impostorSim >= 0.66 && relMargin < 0.10) ||
      (bestMatch.impostorSim >= 0.84 && relMargin < 0.16));

  const blockedByNegativeReId =
    !trueClearlyWinsReId &&
    ((bestMatch.impostorSim >= 0.62 && relMargin < 0.14) ||
      (bestMatch.impostorSim >= 0.80 && relMargin < 0.20));

  const isNormalPass =
    !isRecovering &&
    !blockedByNegativeLocked &&
    (inCorrectionGrace
      ? bestMatch.rawPositiveScore >= 0.42
      : confidence >= (largeJump ? 0.74 : 0.56) &&
        bestMatch.bestHistSim >= (largeJump ? 0.62 : 0.50) &&
        bestMatch.anchorHistSim >= (largeJump ? 0.56 : 0.45));

  const isStrictReacquirePass =
    isRecovering &&
    bestObjective > 0 &&
    !blockedByNegativeReId &&
    confidence >= 0.66 &&
    (peakMargin >= 0.025 || confidence >= 0.76) &&
    bestMatch.bestHistSim >= 0.58 &&
    bestMatch.anchorHistSim >= 0.52;

  if (isStrictReacquirePass) {
    const candBox: NormalizedBox = {
      x: clamp(subX / frame.width, 0, 1 - prev.box.w),
      y: clamp(subY / frame.height, 0, 1 - prev.box.h),
      w: prev.box.w,
      h: prev.box.h,
    };

    const prevPending = prev.pendingReacquireBox;
    const consistentWithPending =
      prevPending !== null &&
      Math.hypot(candBox.x - prevPending.x, candBox.y - prevPending.y) < 0.14;

    const nextStreak = consistentWithPending ? prev.reacquireStreak + 1 : 1;

    if (nextStreak < 2) {
      return {
        ...prev,
        negativeBank: updatedNegatives,
        exclusionZones: activeZones,
        stepCount,
        reacquireStreak: nextStreak,
        pendingReacquireBox: candBox,
        confidence,
        peakMargin,
        lostSeconds: prev.lostSeconds + dt,
        correctionGraceSec: 0,
      };
    }

    const measCx = candBox.x + candBox.w * 0.5;
    const measCy = candBox.y + candBox.h * 0.5;
    const matchedView = gallery[bestMatch.bestViewIndex] ?? gallery[0];

    const updatedBank = gallery.map((v, idx) =>
      idx === bestMatch.bestViewIndex
        ? { ...v, matchCount: v.matchCount + 1 }
        : v
    );

    return {
      ...prev,
      status: "locked",
      box: candBox,
      kalman: { x: measCx, y: measCy, vx: 0, vy: 0 },
      signature: matchedView.signature,
      memoryBank: updatedBank,
      negativeBank: updatedNegatives,
      exclusionZones: activeZones,
      activeViewId: matchedView.id,
      activePoseLabel: matchedView.poseLabel,
      stepCount,
      reacquireStreak: 0,
      pendingReacquireBox: null,
      confidence,
      peakMargin,
      scaleRatio,
      lostSeconds: 0,
      correctionGraceSec: 0,
      trail: [{ x: measCx, y: measCy }],
    };
  }

  if (isNormalPass) {
    const measCx = (subX + bwPx * 0.5) / frame.width;
    const measCy = (subY + bhPx * 0.5) / frame.height;

    // Innovation-gated responsive Kalman update with instant direction-reversal damping
    const dispX = measCx - prev.kalman.x;
    const dispY = measCy - prev.kalman.y;
    const velDot = dispX * predVx + dispY * predVy;
    const reversing = velDot < -0.00015;

    const effectivePredCx = reversing
      ? prev.kalman.x + predVx * dt * 0.2
      : predCx;
    const effectivePredCy = reversing
      ? prev.kalman.y + predVy * dt * 0.2
      : predCy;

    const posGain = clamp(
      (reversing ? 0.72 : 0.55) + confidence * 0.36,
      0.56,
      0.92
    );
    const velGain = clamp(0.26 + confidence * 0.28, 0.24, 0.52);

    const nextCx = clamp(
      effectivePredCx + posGain * (measCx - effectivePredCx),
      adaptedW * 0.5,
      1 - adaptedW * 0.5
    );
    const nextCy = clamp(
      effectivePredCy + posGain * (measCy - effectivePredCy),
      adaptedH * 0.5,
      1 - adaptedH * 0.5
    );
    const instVx = (nextCx - prev.kalman.x) / dt;
    const instVy = (nextCy - prev.kalman.y) / dt;

    const baseVx = reversing ? predVx * 0.25 : predVx;
    const baseVy = reversing ? predVy * 0.25 : predVy;
    const nextVx = clamp(baseVx + velGain * (instVx - baseVx), -1.8, 1.8);
    const nextVy = clamp(baseVy + velGain * (instVy - baseVy), -1.8, 1.8);

    const nextBox: NormalizedBox = {
      x: clamp(nextCx - adaptedW * 0.5, 0, 1 - adaptedW),
      y: clamp(nextCy - adaptedH * 0.5, 0, 1 - adaptedH),
      w: adaptedW,
      h: adaptedH,
    };

    const speed = Math.hypot(nextVx, nextVy);
    const currentHeading = speed > 0.045 ? Math.atan2(nextVy, nextVx) : null;
    const nextBaseHeading =
      prev.baseHeadingRad !== null ? prev.baseHeadingRad : currentHeading;

    let nextBank = gallery.map((v, idx) =>
      idx === bestMatch.bestViewIndex
        ? { ...v, matchCount: v.matchCount + 1 }
        : v
    );
    let activeView = nextBank[bestMatch.bestViewIndex] ?? nextBank[0];

    // 7. Event-Driven Zero-Duplicate Multi-View Learning (16 views: motion/heading + scale/distance + pose novelty)
    let nextLastLearnedStep = prev.lastLearnedStep;
    let nextLastLearnedPos = prev.lastLearnedPos;

    const movedSinceLastLearn = prev.lastLearnedPos
      ? Math.hypot(
          nextCx - prev.lastLearnedPos.x,
          nextCy - prev.lastLearnedPos.y
        )
      : 1;

    const canLearnNow =
      confidence >= (peakMargin >= 0.14 ? 0.64 : 0.76) &&
      bestMatch.anchorHistSim >= 0.62 &&
      peakMargin >= 0.06 &&
      bestMatch.impostorSim < 0.68 &&
      stepCount - prev.lastLearnedStep >= 16;

    if (canLearnNow) {
      const headingIsNovel =
        currentHeading !== null &&
        movedSinceLastLearn >= 0.02 &&
        nextBank.every(
          (v) =>
            v.headingRad === null ||
            angularDistance(v.headingRad, currentHeading) >= (35 * Math.PI) / 180
        );

      const scaleIsNovel = nextBank.every(
        (v) =>
          Math.abs(scaleRatio - (v.scaleRatio || 1)) /
            Math.max(0.35, v.scaleRatio || 1) >=
          0.2
      );

      // Pose/shape novelty: genuinely different silhouette/appearance, NEVER a duplicate of an existing view
      const poseIsNovel =
        bestMatch.bestVisualSim < 0.83 &&
        (speed > 0.025 || movedSinceLastLearn >= 0.015 || bestMatch.bestVisualSim < 0.75);

      const notADuplicate = bestMatch.bestVisualSim < 0.88 || scaleIsNovel;

      if (notADuplicate && (headingIsNovel || scaleIsNovel || poseIsNovel)) {
        const freshSig = extractSignature(frame, nextBox);
        const previewRgb = extractPreviewSwatch(frame, nextBox);
        const basePose = scaleIsNovel && !headingIsNovel
          ? scaleRatio > 1.15
            ? `Vicino ${scaleRatio.toFixed(1)}x`
            : scaleRatio < 0.85
              ? `Lontano ${scaleRatio.toFixed(1)}x`
              : inferPoseLabel(nextBaseHeading, currentHeading, nextBank.length)
          : inferPoseLabel(nextBaseHeading, currentHeading, nextBank.length);

        const learnedView: AppearanceView = {
          id: `view-${stepCount}-${Math.round(confidence * 100)}`,
          poseLabel: basePose,
          isAnchor: false,
          isUserReference: false,
          signature: freshSig,
          headingRad: currentHeading,
          scaleRatio,
          matchCount: 1,
          learnedAtStep: stepCount,
          previewRgb,
          previewSize: PREVIEW_SIZE,
        };
        nextBank = insertIntoMemoryBank(nextBank, learnedView, !scaleIsNovel);
        activeView = learnedView;
        nextLastLearnedStep = stepCount;
        nextLastLearnedPos = { x: nextCx, y: nextCy };
      }
    }

    const nextTrail = [...prev.trail, { x: nextCx, y: nextCy }];
    if (nextTrail.length > 48) {
      nextTrail.shift();
    }

    return {
      ...prev,
      status: "locked",
      box: nextBox,
      kalman: { x: nextCx, y: nextCy, vx: nextVx, vy: nextVy },
      signature: activeView.signature,
      memoryBank: nextBank,
      negativeBank: updatedNegatives,
      exclusionZones: activeZones,
      activeViewId: activeView.id,
      activePoseLabel: activeView.poseLabel,
      baseHeadingRad: nextBaseHeading,
      stepCount,
      lastLearnedStep: nextLastLearnedStep,
      lastLearnedPos: nextLastLearnedPos,
      reacquireStreak: 0,
      pendingReacquireBox: null,
      confidence,
      peakMargin,
      scaleRatio,
      depthTrend,
      lostSeconds: 0,
      correctionGraceSec: nextGraceSec,
      trail: nextTrail,
    };
  }

  // Occluded or out of sight: coast briefly then enter full-frame Global Re-ID without jumping onto impostors
  const nextLostSeconds = prev.lostSeconds + dt;
  const nextStatus: TrackerStatus = nextLostSeconds > 1.5 ? "lost" : "searching";

  const coastBox: NormalizedBox = {
    x: clamp(predCx - prev.box.w * 0.5, 0, 1 - prev.box.w),
    y: clamp(predCy - prev.box.h * 0.5, 0, 1 - prev.box.h),
    w: prev.box.w,
    h: prev.box.h,
  };

  return {
    ...prev,
    status: nextStatus,
    box: nextStatus === "searching" ? coastBox : prev.box,
    kalman: {
      x: nextStatus === "searching" ? predCx : prev.kalman.x,
      y: nextStatus === "searching" ? predCy : prev.kalman.y,
      vx: nextStatus === "searching" ? predVx : 0,
      vy: nextStatus === "searching" ? predVy : 0,
    },
    negativeBank: updatedNegatives,
    exclusionZones: activeZones,
    stepCount,
    reacquireStreak: 0,
    pendingReacquireBox: null,
    confidence,
    peakMargin,
    scaleRatio,
    lostSeconds: nextLostSeconds,
    correctionGraceSec: 0,
  };
}

/**
 * Samples RGB, zero-mean luminance (ZNCC), directional edge gradient (Gx, Gy),
 * and 24-bin histogram into reusable scratch typed arrays.
 */
function sampleCandidateIntoScratch(
  frame: FrameBuffer,
  bx: number,
  by: number,
  bw: number,
  bh: number,
  out: ScratchBuffers
) {
  out.hist.fill(0);
  const data = frame.data;
  const fw = frame.width;
  const fh = frame.height;
  const outR = out.r;
  const outG = out.g;
  const outB = out.b;
  const outLuma = out.luma;
  const outHist = out.hist;

  let weightedLumaMean = 0;

  for (let py = 0; py < PATCH_SIZE; py++) {
    const sy = Math.min(
      fh - 1,
      Math.max(0, Math.floor(by + ((py + 0.5) / PATCH_SIZE) * bh))
    );
    const rowOff = sy * fw;
    for (let px = 0; px < PATCH_SIZE; px++) {
      const sx = Math.min(
        fw - 1,
        Math.max(0, Math.floor(bx + ((px + 0.5) / PATCH_SIZE) * bw))
      );
      const off = (rowOff + sx) * 4;
      const r = data[off];
      const g = data[off + 1];
      const b = data[off + 2];
      const idx = py * PATCH_SIZE + px;
      const w = GAUSSIAN_WEIGHTS[idx];

      outR[idx] = r;
      outG[idx] = g;
      outB[idx] = b;
      const l = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      outLuma[idx] = l;
      weightedLumaMean += l * w;

      const bin = rgbToHistBin(r, g, b);
      outHist[bin] += w;
    }
  }

  // Zero-mean luminance vector + norm for illumination-invariant ZNCC
  let lumaNormSq = 0;
  const outLumaC = out.lumaCentered;
  for (let i = 0; i < PATCH_LEN; i++) {
    const lc = outLuma[i] - weightedLumaMean;
    outLumaC[i] = lc;
    lumaNormSq += lc * lc * GAUSSIAN_WEIGHTS[i];
  }
  out.lumaNorm = Math.sqrt(lumaNormSq);

  // Directional gradients (Gx, Gy) + norm
  let gradNormSq = 0;
  const outGx = out.gradX;
  const outGy = out.gradY;
  for (let py = 0; py < PATCH_SIZE; py++) {
    const row = py * PATCH_SIZE;
    const upRow = Math.max(0, py - 1) * PATCH_SIZE;
    const downRow = Math.min(PATCH_SIZE - 1, py + 1) * PATCH_SIZE;
    for (let px = 0; px < PATCH_SIZE; px++) {
      const idx = row + px;
      const gx =
        outLuma[row + Math.min(PATCH_SIZE - 1, px + 1)] -
        outLuma[row + Math.max(0, px - 1)];
      const gy = outLuma[downRow + px] - outLuma[upRow + px];
      outGx[idx] = gx;
      outGy[idx] = gy;
      gradNormSq += (gx * gx + gy * gy) * GAUSSIAN_WEIGHTS[idx];
    }
  }
  out.gradNorm = Math.sqrt(gradNormSq);
}

function computePooled4x4RgbSim(
  rA: Float32Array,
  gA: Float32Array,
  bA: Float32Array,
  rB: Float32Array,
  gB: Float32Array,
  bB: Float32Array
): number {
  // Pool 12x12 patch into 4x4 coarse blocks (3x3 pixels each) for strong shift & micro-rotation tolerance
  let diffSum = 0;
  for (let by = 0; by < 4; by++) {
    const y0 = by * 3;
    for (let bx = 0; bx < 4; bx++) {
      const x0 = bx * 3;
      let ra = 0, ga = 0, ba = 0, rb = 0, gb = 0, bb = 0;
      for (let dy = 0; dy < 3; dy++) {
        const row = (y0 + dy) * PATCH_SIZE + x0;
        for (let dx = 0; dx < 3; dx++) {
          const i = row + dx;
          ra += rA[i]; ga += gA[i]; ba += bA[i];
          rb += rB[i]; gb += gB[i]; bb += bB[i];
        }
      }
      diffSum +=
        (Math.abs(ra - rb) + Math.abs(ga - gb) + Math.abs(ba - bb)) / (9 * 765);
    }
  }
  return Math.max(0, 1 - (diffSum / 16) * 2.15);
}

/**
 * Compares the sampled candidate against every view in the Multi-View Appearance Memory Bank
 * using ZNCC (illumination-invariant) + RGB + Directional Gradients + Foreground-Discriminative Histogram,
 * and evaluates shift-tolerant Hard-Negative impostor similarity + relative margin suppression.
 */
function scoreScratchAgainstGallery(
  cand: ScratchBuffers,
  gallery: AppearanceView[],
  negativeBank: NegativeEntry[] = []
): GalleryMatchResult {
  let bestCombined = -1;
  let bestIdx = 0;
  let bestVisualSim = 0;
  let bestHistSim = 0;
  let anchorHistSim = 0;

  const candR = cand.r;
  const candG = cand.g;
  const candB = cand.b;
  const candLC = cand.lumaCentered;
  const candGx = cand.gradX;
  const candGy = cand.gradY;
  const candHist = cand.hist;

  let candMeanR = 0;
  let candMeanG = 0;
  let candMeanB = 0;
  for (let i = 0; i < PATCH_LEN; i++) {
    const w = GAUSSIAN_WEIGHTS[i];
    candMeanR += candR[i] * w;
    candMeanG += candG[i] * w;
    candMeanB += candB[i] * w;
  }

  for (let v = 0; v < gallery.length; v++) {
    const sig = gallery[v].signature;

    // 1. Standard Bhattacharyya + Discriminative Weighted Histogram Similarity
    let rawHistSim = 0;
    let discHistNum = 0;
    let discHistDenP = 0;
    let discHistDenQ = 0;
    for (let b = 0; b < HIST_BINS; b++) {
      const p = sig.histogram[b];
      const q = candHist[b];
      const dw = sig.discWeights[b];
      if (p > 0 && q > 0) {
        const root = Math.sqrt(p * q);
        rawHistSim += root;
        discHistNum += root * dw;
      }
      discHistDenP += p * dw;
      discHistDenQ += q * dw;
    }
    const discHistSim =
      discHistDenP > 1e-6 && discHistDenQ > 1e-6
        ? clamp(discHistNum / Math.sqrt(discHistDenP * discHistDenQ), 0, 1)
        : rawHistSim;

    const viewHistSim = 0.55 * rawHistSim + 0.45 * discHistSim;
    // Both the Anchor (slot 0) AND user-uploaded/corrected references act as trusted identity anchors!
    if (v === 0 || gallery[v].isUserReference) {
      anchorHistSim = Math.max(anchorHistSim, viewHistSim);
    }

    // 2. ZNCC (lighting-invariant structure) + RGB fidelity + Directional Gradient cosine
    let znccDot = 0;
    let gradDot = 0;
    let rgbDiff = 0;

    for (let i = 0; i < PATCH_LEN; i++) {
      const w = GAUSSIAN_WEIGHTS[i];
      znccDot += candLC[i] * sig.lumaCentered[i] * w;
      gradDot += (candGx[i] * sig.gradX[i] + candGy[i] * sig.gradY[i]) * w;
      rgbDiff +=
        ((Math.abs(candR[i] - sig.patchR[i]) +
          Math.abs(candG[i] - sig.patchG[i]) +
          Math.abs(candB[i] - sig.patchB[i])) /
          (3 * 255)) *
        w;
    }

    const rgbSim = Math.max(0, 1 - rgbDiff * 2.25);

    let znccSim: number;
    if (sig.lumaNorm > 0.015 && cand.lumaNorm > 0.015) {
      const corr = znccDot / (sig.lumaNorm * cand.lumaNorm);
      znccSim = clamp((corr + 1) * 0.5, 0, 1);
    } else {
      znccSim = rgbSim;
    }

    let gradSim: number;
    if (sig.gradNorm > 0.015 && cand.gradNorm > 0.015) {
      const gCorr = gradDot / (sig.gradNorm * cand.gradNorm);
      gradSim = clamp((gCorr + 1) * 0.5, 0, 1);
    } else {
      gradSim = rgbSim;
    }

    const visualSim = 0.42 * znccSim + 0.34 * rgbSim + 0.24 * gradSim;
    const combined =
      0.27 * znccSim +
      0.23 * rgbSim +
      0.34 * discHistSim +
      0.16 * gradSim;

    if (combined > bestCombined) {
      bestCombined = combined;
      bestIdx = v;
      bestVisualSim = visualSim;
      bestHistSim = 0.5 * rawHistSim + 0.5 * discHistSim;
    }
  }

  const rawPositiveScore = Math.max(0, bestCombined);

  // 3. Shift-Tolerant Hard-Negative Impostor Suppression (48-slot frequency-protected blacklist)
  let impostorSim = 0;
  let matchedNegativeIndex = -1;
  for (let n = 0; n < negativeBank.length; n++) {
    const neg = negativeBank[n].signature;
    let nHist = 0;
    for (let b = 0; b < HIST_BINS; b++) {
      const p = neg.histogram[b];
      const q = candHist[b];
      if (p > 0 && q > 0) nHist += Math.sqrt(p * q);
    }
    let nZncc = 0;
    let nRgb = 0;
    for (let i = 0; i < PATCH_LEN; i++) {
      const w = GAUSSIAN_WEIGHTS[i];
      nZncc += candLC[i] * neg.lumaCentered[i] * w;
      nRgb +=
        ((Math.abs(candR[i] - neg.patchR[i]) +
          Math.abs(candG[i] - neg.patchG[i]) +
          Math.abs(candB[i] - neg.patchB[i])) /
          (3 * 255)) *
        w;
    }
    const nRgbSim = Math.max(0, 1 - nRgb * 2.25);
    const nZSim =
      neg.lumaNorm > 0.015 && cand.lumaNorm > 0.015
        ? clamp((nZncc / (neg.lumaNorm * cand.lumaNorm) + 1) * 0.5, 0, 1)
        : nRgbSim;
    const spatialSim = 0.38 * nHist + 0.34 * nRgbSim + 0.28 * nZSim;

    // Shift-tolerant score (4x4 pooled RGB + 24-bin histogram + mean color) catches shifted/rotated impostors!
    const pooledSim = computePooled4x4RgbSim(
      candR,
      candG,
      candB,
      neg.patchR,
      neg.patchG,
      neg.patchB
    );
    const meanSim = Math.max(
      0,
      1 -
        ((Math.abs(candMeanR - neg.meanR) +
          Math.abs(candMeanG - neg.meanG) +
          Math.abs(candMeanB - neg.meanB)) /
          765) *
          2.1
    );
    const shiftTolerantSim = 0.50 * nHist + 0.30 * pooledSim + 0.20 * meanSim;
    const nSim = Math.max(spatialSim, shiftTolerantSim * 0.96);

    if (nSim > impostorSim) {
      impostorSim = nSim;
      matchedNegativeIndex = n;
    }
  }

  // v8.1 Relative-Only Anti-Impostor Suppression:
  // If the candidate matches the true subject clearly better than any impostor
  // (rawPositiveScore >= 0.78 && relMargin >= 0.12), apply ZERO penalty so shared
  // 3D arena backgrounds (floor/sky/walls) never sabotage the true subject!
  const relMarginScore = rawPositiveScore - impostorSim;
  if (impostorSim > 0.62 && !(rawPositiveScore >= 0.78 && relMarginScore >= 0.12)) {
    const closeness = clamp(1 - Math.max(0, relMarginScore) / 0.18, 0.25, 1.0);
    const basePen = Math.pow((impostorSim - 0.62) / 0.38, 1.2) * 0.48 * closeness;
    const marginPen =
      relMarginScore < 0.12 ? (0.12 - relMarginScore) * 0.85 : 0;
    bestCombined = Math.max(0, bestCombined - basePen - marginPen);
  }

  return {
    combinedScore: bestCombined,
    rawPositiveScore,
    bestViewIndex: bestIdx,
    bestVisualSim,
    bestHistSim,
    anchorHistSim,
    impostorSim,
    matchedNegativeIndex,
  };
}

export function compareNegativeMatch(
  a: TargetSignature,
  b: TargetSignature
): number {
  let histSim = 0;
  for (let k = 0; k < HIST_BINS; k++) {
    if (a.histogram[k] > 0 && b.histogram[k] > 0) {
      histSim += Math.sqrt(a.histogram[k] * b.histogram[k]);
    }
  }
  const aligned = compareTwoSignatures(a, b);
  const pooled = computePooled4x4RgbSim(
    a.patchR,
    a.patchG,
    a.patchB,
    b.patchR,
    b.patchG,
    b.patchB
  );
  const meanSim = Math.max(
    0,
    1 -
      ((Math.abs(a.meanR - b.meanR) +
        Math.abs(a.meanG - b.meanG) +
        Math.abs(a.meanB - b.meanB)) /
        765) *
        2.1
  );
  const shiftTol = 0.50 * histSim + 0.30 * pooled + 0.20 * meanSim;
  return Math.max(aligned, shiftTol * 0.96);
}

function compareTwoSignatures(a: TargetSignature, b: TargetSignature): number {
  let histSim = 0;
  for (let k = 0; k < HIST_BINS; k++) {
    if (a.histogram[k] > 0 && b.histogram[k] > 0) {
      histSim += Math.sqrt(a.histogram[k] * b.histogram[k]);
    }
  }
  let rgbDiff = 0;
  let znccDot = 0;
  for (let i = 0; i < PATCH_LEN; i++) {
    const w = GAUSSIAN_WEIGHTS[i];
    znccDot += a.lumaCentered[i] * b.lumaCentered[i] * w;
    rgbDiff +=
      ((Math.abs(a.patchR[i] - b.patchR[i]) +
        Math.abs(a.patchG[i] - b.patchG[i]) +
        Math.abs(a.patchB[i] - b.patchB[i])) /
        (3 * 255)) *
      w;
  }
  const rgbSim = Math.max(0, 1 - rgbDiff * 2.25);
  const zSim =
    a.lumaNorm > 0.015 && b.lumaNorm > 0.015
      ? clamp((znccDot / (a.lumaNorm * b.lumaNorm) + 1) * 0.5, 0, 1)
      : rgbSim;
  return 0.4 * histSim + 0.35 * rgbSim + 0.25 * zSim;
}

/**
 * Inserts a newly learned aspect into the memory bank while ALWAYS keeping Anchor (index 0).
 * When replaceSamePose is true (automatic learning), refreshes an existing non-anchor slot
 * for the same pose label instead of accumulating duplicate pose cards.
 */
function insertIntoMemoryBank(
  bank: AppearanceView[],
  view: AppearanceView,
  replaceSamePose = true
): AppearanceView[] {
  if (replaceSamePose && !view.isUserReference) {
    const existingIdx = bank.findIndex(
      (v, idx) =>
        idx > 0 &&
        !v.isAnchor &&
        !v.isUserReference &&
        v.poseLabel === view.poseLabel &&
        Math.abs((v.scaleRatio || 1) - (view.scaleRatio || 1)) < 0.22
    );
    if (existingIdx !== -1) {
      const next = [...bank];
      next[existingIdx] = {
        ...view,
        matchCount: bank[existingIdx].matchCount + 1,
      };
      return next;
    }
  }

  if (bank.length < MAX_MEMORY_VIEWS) {
    return [...bank, view];
  }

  // Smart LRU eviction: never evict Anchor (slot 0) or User Reference Photos if auto-learned slots exist
  let evictIdx = -1;
  let minScore = Infinity;
  for (let i = 0; i < bank.length; i++) {
    const v = bank[i];
    if (v.isAnchor || v.isUserReference) continue;
    const score = v.matchCount * 1000 + v.learnedAtStep;
    if (score < minScore) {
      minScore = score;
      evictIdx = i;
    }
  }
  if (evictIdx === -1) {
    // Only if every non-anchor slot is a user reference photo, replace oldest non-anchor photo
    evictIdx = bank.findIndex((v) => !v.isAnchor);
    if (evictIdx === -1) return bank;
  }
  const next = [...bank];
  next[evictIdx] = view;
  return next;
}

/**
 * Classifies a learned orientation label relative to initial travel heading
 * across 8 directional sectors (Fronte, 3/4 Dx/Sx, Lato Dx/Sx, Retro Dx/Sx, Retro).
 */
function inferPoseLabel(
  baseHeading: number | null,
  heading: number | null,
  index: number
): string {
  if (baseHeading === null || heading === null) {
    const fallback = [
      "Iniziale",
      "Fronte",
      "3/4 Dx",
      "3/4 Sx",
      "Lato Dx",
      "Lato Sx",
      "Retro Dx",
      "Retro",
    ];
    return fallback[index % fallback.length];
  }

  let delta = ((heading - baseHeading) * 180) / Math.PI;
  while (delta > 180) delta -= 360;
  while (delta < -180) delta += 360;
  const absDeg = Math.abs(delta);

  if (absDeg <= 25) return "Fronte";
  if (absDeg >= 150) return "Retro";
  if (absDeg <= 65) return delta > 0 ? "3/4 Dx" : "3/4 Sx";
  if (absDeg <= 115) return delta > 0 ? "Lato Dx" : "Lato Sx";
  return delta > 0 ? "Retro Dx" : "Retro Sx";
}

function angularDistance(a: number, b: number): number {
  let diff = Math.abs(a - b) % (Math.PI * 2);
  if (diff > Math.PI) diff = Math.PI * 2 - diff;
  return diff;
}

function rgbToHistBin(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const sat = max === 0 ? 0 : delta / max;

  if (sat < 0.2 || delta < 22) {
    const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return 18 + Math.min(5, Math.floor(luma * 6));
  }

  let hue = 0;
  if (max === r) {
    hue = ((g - b) / delta) % 6;
  } else if (max === g) {
    hue = (b - r) / delta + 2;
  } else {
    hue = (r - g) / delta + 4;
  }
  hue *= 60;
  if (hue < 0) hue += 360;

  return Math.min(17, Math.floor((hue / 360) * 18));
}
