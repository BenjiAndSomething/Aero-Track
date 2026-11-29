import React, {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  Camera,
  Crosshair,
  Film,
  Maximize2,
  Monitor,
  MonitorOff,
  Pause,
  Play,
  RotateCcw,
  SplitSquareHorizontal,
  Unlock,
  Upload,
} from "lucide-react";
import {
  clamp,
  createInitialGimbalState,
  getViewportRect,
  sensorBoxToViewport,
  sensorToViewport,
  stepGimbal,
  viewportToSensor,
  type GimbalConfig,
  type GimbalState,
  type NormalizedBox,
} from "../engine/gimbalPhysics";
import {
  addReferenceViewToTracker,
  applyUserCorrection,
  blacklistCurrentTarget,
  clearNegativeBank,
  createIdleTracker,
  createReferenceViewFromFrame,
  fitBoxAroundPoint,
  initTrackerOnBox,
  memorizeCurrentView,
  removeNegativeFromTracker,
  removeReferenceViewFromTracker,
  resetLearnedViews,
  startSearchFromReferences,
  stepTracker,
  type FrameBuffer,
  type TrackerState,
} from "../engine/trackerCore";
import {
  DEMO_SCENES,
  getSceneActors,
  renderDemoScene,
  type DemoSceneId,
} from "../engine/demoScenes";
import type {
  AiDetectedTarget,
  InputSource,
  LiveTrackFrame,
  TelemetrySnapshot,
} from "../types/tracking";
import {
  resolveTrackingBoxVisualState,
  type TrackingBoxVisualState,
} from "../engine/trackingLog";

import type { TrackerKnowledgeSnapshot } from "../engine/profileStore";

export interface GimbalViewportHandle {
  captureSensorFrameBase64: () => string | null;
  lockSensorBox: (box: NormalizedBox, label?: string) => void;
  unlockTarget: () => void;
  resetCamera: () => void;
  memorizeView: (customPose?: string) => boolean;
  resetMemory: () => void;
  blacklistCurrent: () => boolean;
  removeNegative: (negativeId: string) => void;
  clearNegatives: () => void;
  addReferencePhotos: (files: FileList | File[]) => Promise<number>;
  removeReferenceView: (viewId: string) => void;
  searchByReferences: () => boolean;
  exportTrackerKnowledge: () => TrackerKnowledgeSnapshot;
  loadTrackerKnowledge: (knowledge: TrackerKnowledgeSnapshot | null) => void;
  startRecording: () => boolean;
  stopRecording: () => void;
}

interface GimbalViewportProps {
  source: InputSource;
  scene: DemoSceneId;
  onSceneChange: (scene: DemoSceneId) => void;
  gimbalConfig: GimbalConfig;
  magneticCursor: boolean;
  showThirdsGrid: boolean;
  showPipRadar: boolean;
  onTogglePipRadar: () => void;
  correctionMode?: boolean;
  onCorrectionApplied?: (negativeCount: number, correctionCount: number) => void;
  aiTargets: AiDetectedTarget[];
  externalAlert?: {
    bridgeError?: boolean;
    userOverride?: boolean;
    pausedByF8?: boolean;
  };
  onTelemetry: (snapshot: TelemetrySnapshot) => void;
  onLiveFrame?: (frame: LiveTrackFrame) => void;
  onRecordingChange: (recording: boolean) => void;
  onRecordingReady: (url: string, filename: string) => void;
}

const SENSOR_W = 1280;
const SENSOR_H = 720;
const ANALYSIS_W = 320;
const ANALYSIS_H = 180;

interface DragSelection {
  startX: number; // viewport [0..1]
  startY: number;
  currX: number;
  currY: number;
  active: boolean;
}

export const GimbalViewport = forwardRef<
  GimbalViewportHandle,
  GimbalViewportProps
>(function GimbalViewport(
  {
    source,
    scene,
    onSceneChange,
    gimbalConfig,
    magneticCursor,
    showThirdsGrid,
    showPipRadar,
    onTogglePipRadar,
    correctionMode = false,
    onCorrectionApplied,
    aiTargets,
    externalAlert,
    onTelemetry,
    onLiveFrame,
    onRecordingChange,
    onRecordingReady,
  },
  ref
) {
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sensorCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const analysisCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Mutable simulation & tracker refs (never trigger 60Hz React re-renders)
  const trackerRef = useRef<TrackerState>(createIdleTracker());
  const gimbalRef = useRef<GimbalState>(createInitialGimbalState(1.0));
  const simTimeRef = useRef<number>(0);
  // Active normalized content region inside the 16:9 sensor canvas (exact mapping for non-16:9 screen windows)
  const contentRectRef = useRef<{ x: number; y: number; w: number; h: number }>({
    x: 0,
    y: 0,
    w: 1,
    h: 1,
  });
  const dragRef = useRef<DragSelection>({
    startX: 0,
    startY: 0,
    currX: 0,
    currY: 0,
    active: false,
  });
  const hoverPointerRef = useRef<{ x: number; y: number; inside: boolean }>({
    x: 0.5,
    y: 0.5,
    inside: false,
  });
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);

  // Latest props stored in refs so RAF loop never restarts on slider drag
  const propsRef = useRef({
    source,
    scene,
    gimbalConfig,
    magneticCursor,
    showThirdsGrid,
    showPipRadar,
    correctionMode,
    onCorrectionApplied,
    aiTargets,
    externalAlert,
    onTelemetry,
    onLiveFrame,
  });
  propsRef.current = {
    source,
    scene,
    gimbalConfig,
    magneticCursor,
    showThirdsGrid,
    showPipRadar,
    correctionMode,
    onCorrectionApplied,
    aiTargets,
    externalAlert,
    onTelemetry,
    onLiveFrame,
  };

  const [isPlaying, setIsPlaying] = useState(true);
  const isPlayingRef = useRef(true);
  isPlayingRef.current = isPlaying;

  const [splitView, setSplitView] = useState(false);
  const splitViewRef = useRef(false);
  splitViewRef.current = splitView;

  const [webcamError, setWebcamError] = useState<string | null>(null);
  const [webcamReady, setWebcamReady] = useState(false);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const [screenReady, setScreenReady] = useState(false);
  const [screenLabel, setScreenLabel] = useState<string | null>(null);
  const [screenError, setScreenError] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoName, setVideoName] = useState<string | null>(null);
  const [videoDuration, setVideoDuration] = useState(0);
  const [videoProgress, setVideoProgress] = useState(0);
  const [hudStatus, setHudStatus] = useState<{
    status: TrackerState["status"];
    zoom: number;
    confidence: number;
    panDeg: number;
    tiltDeg: number;
    memoryCount: number;
    activePoseLabel: string;
    negativeCount: number;
    correctionCount: number;
  }>({
    status: "idle",
    zoom: 1,
    confidence: 0,
    panDeg: 0,
    tiltDeg: 0,
    memoryCount: 0,
    activePoseLabel: "",
    negativeCount: 0,
    correctionCount: 0,
  });

  // Helper to get fresh analysis frame buffer from offscreen sensor canvas
  const readAnalysisBuffer = (): FrameBuffer | null => {
    const sensorCanvas = sensorCanvasRef.current;
    const analysisCanvas = analysisCanvasRef.current;
    if (!sensorCanvas || !analysisCanvas) return null;
    const actx = analysisCanvas.getContext("2d", { willReadFrequently: true });
    if (!actx) return null;
    actx.drawImage(sensorCanvas, 0, 0, ANALYSIS_W, ANALYSIS_H);
    const imgData = actx.getImageData(0, 0, ANALYSIS_W, ANALYSIS_H);
    return {
      width: ANALYSIS_W,
      height: ANALYSIS_H,
      data: imgData.data,
    };
  };

  const getPreservedProfileViews = () => {
    const t = trackerRef.current;
    // Keep uploaded photos, user corrections, and saved profile views when unlocking/re-locking
    if (t.status === "idle") {
      return t.memoryBank;
    }
    return t.memoryBank.filter((v) => v.isUserReference || v.isAnchor);
  };

  const lockWithPreservedRefs = (
    buf: FrameBuffer,
    box: NormalizedBox,
    label?: string
  ) => {
    const prev = trackerRef.current;
    trackerRef.current = initTrackerOnBox(
      buf,
      box,
      label || prev.label || "Soggetto selezionato",
      getPreservedProfileViews(),
      prev.negativeBank,
      prev.correctionCount
    );
  };

  const resetToIdlePreservingRefs = () => {
    const prev = trackerRef.current;
    trackerRef.current = createIdleTracker(
      prev.memoryBank,
      prev.negativeBank,
      prev.correctionCount,
      prev.label,
      prev.anchorSize
    );
  };

  // Expose imperative actions to parent (AI lock, voice command lock, recording, capture, reference photos)
  useImperativeHandle(ref, () => ({
    captureSensorFrameBase64: () => {
      const sensorCanvas = sensorCanvasRef.current;
      if (!sensorCanvas) return null;
      const dataUrl = sensorCanvas.toDataURL("image/jpeg", 0.84);
      const commaIdx = dataUrl.indexOf(",");
      return commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    },
    lockSensorBox: (box: NormalizedBox, label = "Bersaglio AI") => {
      const buf = readAnalysisBuffer();
      if (!buf) return;
      lockWithPreservedRefs(buf, box, label);
    },
    unlockTarget: () => {
      resetToIdlePreservingRefs();
    },
    resetCamera: () => {
      resetToIdlePreservingRefs();
      gimbalRef.current = createInitialGimbalState(1.0);
    },
    memorizeView: (customPose?: string) => {
      if (trackerRef.current.status === "idle") return false;
      const buf = readAnalysisBuffer();
      if (!buf) return false;
      trackerRef.current = memorizeCurrentView(
        trackerRef.current,
        buf,
        customPose
      );
      return true;
    },
    resetMemory: () => {
      trackerRef.current = resetLearnedViews(trackerRef.current);
    },
    blacklistCurrent: () => {
      if (trackerRef.current.status === "idle") return false;
      const buf = readAnalysisBuffer();
      if (!buf) return false;
      trackerRef.current = blacklistCurrentTarget(trackerRef.current, buf);
      return true;
    },
    removeNegative: (negativeId: string) => {
      trackerRef.current = removeNegativeFromTracker(
        trackerRef.current,
        negativeId
      );
    },
    clearNegatives: () => {
      trackerRef.current = clearNegativeBank(trackerRef.current);
    },
    addReferencePhotos: async (files: FileList | File[]) => {
      const list = Array.from(files).filter((f) => f.type.startsWith("image/"));
      if (list.length === 0) return 0;

      const decodeFileToRef = (file: File, index: number) =>
        new Promise<void>((resolve) => {
          const url = URL.createObjectURL(file);
          const img = new Image();
          img.onload = () => {
            try {
              const cw = 96;
              const ch = 96;
              const c = document.createElement("canvas");
              c.width = cw;
              c.height = ch;
              const ctx2d = c.getContext("2d", { willReadFrequently: true });
              if (ctx2d) {
                // Draw image centered (cover crop) for crisp aspect signature
                const scale = Math.max(cw / Math.max(1, img.width), ch / Math.max(1, img.height));
                const dw = img.width * scale;
                const dh = img.height * scale;
                ctx2d.drawImage(img, (cw - dw) / 2, (ch - dh) / 2, dw, dh);
                const imgData = ctx2d.getImageData(0, 0, cw, ch);
                const thumbUrl = c.toDataURL("image/jpeg", 0.78);
                const existingPhotoCount =
                  trackerRef.current.memoryBank.filter((v) => v.isUserReference)
                    .length + 1;
                const label = `Foto #${existingPhotoCount + index * 0}`;
                const refView = createReferenceViewFromFrame(
                  { width: cw, height: ch, data: imgData.data },
                  label,
                  thumbUrl
                );
                trackerRef.current = addReferenceViewToTracker(
                  trackerRef.current,
                  refView
                );
              }
            } finally {
              URL.revokeObjectURL(url);
              resolve();
            }
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            resolve();
          };
          img.src = url;
        });

      let added = 0;
      for (let i = 0; i < list.length; i++) {
        const before = trackerRef.current.memoryBank.length;
        await decodeFileToRef(list[i], i);
        if (trackerRef.current.memoryBank.length >= before) {
          added++;
        }
      }
      return added;
    },
    removeReferenceView: (viewId: string) => {
      trackerRef.current = removeReferenceViewFromTracker(
        trackerRef.current,
        viewId
      );
    },
    searchByReferences: () => {
      if (trackerRef.current.memoryBank.length === 0) return false;
      trackerRef.current = startSearchFromReferences(trackerRef.current);
      return true;
    },
    exportTrackerKnowledge: (): TrackerKnowledgeSnapshot => {
      const t = trackerRef.current;
      return {
        memoryBank: t.memoryBank.slice(),
        negativeBank: t.negativeBank.slice(),
        correctionCount: t.correctionCount,
        anchorSize: { ...t.anchorSize },
        label: t.label,
      };
    },
    loadTrackerKnowledge: (knowledge: TrackerKnowledgeSnapshot | null) => {
      if (!knowledge) {
        trackerRef.current = createIdleTracker();
        gimbalRef.current = createInitialGimbalState(1.0);
        return;
      }
      trackerRef.current = createIdleTracker(
        knowledge.memoryBank,
        knowledge.negativeBank,
        knowledge.correctionCount,
        knowledge.label,
        knowledge.anchorSize
      );
      gimbalRef.current = createInitialGimbalState(1.0);
    },
    startRecording: () => {
      const canvas = displayCanvasRef.current;
      if (!canvas || typeof MediaRecorder === "undefined") return false;
      try {
        const stream = canvas.captureStream(30);
        const mimeType = MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
          ? "video/webm;codecs=vp9"
          : "video/webm";
        const recorder = new MediaRecorder(stream, { mimeType });
        recordedChunksRef.current = [];
        recorder.ondataavailable = (ev) => {
          if (ev.data.size > 0) {
            recordedChunksRef.current.push(ev.data);
          }
        };
        recorder.onstop = () => {
          const blob = new Blob(recordedChunksRef.current, { type: mimeType });
          const url = URL.createObjectURL(blob);
          const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "-");
          onRecordingReady(url, `aerotrack-clip-${stamp}.webm`);
          onRecordingChange(false);
        };
        recorder.start(250);
        mediaRecorderRef.current = recorder;
        onRecordingChange(true);
        return true;
      } catch {
        onRecordingChange(false);
        return false;
      }
    },
    stopRecording: () => {
      if (
        mediaRecorderRef.current &&
        mediaRecorderRef.current.state !== "inactive"
      ) {
        mediaRecorderRef.current.stop();
      }
    },
  }));

  // Reset active tracking lock when switching input source or simulation scene (keep loaded profile memory)
  useEffect(() => {
    const prev = trackerRef.current;
    trackerRef.current = createIdleTracker(
      prev.memoryBank,
      prev.negativeBank,
      prev.correctionCount,
      prev.label,
      prev.anchorSize
    );
    gimbalRef.current = createInitialGimbalState(1.0);
  }, [source, scene]);

  // Manage live Webcam stream lifecycle
  useEffect(() => {
    let activeStream: MediaStream | null = null;
    let cancelled = false;

    if (source !== "webcam") {
      setWebcamReady(false);
      setWebcamError(null);
      return;
    }

    const startWebcam = async () => {
      setWebcamError(null);
      setWebcamReady(false);
      if (!navigator.mediaDevices?.getUserMedia) {
        setWebcamError("Il browser non supporta l'accesso alla webcam.");
        return;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            width: { ideal: 1280 },
            height: { ideal: 720 },
            facingMode: "user",
          },
          audio: false,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        activeStream = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          await video.play();
          setWebcamReady(true);
        }
      } catch (err) {
        if (!cancelled) {
          const msg =
            err instanceof Error ? err.message : "Permesso fotocamera negato.";
          setWebcamError(
            `Impossibile avviare la webcam (${msg}). Concedi i permessi o usa Simulazione / Video Locale.`
          );
        }
      }
    };

    startWebcam();

    return () => {
      cancelled = true;
      if (activeStream) {
        activeStream.getTracks().forEach((t) => t.stop());
      }
      if (videoRef.current && source === "webcam") {
        videoRef.current.srcObject = null;
      }
    };
  }, [source]);

  // Stop live screen/app capture whenever leaving "screen" source or unmounting
  const stopScreenCapture = () => {
    if (screenStreamRef.current) {
      screenStreamRef.current.getTracks().forEach((t) => t.stop());
      screenStreamRef.current = null;
    }
    if (videoRef.current && source === "screen") {
      videoRef.current.srcObject = null;
    }
    setScreenReady(false);
    setScreenLabel(null);
  };

  const startScreenCapture = async () => {
    setScreenError(null);
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setScreenError(
        "Il browser attuale non supporta la cattura di finestre o applicazioni (getDisplayMedia)."
      );
      return;
    }
    try {
      stopScreenCapture();
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 60, max: 60 },
        },
        audio: false,
      });
      screenStreamRef.current = stream;
      const videoTrack = stream.getVideoTracks()[0];
      setScreenLabel(videoTrack?.label || "Finestra / Applicazione attiva");
      if (videoTrack) {
        videoTrack.onended = () => {
          stopScreenCapture();
          trackerRef.current = createIdleTracker();
        };
      }
      const video = videoRef.current;
      if (video) {
        video.src = "";
        video.srcObject = stream;
        await video.play();
      }
      setScreenReady(true);
      trackerRef.current = createIdleTracker();
      gimbalRef.current = createInitialGimbalState(1.0);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Condivisione annullata";
      if (msg.toLowerCase().includes("permission") || msg.toLowerCase().includes("policy")) {
        setScreenError(
          "La cattura schermo è bloccata dall'anteprima incorporata o dai permessi del browser. Apri l'app in una scheda browser dedicata e riprova."
        );
      } else {
        setScreenError(
          `Condivisione finestra non avviata (${msg}). Clicca di nuovo per scegliere l'app in esecuzione.`
        );
      }
      setScreenReady(false);
    }
  };

  useEffect(() => {
    if (source !== "screen") {
      stopScreenCapture();
      setScreenError(null);
    }
    return () => {
      if (source === "screen") {
        stopScreenCapture();
      }
    };
  }, [source]);

  // Attach local video URL when uploaded
  useEffect(() => {
    const video = videoRef.current;
    if (!video || source !== "video") return;
    if (videoUrl) {
      video.srcObject = null;
      video.src = videoUrl;
      video.loop = true;
      video.muted = true;
      video.play().catch(() => {});
      setIsPlaying(true);
    }
  }, [source, videoUrl]);

  // Sync play/pause to HTML video element
  useEffect(() => {
    const video = videoRef.current;
    if (!video || source !== "video" || !videoUrl) return;
    if (isPlaying) {
      video.play().catch(() => {});
    } else {
      video.pause();
    }
  }, [isPlaying, source, videoUrl]);

  // Main 60Hz rendering, tracking & gimbal physics loop (mounted once)
  useEffect(() => {
    const sensorCanvas = document.createElement("canvas");
    sensorCanvas.width = SENSOR_W;
    sensorCanvas.height = SENSOR_H;
    sensorCanvasRef.current = sensorCanvas;

    const analysisCanvas = document.createElement("canvas");
    analysisCanvas.width = ANALYSIS_W;
    analysisCanvas.height = ANALYSIS_H;
    analysisCanvasRef.current = analysisCanvas;

    const sensorCtx = sensorCanvas.getContext("2d");
    const analysisCtx = analysisCanvas.getContext("2d", {
      willReadFrequently: true,
    });

    let rafId = 0;
    let lastTime = performance.now();
    let lastDraw = 0;
    let lastTelemetryPush = 0;
    let lastTelemetryKey = "";
    let lastForcedLogPush = 0;
    let prevMemLen = 0;
    let learnFlashUntil = 0;

    const frameLoop = (now: number) => {
      rafId = requestAnimationFrame(frameLoop);

      // Pace to ~33fps minimum interval so CPU-rendered environments stay responsive without dropping tracking accuracy
      if (now - lastDraw < 28) {
        return;
      }
      const dt = Math.min(0.05, Math.max(0.008, (now - lastTime) / 1000));
      lastTime = now;
      lastDraw = now;

      const {
        source: curSource,
        scene: curScene,
        gimbalConfig: curConfig,
        magneticCursor: curMagCursor,
        showThirdsGrid: curGrid,
        showPipRadar: curPip,
        aiTargets: curAiTargets,
        externalAlert: curAlert,
        onTelemetry: pushTelemetry,
        onLiveFrame: pushLiveFrame,
      } = propsRef.current;

      // 1. Render current frame onto Wide Sensor Canvas
      if (sensorCtx) {
        if (curSource === "simulation") {
          if (isPlayingRef.current) {
            simTimeRef.current += dt;
          }
          contentRectRef.current = { x: 0, y: 0, w: 1, h: 1 };
          renderDemoScene(
            sensorCtx,
            SENSOR_W,
            SENSOR_H,
            curScene,
            simTimeRef.current
          );
        } else {
          const video = videoRef.current;
          if (video && video.readyState >= 2 && video.videoWidth > 0) {
            const vw = video.videoWidth;
            const vh = video.videoHeight;
            // Use contain-fit for screen/app capture so zero edges of game windows are cropped
            // and normalized OS mouse coordinates stay 1:1 exact; cover-fit for webcam/video.
            const scale =
              curSource === "screen"
                ? Math.min(SENSOR_W / vw, SENSOR_H / vh)
                : Math.max(SENSOR_W / vw, SENSOR_H / vh);
            const dw = vw * scale;
            const dh = vh * scale;
            const dx = (SENSOR_W - dw) * 0.5;
            const dy = (SENSOR_H - dh) * 0.5;
            contentRectRef.current = {
              x: dx / SENSOR_W,
              y: dy / SENSOR_H,
              w: dw / SENSOR_W,
              h: dh / SENSOR_H,
            };
            sensorCtx.fillStyle = "#090C11";
            sensorCtx.fillRect(0, 0, SENSOR_W, SENSOR_H);
            sensorCtx.drawImage(video, dx, dy, dw, dh);
          } else {
            contentRectRef.current = { x: 0, y: 0, w: 1, h: 1 };
            sensorCtx.fillStyle = "#0D121B";
            sensorCtx.fillRect(0, 0, SENSOR_W, SENSOR_H);
          }
        }
      }

      // 2. Run high-precision 320x180 computer vision tracker when locked/searching
      if (
        analysisCtx &&
        trackerRef.current.status !== "idle" &&
        (curSource !== "simulation" || isPlayingRef.current)
      ) {
        analysisCtx.drawImage(sensorCanvas, 0, 0, ANALYSIS_W, ANALYSIS_H);
        const imgData = analysisCtx.getImageData(0, 0, ANALYSIS_W, ANALYSIS_H);
        const buf: FrameBuffer = {
          width: ANALYSIS_W,
          height: ANALYSIS_H,
          data: imgData.data,
        };
        trackerRef.current = stepTracker(trackerRef.current, buf, dt, {
          ignoreHudEdges: curConfig.ignoreHudEdges !== false,
        });
      }

      // 2b. Stream low-latency (~33Hz) un-letterboxed target coordinates to Mouse OS Bridge
      const tr = trackerRef.current;
      if (pushLiveFrame) {
        const cr = contentRectRef.current;
        const sourceX = clamp((tr.kalman.x - cr.x) / Math.max(0.01, cr.w), 0, 1);
        const sourceY = clamp((tr.kalman.y - cr.y) / Math.max(0.01, cr.h), 0, 1);
        pushLiveFrame({
          status: tr.status,
          sourceX,
          sourceY,
          boxW: tr.box.w / Math.max(0.01, cr.w),
          boxH: tr.box.h / Math.max(0.01, cr.h),
          confidence: tr.confidence,
          peakMargin: tr.peakMargin,
          timestamp: now,
        });
      }

      // 3. Step 3-axis virtual gimbal camera physics
      const observation =
        tr.status === "locked" || tr.status === "searching"
          ? {
              active: true,
              box: tr.box,
              vx: tr.kalman.vx,
              vy: tr.kalman.vy,
              confidence: tr.confidence,
            }
          : null;

      gimbalRef.current = stepGimbal(
        gimbalRef.current,
        observation,
        curConfig,
        dt
      );

      // 4. Compute semantic dynamic bounding box color state (optimal / low-conf / learning / searching / lost / override)
      const curMemLen = trackerRef.current.memoryBank.length;
      if (curMemLen > prevMemLen && trackerRef.current.status !== "idle") {
        learnFlashUntil = now + 1150;
      }
      prevMemLen = curMemLen;
      const boxVisual = resolveTrackingBoxVisualState({
        status: trackerRef.current.status,
        confidence: trackerRef.current.confidence,
        peakMargin: trackerRef.current.peakMargin,
        recentlyLearned: now < learnFlashUntil,
        bridgeError: Boolean(curAlert?.bridgeError),
        userOverride: Boolean(curAlert?.userOverride),
        pausedByHotkey: Boolean(curAlert?.pausedByF8),
      });

      // 4b. Render Display Canvas (Full Gimbal Output or Split View)
      const displayCanvas = displayCanvasRef.current;
      if (displayCanvas) {
        const ctx = displayCanvas.getContext("2d");
        if (ctx) {
          renderDisplayViewport(
            ctx,
            displayCanvas.width,
            displayCanvas.height,
            sensorCanvas,
            gimbalRef.current,
            trackerRef.current,
            boxVisual,
            dragRef.current,
            hoverPointerRef.current,
            curMagCursor,
            curGrid,
            curPip,
            splitViewRef.current,
            curAiTargets
          );
        }
      }

      // 5. Throttled, deduplicated telemetry state push (~6Hz on change, or 2Hz heartbeat while tracking for multi-minute logs)
      if (now - lastTelemetryPush >= 160) {
        lastTelemetryPush = now;
        const g = gimbalRef.current;
        const t = trackerRef.current;
        const speedPx = Math.round(
          Math.hypot(t.kalman.vx * SENSOR_W, t.kalman.vy * SENSOR_H)
        );
        const memKey = t.memoryBank.map((v) => `${v.id}:${v.matchCount}`).join(",");
        const negKey = t.negativeBank.map((n) => `${n.id}:${n.hitCount}`).join(",");
        const nextKey = `${t.status}|${boxVisual.code}|${t.label}|${t.activePoseLabel}|${memKey}|${negKey}|${t.correctionCount}|${Math.round(t.confidence * 100)}|${t.scaleRatio.toFixed(2)}|${g.zoom.toFixed(2)}|${g.panDeg.toFixed(1)}|${g.tiltDeg.toFixed(1)}|${speedPx}`;
        const heartbeatDue =
          t.status !== "idle" && now - lastForcedLogPush >= 500;
        if (nextKey !== lastTelemetryKey || heartbeatDue) {
          lastTelemetryKey = nextKey;
          if (heartbeatDue) lastForcedLogPush = now;
          const snapshot: TelemetrySnapshot = {
            status: t.status,
            label: t.label,
            confidence: t.confidence,
            panDeg: g.panDeg,
            tiltDeg: g.tiltDeg,
            rollDeg: g.rollDeg,
            zoom: g.zoom,
            speedPxPerSec: t.status === "locked" ? speedPx : 0,
            targetCenterX: t.kalman.x,
            targetCenterY: t.kalman.y,
            cursorX: g.cursorX,
            cursorY: g.cursorY,
            activePoseLabel: t.activePoseLabel,
            memorizedViews: t.memoryBank.map((v) => ({
              id: v.id,
              poseLabel: v.poseLabel,
              isAnchor: v.isAnchor,
              isUserReference: v.isUserReference,
              scaleRatio: v.scaleRatio,
              matchCount: v.matchCount,
              previewRgb: v.previewRgb,
              previewSize: v.previewSize,
              previewDataUrl: v.previewDataUrl,
            })),
            peakMargin: t.peakMargin,
            scaleRatio: t.scaleRatio,
            depthTrend: t.depthTrend,
            negativeCount: t.negativeBank.length,
            negatives: t.negativeBank.map((n) => ({
              id: n.id,
              label: n.label,
              hitCount: n.hitCount,
              previewRgb: n.previewRgb,
              previewSize: n.previewSize,
              previewDataUrl: n.previewDataUrl,
            })),
            correctionCount: t.correctionCount,
          };
          pushTelemetry(snapshot);
          setHudStatus({
            status: t.status,
            zoom: g.zoom,
            confidence: t.confidence,
            panDeg: g.panDeg,
            tiltDeg: g.tiltDeg,
            memoryCount: t.memoryBank.length,
            activePoseLabel: t.activePoseLabel,
            negativeCount: t.negativeBank.length,
            correctionCount: t.correctionCount,
          });
        }

        if (curSource === "video" && videoRef.current && videoRef.current.duration) {
          setVideoDuration(videoRef.current.duration);
          setVideoProgress(videoRef.current.currentTime);
        }
      }
    };

    rafId = requestAnimationFrame(frameLoop);
    return () => cancelAnimationFrame(rafId);
  }, []);

  // Coordinate helper from pointer event to normalized viewport [0..1]
  // Handles split view cleanly (left half = wide sensor, right half = gimbal viewport)
  const getPointerContext = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = displayCanvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    const rawX = clamp((e.clientX - rect.left) / rect.width, 0, 1);
    const rawY = clamp((e.clientY - rect.top) / rect.height, 0, 1);
    if (splitViewRef.current) {
      if (rawX < 0.5) {
        return {
          inWideSensor: true,
          nx: clamp(rawX * 2, 0, 1),
          ny: rawY,
          canvasX: rawX,
          canvasY: rawY,
        };
      }
      return {
        inWideSensor: false,
        nx: clamp((rawX - 0.5) * 2, 0, 1),
        ny: rawY,
        canvasX: rawX,
        canvasY: rawY,
      };
    }
    return {
      inWideSensor: false,
      nx: rawX,
      ny: rawY,
      canvasX: rawX,
      canvasY: rawY,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = getPointerContext(e);
    if (!pt) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      startX: pt.canvasX,
      startY: pt.canvasY,
      currX: pt.canvasX,
      currY: pt.canvasY,
      active: true,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = getPointerContext(e);
    if (!pt) return;
    hoverPointerRef.current = { x: pt.canvasX, y: pt.canvasY, inside: true };
    if (dragRef.current.active) {
      dragRef.current.currX = pt.canvasX;
      dragRef.current.currY = pt.canvasY;
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current.active) return;
    dragRef.current.active = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }

    const { startX, startY, currX, currY } = dragRef.current;
    const dx = Math.abs(currX - startX);
    const dy = Math.abs(currY - startY);

    const buf = readAnalysisBuffer();
    if (!buf) return;

    // Convert canvas coords into sensor-space box (preserving 16:9 letterboxed split halves)
    const toSensorPoint = (cx: number, cy: number) => {
      if (splitViewRef.current) {
        // Each split panel occupies half width and 0.5 height vertically centered (y in [0.25..0.75])
        const localY = clamp((cy - 0.25) / 0.5, 0, 1);
        if (cx < 0.5) {
          return { x: clamp(cx * 2, 0, 1), y: localY };
        }
        return viewportToSensor(
          clamp((cx - 0.5) * 2, 0, 1),
          localY,
          gimbalRef.current
        );
      }
      return viewportToSensor(cx, cy, gimbalRef.current);
    };

    const isClick = dx < 0.015 && dy < 0.015;
    const isCorrection =
      (e.shiftKey || propsRef.current.correctionMode) &&
      trackerRef.current.status !== "idle";

    const commitBox = (box: NormalizedBox, label: string) => {
      if (isCorrection) {
        trackerRef.current = applyUserCorrection(trackerRef.current, buf, box);
        propsRef.current.onCorrectionApplied?.(
          trackerRef.current.negativeBank.length,
          trackerRef.current.correctionCount
        );
      } else {
        lockWithPreservedRefs(buf, box, label);
      }
    };

    let selectedBox: NormalizedBox;

    if (isClick) {
      const sp = toSensorPoint(currX, currY);
      // In simulation mode, check if click landed near an actor for crisp initial framing
      let matchedLabel = "Soggetto selezionato";
      if (source === "simulation") {
        const actors = getSceneActors(scene, simTimeRef.current);
        const near = actors.find(
          (a) => Math.hypot(a.x - sp.x, a.y - sp.y) < 0.065
        );
        if (near) {
          selectedBox = {
            x: clamp(near.x - near.w * 0.55, 0, 1 - near.w * 1.1),
            y: clamp(near.y - near.h * 0.55, 0, 1 - near.h * 1.1),
            w: near.w * 1.1,
            h: near.h * 1.1,
          };
          matchedLabel = near.label;
          commitBox(selectedBox, matchedLabel);
          return;
        }
      }
      selectedBox = fitBoxAroundPoint(buf, sp.x, sp.y);
      commitBox(selectedBox, matchedLabel);
    } else {
      const p1 = toSensorPoint(Math.min(startX, currX), Math.min(startY, currY));
      const p2 = toSensorPoint(Math.max(startX, currX), Math.max(startY, currY));
      selectedBox = {
        x: Math.min(p1.x, p2.x),
        y: Math.min(p1.y, p2.y),
        w: Math.max(0.035, Math.abs(p2.x - p1.x)),
        h: Math.max(0.04, Math.abs(p2.y - p1.y)),
      };
      let label = "Area manuale";
      if (source === "simulation") {
        const cx = selectedBox.x + selectedBox.w * 0.5;
        const cy = selectedBox.y + selectedBox.h * 0.5;
        const actors = getSceneActors(scene, simTimeRef.current);
        const near = actors.find((a) => Math.hypot(a.x - cx, a.y - cy) < 0.09);
        if (near) label = near.label;
      }
      commitBox(selectedBox, label);
    }
  };

  const handleVideoFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    const nextUrl = URL.createObjectURL(file);
    setVideoUrl(nextUrl);
    setVideoName(file.name);
    trackerRef.current = createIdleTracker();
    gimbalRef.current = createInitialGimbalState(1.0);
  };

  const handleSeekVideo = (e: React.ChangeEvent<HTMLInputElement>) => {
    const t = Number(e.target.value);
    setVideoProgress(t);
    if (videoRef.current) {
      videoRef.current.currentTime = t;
    }
  };

  // Hide native cursor inside viewfinder only when locked + magnetic pointer active + not dragging
  const hideNativeCursor =
    magneticCursor && hudStatus.status === "locked" && !splitView;

  const statusText =
    hudStatus.status === "locked"
      ? "Agganciato"
      : hudStatus.status === "searching"
        ? "Ricerca"
        : hudStatus.status === "lost"
          ? "Perso"
          : "Pronto";

  const statusColorClass =
    hudStatus.status === "locked"
      ? "text-emerald-400"
      : hudStatus.status === "searching"
        ? "text-amber-400"
        : hudStatus.status === "lost"
          ? "text-rose-400"
          : "text-slate-300";

  return (
    <section
      aria-label="Mirino Gimbal Live"
      className="flex flex-col min-w-0 w-full bg-[#0D1118] border border-[#1E2736] rounded-lg overflow-hidden"
      data-testid="gimbal-stage"
      data-tracker-status={hudStatus.status}
      data-zoom={hudStatus.zoom.toFixed(2)}
      data-pan-deg={hudStatus.panDeg.toFixed(1)}
      data-tilt-deg={hudStatus.tiltDeg.toFixed(1)}
      data-confidence={Math.round(hudStatus.confidence * 100)}
      data-memory-count={hudStatus.memoryCount}
      data-negative-count={hudStatus.negativeCount}
      data-correction-count={hudStatus.correctionCount}
    >
      {/* Hidden backing video element for webcam, screen/app & local video sources */}
      <video
        ref={videoRef}
        playsInline
        muted
        className="hidden"
        aria-hidden="true"
      />
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*"
        onChange={handleVideoFileChange}
        className="hidden"
        aria-label="Carica file video locale"
      />

      {/* Interactive Viewfinder Canvas Stage */}
      <div className="relative w-full aspect-video bg-[#080B10] overflow-hidden select-none">
        <canvas
          ref={displayCanvasRef}
          width={SENSOR_W}
          height={SENSOR_H}
          data-testid="gimbal-canvas"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={() => {
            hoverPointerRef.current.inside = false;
          }}
          className={`w-full h-full block touch-none ${
            hideNativeCursor ? "cursor-none" : "cursor-crosshair"
          }`}
        />

        {/* Top-left minimal calibrated HUD strip (clean unboxed text on subtle scrim) */}
        <div className="pointer-events-none absolute top-0 left-0 right-0 flex items-center justify-between px-4 py-3 bg-gradient-to-b from-black/75 via-black/35 to-transparent">
          <div className="flex items-center gap-2.5 text-xs font-mono tabular-nums tracking-wide">
            <span className={`font-semibold ${statusColorClass}`}>
              {statusText}
            </span>
            <span className="text-slate-500" aria-hidden="true">
              ·
            </span>
            <span className="text-slate-200">
              {hudStatus.zoom.toFixed(2)}x
            </span>
            <span className="text-slate-500" aria-hidden="true">
              ·
            </span>
            <span className="text-slate-300">
              Pan {hudStatus.panDeg >= 0 ? "+" : ""}
              {hudStatus.panDeg.toFixed(1)}°
            </span>
            <span className="text-slate-500 hidden sm:inline" aria-hidden="true">
              ·
            </span>
            <span className="text-slate-300 hidden sm:inline">
              Tilt {hudStatus.tiltDeg >= 0 ? "+" : ""}
              {hudStatus.tiltDeg.toFixed(1)}°
            </span>
          </div>

          <div
            className={`text-xs font-medium hidden md:block ${
              correctionMode ? "text-amber-300" : "text-slate-300"
            }`}
          >
            {correctionMode && hudStatus.status !== "idle"
              ? "Modalità Correzione: clicca o riquadra il VERO soggetto (imparerà dall'errore)"
              : hudStatus.status === "idle"
                ? "Trascina un riquadro o clicca su un soggetto per agganciarlo"
                : hudStatus.status === "lost" || hudStatus.status === "searching"
                  ? `Ricerca multi-vista (${hudStatus.memoryCount} aspetti · ${hudStatus.negativeCount} impostori bloccati)`
                  : `Agganciato (${hudStatus.activePoseLabel || "Iniziale"} · ${hudStatus.memoryCount} aspetti · Shift+Click = Correggi)`}
          </div>
        </div>

        {/* Empty / Setup Overlays for Webcam, Screen/App Capture, or Unloaded Local Video */}
        {source === "webcam" && !webcamReady && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#090C11]/90 p-6 text-center">
            <Camera className="w-8 h-8 text-amber-400 mb-3" />
            <p className="text-sm font-medium text-slate-100 max-w-md">
              {webcamError ?? "Attivazione fotocamera live in corso..."}
            </p>
            <p className="text-xs text-slate-400 mt-1.5 max-w-md">
              Una volta attiva, disegna un riquadro su un oggetto o sul volto per avviare il gimbal virtuale.
            </p>
          </div>
        )}

        {source === "screen" && !screenReady && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#090C11]/92 p-6 text-center">
            <Monitor className="w-8 h-8 text-amber-400 mb-3" />
            <p className="text-base font-semibold text-slate-100">
              Traccia un&apos;app, un gioco o una finestra in esecuzione
            </p>
            <p className="text-xs text-slate-400 mt-1.5 max-w-md leading-relaxed">
              Seleziona qualsiasi finestra aperta sul computer (videogioco, player video, editor 3D, browser o intero schermo). Poi disegna un riquadro sul soggetto da seguire con la visuale gimbal.
            </p>
            {screenError && (
              <p
                role="alert"
                className="mt-3 text-xs text-rose-300 bg-rose-950/60 border border-rose-500/40 rounded-md px-3 py-2 max-w-md"
              >
                {screenError}
              </p>
            )}
            <button
              type="button"
              onClick={startScreenCapture}
              className="mt-4 inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-md transition-colors whitespace-nowrap"
            >
              <Monitor className="w-3.5 h-3.5" />
              Seleziona Finestra o App
            </button>
          </div>
        )}

        {source === "video" && !videoUrl && (
          <div className="absolute inset-0 flex flex-col items-center justify-center bg-[#090C11]/90 p-6 text-center">
            <Film className="w-8 h-8 text-amber-400 mb-3" />
            <p className="text-base font-semibold text-slate-100">
              Carica un video per testare il tracking AI
            </p>
            <p className="text-xs text-slate-400 mt-1.5 max-w-sm">
              Supporta MP4, WebM e MOV. Potrai selezionare manualmente qualsiasi personaggio o veicolo e registrare la ripresa stabilizzata.
            </p>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="mt-4 inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-md transition-colors whitespace-nowrap"
            >
              <Upload className="w-3.5 h-3.5" />
              Scegli Video Locale
            </button>
          </div>
        )}
      </div>

      {/* Compact Operator Transport & Scene Toolbar directly below viewport */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-[#111620] border-t border-[#1E2736]">
        {/* Left group: Playback + Source-specific controls */}
        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setIsPlaying((p) => !p)}
            aria-label={isPlaying ? "Metti in pausa" : "Avvia riproduzione"}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-100 bg-[#1A2232] hover:bg-[#232E42] border border-[#2A364B] rounded-md transition-colors whitespace-nowrap"
          >
            {isPlaying ? (
              <>
                <Pause className="w-3.5 h-3.5 text-amber-400" />
                Pausa
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5 text-emerald-400" />
                Avvia
              </>
            )}
          </button>

          {source === "simulation" && (
            <div
              role="group"
              aria-label="Selezione scena simulata"
              className="flex items-center gap-1 p-0.5 bg-[#0B0F17] border border-[#1E2736] rounded-md"
            >
              {DEMO_SCENES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSceneChange(item.id)}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                    scene === item.id
                      ? "bg-[#1E2736] text-amber-400"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {item.name}
                </button>
              ))}
            </div>
          )}

          {source === "screen" && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={startScreenCapture}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#1A2232] hover:bg-[#232E42] border border-[#2A364B] rounded-md transition-colors whitespace-nowrap"
              >
                <Monitor className="w-3.5 h-3.5 text-amber-400" />
                {screenReady ? "Cambia App / Finestra" : "Condividi App"}
              </button>
              {screenReady && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      stopScreenCapture();
                      trackerRef.current = createIdleTracker();
                    }}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 rounded-md transition-colors whitespace-nowrap"
                  >
                    <MonitorOff className="w-3.5 h-3.5" />
                    Interrompi
                  </button>
                  {screenLabel && (
                    <span className="text-xs text-slate-400 truncate max-w-[180px] hidden sm:inline">
                      {screenLabel}
                    </span>
                  )}
                </>
              )}
            </div>
          )}

          {source === "video" && (
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-200 bg-[#1A2232] hover:bg-[#232E42] border border-[#2A364B] rounded-md transition-colors whitespace-nowrap"
              >
                <Upload className="w-3.5 h-3.5" />
                {videoName ? "Cambia Video" : "Carica Video"}
              </button>
              {videoUrl && videoDuration > 0 && (
                <div className="flex items-center gap-2">
                  <input
                    type="range"
                    min={0}
                    max={videoDuration}
                    step={0.1}
                    value={videoProgress}
                    onChange={handleSeekVideo}
                    aria-label="Timeline video"
                    className="w-28 sm:w-40"
                  />
                  <span className="text-xs font-mono tabular-nums text-slate-400">
                    {formatTime(videoProgress)} / {formatTime(videoDuration)}
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Right group: Quick viewfinder actions (wraps cleanly on narrow mobile viewports) */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setSplitView((v) => !v)}
            aria-pressed={splitView}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
              splitView
                ? "bg-amber-500/15 text-amber-300 border-amber-500/40"
                : "bg-[#161D2B] text-slate-300 border-[#243044] hover:text-slate-100"
            }`}
          >
            <SplitSquareHorizontal className="w-3.5 h-3.5" />
            Vista Doppia
          </button>

          <button
            type="button"
            onClick={onTogglePipRadar}
            aria-pressed={showPipRadar}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
              showPipRadar
                ? "bg-[#1E2736] text-slate-100 border-[#334155]"
                : "bg-[#161D2B] text-slate-400 border-[#243044] hover:text-slate-200"
            }`}
          >
            <Maximize2 className="w-3.5 h-3.5" />
            Radar Sensore
          </button>

          <button
            type="button"
            onClick={() => {
              resetToIdlePreservingRefs();
              gimbalRef.current = createInitialGimbalState(1.0);
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-300 bg-[#161D2B] hover:bg-[#1E2736] border border-[#243044] rounded-md transition-colors whitespace-nowrap"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Ricentra
          </button>

          <button
            type="button"
            onClick={() => {
              resetToIdlePreservingRefs();
            }}
            disabled={hudStatus.status === "idle"}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-40 disabled:pointer-events-none border border-rose-500/30 rounded-md transition-colors whitespace-nowrap"
          >
            <Unlock className="w-3.5 h-3.5" />
            Sblocca
          </button>
        </div>
      </div>

      {/* Subtle quick-select subject bar for Simulation mode so users can test either drag OR 1-click lock */}
      {source === "simulation" && (
        <div className="flex items-center justify-between gap-3 px-4 py-2 bg-[#0B0F17] border-t border-[#1A2232] text-xs">
          <div className="flex items-center gap-2 text-slate-400 shrink-0">
            <Crosshair className="w-3.5 h-3.5 text-amber-400" />
            <span>Aggancio rapido scena:</span>
          </div>
          <div className="flex items-center gap-2 overflow-x-auto">
            {getSceneActors(scene, 0).map((actor) => (
              <button
                key={actor.id}
                type="button"
                onClick={() => {
                  const buf = readAnalysisBuffer();
                  if (!buf) return;
                  const liveActors = getSceneActors(scene, simTimeRef.current);
                  const live = liveActors.find((a) => a.id === actor.id);
                  if (!live) return;
                  const box: NormalizedBox = {
                    x: clamp(live.x - live.w * 0.58, 0, 1 - live.w * 1.16),
                    y: clamp(live.y - live.h * 0.58, 0, 1 - live.h * 1.16),
                    w: live.w * 1.16,
                    h: live.h * 1.16,
                  };
                  lockWithPreservedRefs(buf, box, live.label);
                }}
                className="px-2.5 py-1 text-xs font-medium text-slate-200 bg-[#151C28] hover:bg-[#1E2736] hover:text-amber-300 border border-[#243044] rounded transition-colors whitespace-nowrap shrink-0"
              >
                {actor.label}
              </button>
            ))}
          </div>
        </div>
      )}
    </section>
  );
});

/**
 * Pure canvas rendering routine for the live Gimbal Viewfinder,
 * optional Split View, Rule of Thirds, ActiveTrack Brackets,
 * Magnetic Mouse Cursor, and Wide-Sensor PiP Radar.
 */
function renderDisplayViewport(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  sensorCanvas: HTMLCanvasElement,
  gimbal: GimbalState,
  tracker: TrackerState,
  boxVisual: TrackingBoxVisualState,
  drag: DragSelection,
  hoverPointer: { x: number; y: number; inside: boolean },
  magneticCursor: boolean,
  showThirdsGrid: boolean,
  showPipRadar: boolean,
  splitView: boolean,
  aiTargets: AiDetectedTarget[]
) {
  ctx.save();
  ctx.fillStyle = "#080B10";
  ctx.fillRect(0, 0, w, h);

  const vpRect = getViewportRect(gimbal);

  if (splitView) {
    const gap = 8;
    const panelW = (w - gap) * 0.5;
    const panelH = panelW * (9 / 16);
    const panelY = (h - panelH) * 0.5;

    // Left half: Wide Sensor with true 16:9 geometry and moving gimbal viewport window
    ctx.drawImage(sensorCanvas, 0, panelY, panelW, panelH);
    drawWideSensorOverlay(
      ctx,
      0,
      panelY,
      panelW,
      panelH,
      vpRect,
      tracker,
      boxVisual,
      aiTargets
    );
    ctx.strokeStyle = "#1E2736";
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, panelY + 0.5, panelW - 1, panelH - 1);

    // Right half: Active Gimbal Cropped View with true 16:9 geometry
    const rightX = panelW + gap;
    ctx.save();
    ctx.beginPath();
    ctx.rect(rightX, panelY, panelW, panelH);
    ctx.clip();
    drawGimbalCroppedView(
      ctx,
      rightX,
      panelY,
      panelW,
      panelH,
      sensorCanvas,
      gimbal,
      vpRect,
      tracker,
      boxVisual,
      hoverPointer,
      magneticCursor,
      showThirdsGrid,
      aiTargets
    );
    ctx.restore();
    ctx.strokeStyle = "#334155";
    ctx.lineWidth = 1;
    ctx.strokeRect(rightX + 0.5, panelY + 0.5, panelW - 1, panelH - 1);

    // Clean calibrated headers right above each 16:9 split monitor
    ctx.font = '600 12px "JetBrains Mono", monospace';
    ctx.fillStyle = "#CBD5E1";
    ctx.fillText("SENSORE GRANDANGOLO · 1.00x", 10, panelY - 12);
    ctx.fillStyle = "#F59E0B";
    ctx.fillText(
      `USCITA GIMBAL ATTIVA · ${gimbal.zoom.toFixed(2)}x`,
      rightX + 10,
      panelY - 12
    );
  } else {
    // Full Gimbal Viewfinder
    drawGimbalCroppedView(
      ctx,
      0,
      0,
      w,
      h,
      sensorCanvas,
      gimbal,
      vpRect,
      tracker,
      boxVisual,
      hoverPointer,
      magneticCursor,
      showThirdsGrid,
      aiTargets
    );

    // Optional PiP Wide-Sensor Radar in bottom-right showing real camera pan/zoom window
    if (showPipRadar) {
      const pipW = Math.round(w * 0.22);
      const pipH = Math.round(pipW * (9 / 16));
      const pipX = w - pipW - 18;
      const pipY = h - pipH - 18;

      ctx.save();
      ctx.fillStyle = "rgba(9, 12, 17, 0.88)";
      ctx.fillRect(pipX - 2, pipY - 22, pipW + 4, pipH + 24);
      ctx.strokeStyle = "#334155";
      ctx.lineWidth = 1;
      ctx.strokeRect(pipX - 2, pipY - 22, pipW + 4, pipH + 24);

      ctx.font = '500 10px "JetBrains Mono", monospace';
      ctx.fillStyle = "#CBD5E1";
      ctx.fillText("SENSORE 1.0x", pipX + 6, pipY - 8);
      ctx.fillStyle = "#F59E0B";
      ctx.textAlign = "right";
      ctx.fillText(`FOV ${gimbal.zoom.toFixed(1)}x`, pipX + pipW - 6, pipY - 8);
      ctx.textAlign = "left";

      ctx.drawImage(sensorCanvas, pipX, pipY, pipW, pipH);
      drawWideSensorOverlay(
        ctx,
        pipX,
        pipY,
        pipW,
        pipH,
        vpRect,
        tracker,
        boxVisual,
        []
      );
      ctx.restore();
    }
  }

  // Active manual drag-to-select ROI marquee
  if (drag.active) {
    const x = Math.min(drag.startX, drag.currX) * w;
    const y = Math.min(drag.startY, drag.currY) * h;
    const bw = Math.abs(drag.currX - drag.startX) * w;
    const bh = Math.abs(drag.currY - drag.startY) * h;

    ctx.save();
    ctx.fillStyle = "rgba(245, 158, 11, 0.14)";
    ctx.fillRect(x, y, bw, bh);
    ctx.strokeStyle = "#F59E0B";
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(x, y, bw, bh);
    ctx.setLineDash([]);
    ctx.font = '600 11px "JetBrains Mono", monospace';
    ctx.fillStyle = "#FEF3C7";
    ctx.fillText(`ROI ${Math.round(bw)}×${Math.round(bh)}`, x + 6, Math.max(16, y - 6));
    ctx.restore();
  }

  ctx.restore();
}

function drawGimbalCroppedView(
  ctx: CanvasRenderingContext2D,
  vx: number,
  vy: number,
  vw: number,
  vh: number,
  sensorCanvas: HTMLCanvasElement,
  gimbal: GimbalState,
  vpRect: { x: number; y: number; w: number; h: number },
  tracker: TrackerState,
  boxVisual: TrackingBoxVisualState,
  hoverPointer: { x: number; y: number; inside: boolean },
  magneticCursor: boolean,
  showThirdsGrid: boolean,
  aiTargets: AiDetectedTarget[]
) {
  const sx = vpRect.x * sensorCanvas.width;
  const sy = vpRect.y * sensorCanvas.height;
  const sw = vpRect.w * sensorCanvas.width;
  const sh = vpRect.h * sensorCanvas.height;

  // Draw cropped gimbal view with optional subtle FPV roll rotation
  ctx.save();
  if (Math.abs(gimbal.rollDeg) > 0.05) {
    ctx.translate(vx + vw * 0.5, vy + vh * 0.5);
    ctx.rotate((gimbal.rollDeg * Math.PI) / 180);
    // Slight overscan (1.08) so rotated corners never expose dark edges
    const overscan = 1.08;
    ctx.drawImage(
      sensorCanvas,
      sx,
      sy,
      sw,
      sh,
      (-vw * overscan) / 2,
      (-vh * overscan) / 2,
      vw * overscan,
      vh * overscan
    );
  } else {
    ctx.drawImage(sensorCanvas, sx, sy, sw, sh, vx, vy, vw, vh);
  }
  ctx.restore();

  // Rule-of-thirds optical guide lines
  if (showThirdsGrid) {
    ctx.save();
    ctx.strokeStyle = "rgba(248, 250, 252, 0.16)";
    ctx.lineWidth = 1;
    for (let i = 1; i <= 2; i++) {
      ctx.beginPath();
      ctx.moveTo(vx + (vw * i) / 3, vy);
      ctx.lineTo(vx + (vw * i) / 3, vy + vh);
      ctx.moveTo(vx, vy + (vh * i) / 3);
      ctx.lineTo(vx + vw, vy + (vh * i) / 3);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Optical center reticle
  const centerX = vx + vw * 0.5;
  const centerY = vy + vh * 0.5;
  ctx.save();
  ctx.strokeStyle = "rgba(241, 245, 249, 0.32)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(centerX - 10, centerY);
  ctx.lineTo(centerX - 3, centerY);
  ctx.moveTo(centerX + 3, centerY);
  ctx.lineTo(centerX + 10, centerY);
  ctx.moveTo(centerX, centerY - 10);
  ctx.lineTo(centerX, centerY - 3);
  ctx.moveTo(centerX, centerY + 3);
  ctx.lineTo(centerX, centerY + 10);
  ctx.stroke();
  ctx.restore();

  // Subtle AI-detected candidate boxes (only when idle so they don't clutter active tracking)
  if (tracker.status === "idle" && aiTargets.length > 0) {
    ctx.save();
    for (const t of aiTargets) {
      const box = sensorBoxToViewport(t.box, gimbal);
      const bx = vx + box.x * vw;
      const by = vy + box.y * vh;
      const bw = box.w * vw;
      const bh = box.h * vh;
      ctx.strokeStyle = "rgba(245, 158, 11, 0.72)";
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(bx, by, bw, bh);
      ctx.setLineDash([]);
      ctx.fillStyle = "rgba(9, 12, 17, 0.78)";
      const labelW = Math.max(84, t.label.length * 7 + 14);
      ctx.fillRect(bx, Math.max(vy + 4, by - 20), labelW, 18);
      ctx.font = '500 11px "Plus Jakarta Sans", sans-serif';
      ctx.fillStyle = "#FDE68A";
      ctx.fillText(t.label, bx + 6, Math.max(vy + 17, by - 7));
    }
    ctx.restore();
  }

  // Active Tracked Target Overlay: Trajectory + Gimbal Brackets + Velocity Vector + Magnetic Cursor
  if (tracker.status !== "idle") {
    const vBox = sensorBoxToViewport(tracker.box, gimbal);
    const bx = vx + vBox.x * vw;
    const by = vy + vBox.y * vh;
    const bw = vBox.w * vw;
    const bh = vBox.h * vh;
    const tcx = bx + bw * 0.5;
    const tcy = by + bh * 0.5;

    const accent = boxVisual.strokeHex;

    // Motion trajectory ribbon matching current semantic tracking state
    if (tracker.trail.length > 2) {
      ctx.save();
      ctx.beginPath();
      for (let i = 0; i < tracker.trail.length; i++) {
        const pt = sensorToViewport(
          tracker.trail[i].x,
          tracker.trail[i].y,
          gimbal
        );
        const px = vx + pt.x * vw;
        const py = vy + pt.y * vh;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.strokeStyle = boxVisual.trailRgba;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }

    // Precision ActiveTrack corner L-brackets with dynamic semantic state colors
    ctx.save();
    // Subtle translucent interior tint on warnings, learning flashes, searching, or errors
    if (boxVisual.code !== "optimal") {
      ctx.fillStyle = boxVisual.fillRgba;
      ctx.fillRect(bx, by, bw, bh);
    }

    ctx.strokeStyle = accent;
    ctx.lineWidth = boxVisual.code === "learning" || boxVisual.code === "error" ? 3 : 2.5;
    const corner = Math.min(22, Math.max(10, Math.min(bw, bh) * 0.28));

    drawCornerBrackets(ctx, bx, by, bw, bh, corner);

    // Interior border (dashed when searching/lost/error so state is unmistakable even peripherally)
    ctx.strokeStyle = accent;
    ctx.globalAlpha = boxVisual.dashed ? 0.72 : 0.34;
    ctx.lineWidth = boxVisual.dashed ? 1.5 : 1;
    if (boxVisual.dashed) {
      ctx.setLineDash([6, 4]);
    }
    ctx.strokeRect(bx, by, bw, bh);
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    // Target state badge, label, recognized aspect pose, confidence & scale tag above box
    const posePart = tracker.activePoseLabel ? ` · ${tracker.activePoseLabel}` : "";
    const scalePart = ` · ${tracker.scaleRatio.toFixed(2)}x`;
    const tagText =
      tracker.status === "lost"
        ? `[${boxVisual.shortLabel}] ${tracker.label} (${tracker.memoryBank.length} viste)`
        : `[${boxVisual.shortLabel}] ${tracker.label}${posePart} · ${Math.round(tracker.confidence * 100)}%${scalePart}`;
    ctx.font = '600 11px "JetBrains Mono", monospace';
    const textW = ctx.measureText(tagText).width;
    const tagY = Math.max(vy + 34, by - 24);
    ctx.fillStyle = "rgba(9, 12, 17, 0.88)";
    ctx.fillRect(bx, tagY, textW + 16, 20);
    ctx.fillStyle = accent;
    ctx.fillRect(bx, tagY, 4, 20);
    ctx.fillStyle = "#F8FAFC";
    ctx.fillText(tagText, bx + 9, tagY + 14);

    // Velocity lead arrow from target center
    const velPxX = tracker.kalman.vx * vw * 0.18;
    const velPxY = tracker.kalman.vy * vh * 0.18;
    if (Math.hypot(velPxX, velPxY) > 6) {
      ctx.strokeStyle = "rgba(245, 158, 11, 0.85)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(tcx, tcy);
      ctx.lineTo(tcx + velPxX, tcy + velPxY);
      ctx.stroke();
    }

    // Virtual Magnetic Mouse Pointer following the locked object!
    if (magneticCursor) {
      const curPxX = vx + gimbal.cursorX * vw;
      const curPxY = vy + gimbal.cursorY * vh;

      // Subtle dashed tether to user's real mouse if hovering inside viewfinder
      if (hoverPointer.inside) {
        const mx = hoverPointer.x * (vw === sensorCanvas.width ? vw : vw * 2);
        const my = hoverPointer.y * vh;
        if (mx >= vx && mx <= vx + vw) {
          ctx.strokeStyle = "rgba(245, 158, 11, 0.28)";
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(mx, my);
          ctx.lineTo(curPxX, curPxY);
          ctx.stroke();
          ctx.setLineDash([]);
        }
      }

      // Precision magnetic pointer ring + crisp pointer arrow icon locked on object
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(curPxX, curPxY, 13, 0, Math.PI * 2);
      ctx.stroke();

      // Custom high-contrast mouse arrow cursor tip positioned right on the tracked target center
      ctx.save();
      ctx.translate(curPxX, curPxY);
      ctx.fillStyle = "#FFFFFF";
      ctx.strokeStyle = "#090C11";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 18);
      ctx.lineTo(5, 13.5);
      ctx.lineTo(9.5, 21);
      ctx.lineTo(12.5, 19.5);
      ctx.lineTo(8, 12);
      ctx.lineTo(14, 12);
      ctx.closePath();
      ctx.stroke();
      ctx.fill();
      ctx.restore();
    }

    ctx.restore();
  }
}

function drawWideSensorOverlay(
  ctx: CanvasRenderingContext2D,
  ox: number,
  oy: number,
  ow: number,
  oh: number,
  vpRect: { x: number; y: number; w: number; h: number },
  tracker: TrackerState,
  boxVisual: TrackingBoxVisualState,
  aiTargets: AiDetectedTarget[]
) {
  // Dim outside the active gimbal viewport so the moving camera window is unmistakable
  const fx = ox + vpRect.x * ow;
  const fy = oy + vpRect.y * oh;
  const fw = vpRect.w * ow;
  const fh = vpRect.h * oh;

  ctx.save();
  ctx.fillStyle = "rgba(8, 11, 16, 0.52)";
  // Top strip
  ctx.fillRect(ox, oy, ow, fy - oy);
  // Bottom strip
  ctx.fillRect(ox, fy + fh, ow, oy + oh - (fy + fh));
  // Left strip
  ctx.fillRect(ox, fy, fx - ox, fh);
  // Right strip
  ctx.fillRect(fx + fw, fy, ox + ow - (fx + fw), fh);

  // Moving Gimbal Camera Frame Window
  ctx.strokeStyle = "#F59E0B";
  ctx.lineWidth = 2;
  ctx.strokeRect(fx, fy, fw, fh);

  // Tracked target in wide sensor coordinates (mirrors dynamic semantic state color)
  if (tracker.status !== "idle") {
    const tx = ox + tracker.box.x * ow;
    const ty = oy + tracker.box.y * oh;
    const tw = tracker.box.w * ow;
    const th = tracker.box.h * oh;
    ctx.strokeStyle = boxVisual.strokeHex;
    ctx.lineWidth = 2;
    if (boxVisual.dashed) ctx.setLineDash([4, 3]);
    ctx.strokeRect(tx, ty, tw, th);
    ctx.setLineDash([]);
  }

  for (const t of aiTargets) {
    const tx = ox + t.box.x * ow;
    const ty = oy + t.box.y * oh;
    const tw = t.box.w * ow;
    const th = t.box.h * oh;
    ctx.strokeStyle = "rgba(245, 158, 11, 0.55)";
    ctx.lineWidth = 1;
    ctx.strokeRect(tx, ty, tw, th);
  }

  ctx.restore();
}

function drawCornerBrackets(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  len: number
) {
  ctx.beginPath();
  // Top-left
  ctx.moveTo(x, y + len);
  ctx.lineTo(x, y);
  ctx.lineTo(x + len, y);
  // Top-right
  ctx.moveTo(x + w - len, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + len);
  // Bottom-right
  ctx.moveTo(x + w, y + h - len);
  ctx.lineTo(x + w, y + h);
  ctx.lineTo(x + w - len, y + h);
  // Bottom-left
  ctx.moveTo(x + len, y + h);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + h - len);
  ctx.stroke();
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}
