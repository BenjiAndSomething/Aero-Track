import { useCallback, useEffect, useRef, useState } from "react";
import {
  Circle,
  Download,
  Mic,
  MousePointer2,
  ScanSearch,
  SlidersHorizontal,
  Square,
} from "lucide-react";
import {
  DEFAULT_GIMBAL_CONFIG,
  type GimbalConfig,
  type GimbalMode,
  type NormalizedBox,
} from "./engine/gimbalPhysics";
import {
  computeMouseCommand,
  DEFAULT_MOUSE_BRIDGE_CONFIG,
  IDLE_MOUSE_COMMAND,
  isLocalhostWsUrl,
  type MouseBridgeConfig,
  type MouseCommand,
} from "./engine/mouseBridge";
import type { DemoSceneId } from "./engine/demoScenes";
import {
  GimbalViewport,
  type GimbalViewportHandle,
} from "./components/GimbalViewport";
import { GimbalControlsPanel } from "./components/GimbalControlsPanel";
import {
  MouseBridgePanel,
  type BridgeConnectionState,
} from "./components/MouseBridgePanel";
import { AiVisionPanel } from "./components/AiVisionPanel";
import { VoiceDirectorPanel } from "./components/VoiceDirectorPanel";
import {
  GimbalTelemetryChart,
  type TelemetryPoint,
} from "./components/GimbalTelemetryChart";
import type {
  AiDetectedTarget,
  InputSource,
  InspectorTab,
  LiveTrackFrame,
  TelemetrySnapshot,
  VoiceCommandResult,
} from "./types/tracking";

const INITIAL_TELEMETRY: TelemetrySnapshot = {
  status: "idle",
  label: "",
  confidence: 0,
  panDeg: 0,
  tiltDeg: 0,
  rollDeg: 0,
  zoom: 1,
  speedPxPerSec: 0,
  targetCenterX: 0.5,
  targetCenterY: 0.5,
  cursorX: 0.5,
  cursorY: 0.5,
  activePoseLabel: "",
  memorizedViews: [],
  peakMargin: 0,
  scaleRatio: 1,
};

export default function App() {
  const viewportRef = useRef<GimbalViewportHandle | null>(null);

  const [source, setSource] = useState<InputSource>("simulation");
  const [scene, setScene] = useState<DemoSceneId>("coastal");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("gimbal");

  const [gimbalConfig, setGimbalConfig] = useState<GimbalConfig>(
    DEFAULT_GIMBAL_CONFIG
  );
  const [magneticCursor, setMagneticCursor] = useState(true);
  const [showThirdsGrid, setShowThirdsGrid] = useState(true);
  const [showPipRadar, setShowPipRadar] = useState(true);

  const [telemetry, setTelemetry] =
    useState<TelemetrySnapshot>(INITIAL_TELEMETRY);
  const [telemetryHistory, setTelemetryHistory] = useState<TelemetryPoint[]>(
    () => Array.from({ length: 24 }, () => ({ panDeg: 0, tiltDeg: 0, confidence: 0 }))
  );
  const [aiTargets, setAiTargets] = useState<AiDetectedTarget[]>([]);
  const [isRecordingClip, setIsRecordingClip] = useState(false);
  const [lastClip, setLastClip] = useState<{
    url: string;
    filename: string;
  } | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Local OS Mouse Bridge state & low-latency WebSocket refs
  const [mouseConfig, setMouseConfig] = useState<MouseBridgeConfig>(
    DEFAULT_MOUSE_BRIDGE_CONFIG
  );
  const mouseConfigRef = useRef<MouseBridgeConfig>(DEFAULT_MOUSE_BRIDGE_CONFIG);
  mouseConfigRef.current = mouseConfig;

  const [bridgeState, setBridgeState] =
    useState<BridgeConnectionState>("disconnected");
  const [bridgeMsg, setBridgeMsg] = useState<string | null>(null);
  const [bridgeOs, setBridgeOs] = useState<string | null>(null);
  const [bridgePausedByF8, setBridgePausedByF8] = useState(false);
  const [liveMouseCmd, setLiveMouseCmd] =
    useState<MouseCommand>(IDLE_MOUSE_COMMAND);

  const wsRef = useRef<WebSocket | null>(null);
  const lastMouseCmdRef = useRef<MouseCommand>(IDLE_MOUSE_COMMAND);
  const lastMouseUiPushRef = useRef<number>(0);

  // Clean up object URLs & WebSocket on unmount
  useEffect(() => {
    return () => {
      if (lastClip?.url) URL.revokeObjectURL(lastClip.url);
    };
  }, [lastClip]);

  useEffect(() => {
    return () => {
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, []);

  // Global keyboard shortcuts (Escape = unlock, R = recenter)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "Escape") {
        viewportRef.current?.unlockTarget();
      } else if (e.key === "r" || e.key === "R") {
        viewportRef.current?.resetCamera();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const showNotice = useCallback((msg: string) => {
    setStatusNotice(msg);
    window.setTimeout(() => {
      setStatusNotice((curr) => (curr === msg ? null : curr));
    }, 4500);
  }, []);

  const handleDisconnectBridge = useCallback(() => {
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setBridgeState("disconnected");
    setBridgeOs(null);
    setBridgePausedByF8(false);
    setBridgeMsg(null);
  }, []);

  const handleConnectBridge = useCallback(() => {
    const url = mouseConfigRef.current.wsUrl.trim();
    if (!isLocalhostWsUrl(url)) {
      setBridgeState("error");
      setBridgeMsg("Indirizzo non valido: usa ws://127.0.0.1:8765.");
      return;
    }
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setBridgeState("connecting");
    setBridgeMsg("Connessione allo script locale in corso...");
    try {
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        setBridgeState("connected");
        setBridgeMsg(
          "Bridge collegato. Attiva l'interruttore per inviare l'input mouse al gioco."
        );
      };

      ws.onmessage = (ev) => {
        try {
          const data = JSON.parse(String(ev.data)) as {
            type?: string;
            os?: string;
            paused?: boolean;
          };
          if (data.type === "hello") {
            if (data.os) setBridgeOs(data.os);
            if (typeof data.paused === "boolean") {
              setBridgePausedByF8(data.paused);
            }
          } else if (data.type === "status" && typeof data.paused === "boolean") {
            setBridgePausedByF8(data.paused);
          }
        } catch {
          // Ignore malformed bridge frames
        }
      };

      ws.onerror = () => {
        setBridgeState("error");
        setBridgeMsg(
          "Nessun bridge in ascolto su " +
            url +
            ". Avvia prima aerotrack_mouse_bridge.py sul PC."
        );
      };

      ws.onclose = () => {
        wsRef.current = null;
        setBridgeOs(null);
        setBridgePausedByF8(false);
        setBridgeState((prev) => (prev === "error" ? "error" : "disconnected"));
      };
    } catch {
      setBridgeState("error");
      setBridgeMsg(
        "Impossibile aprire il socket locale verso " + url + "."
      );
    }
  }, []);

  // High-frequency (~33Hz) live track handler for low-latency Mouse OS Bridge streaming
  const handleLiveFrame = useCallback((frame: LiveTrackFrame) => {
    const cfg = mouseConfigRef.current;
    const cmd = computeMouseCommand(
      frame,
      lastMouseCmdRef.current,
      cfg,
      typeof window !== "undefined" ? window.screen?.width || 1920 : 1920,
      typeof window !== "undefined" ? window.screen?.height || 1080 : 1080
    );
    lastMouseCmdRef.current = cmd;

    // Transmit immediately to local OS mouse bridge when connected & armed
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && cfg.armed && cmd.active) {
      ws.send(
        JSON.stringify({
          type: "aim",
          active: true,
          mode: cmd.mode,
          normX: cmd.normX,
          normY: cmd.normY,
          deltaX: cmd.deltaX,
          deltaY: cmd.deltaY,
        })
      );
    }

    // Throttle React preview state updates to ~10Hz so UI never janks
    if (frame.timestamp - lastMouseUiPushRef.current >= 100) {
      lastMouseUiPushRef.current = frame.timestamp;
      setLiveMouseCmd(cmd);
    }
  }, []);

  const handleTelemetry = useCallback((snapshot: TelemetrySnapshot) => {
    setTelemetry(snapshot);
    setTelemetryHistory((prev) => {
      const next = [
        ...prev,
        {
          panDeg: snapshot.panDeg,
          tiltDeg: snapshot.tiltDeg,
          confidence: snapshot.status === "idle" ? 0 : snapshot.confidence,
        },
      ];
      return next.length > 60 ? next.slice(next.length - 60) : next;
    });
  }, []);

  const handleSourceSwitch = (nextSource: InputSource) => {
    setSource(nextSource);
    setAiTargets([]);
  };

  const handleToggleRecord = () => {
    if (isRecordingClip) {
      viewportRef.current?.stopRecording();
    } else {
      const ok = viewportRef.current?.startRecording();
      if (!ok) {
        showNotice("Registrazione video non supportata in questo browser.");
      }
    }
  };

  const handleLockTarget = useCallback((box: NormalizedBox, label: string) => {
    viewportRef.current?.lockSensorBox(box, label);
    showNotice(`Agganciato: ${label}`);
  }, [showNotice]);

  const handleApplyVoiceCommand = useCallback(
    (cmd: VoiceCommandResult) => {
      if (cmd.action === "lock_target" && cmd.targetBox) {
        viewportRef.current?.lockSensorBox(
          cmd.targetBox,
          cmd.targetLabel || "Soggetto vocale"
        );
      } else if (cmd.action === "unlock") {
        viewportRef.current?.unlockTarget();
      } else if (cmd.action === "reset_camera") {
        viewportRef.current?.resetCamera();
      } else if (
        cmd.action === "set_mode" &&
        cmd.mode &&
        (["activeTrack", "panFollow", "fpv", "lock"] as GimbalMode[]).includes(
          cmd.mode
        )
      ) {
        setGimbalConfig((prev) => ({ ...prev, mode: cmd.mode! }));
      } else if (cmd.action === "set_zoom" && typeof cmd.zoom === "number") {
        const clamped = Math.max(1.1, Math.min(3.5, cmd.zoom));
        setGimbalConfig((prev) => ({
          ...prev,
          autoZoom: false,
          manualZoom: clamped,
        }));
      } else if (
        cmd.action === "set_framing" &&
        cmd.framing &&
        ["center", "thirdsLeft", "thirdsRight"].includes(cmd.framing)
      ) {
        setGimbalConfig((prev) => ({ ...prev, framing: cmd.framing! }));
      }
      if (cmd.summary) {
        showNotice(cmd.summary);
      }
    },
    [showNotice]
  );

  return (
    <div className="min-h-screen flex flex-col bg-[#090C11] text-[#F1F5F9]">
      {/* Strict 3-Zone Top Bar Contract (responsive on 390px mobile without clipping links) */}
      <header className="h-14 shrink-0 flex items-center justify-between gap-2 sm:gap-8 px-3 sm:px-5 bg-[#0D1118] border-b border-[#1E2736]">
        {/* Zone 1: Single-element brand wordmark */}
        <a
          href="#top"
          onClick={(e) => e.preventDefault()}
          className="text-sm sm:text-base font-bold tracking-tight text-slate-100 whitespace-nowrap shrink-0"
        >
          AeroTrack
        </a>

        {/* Zone 2: Clean single-line text source navigation links */}
        <nav
          aria-label="Sorgente video"
          className="flex items-center gap-3 sm:gap-6 text-xs sm:text-sm font-medium"
        >
          {(
            [
              { id: "simulation", label: "Simulazione", shortLabel: "Demo" },
              { id: "webcam", label: "Webcam", shortLabel: "Cam" },
              { id: "screen", label: "Schermo / App", shortLabel: "App" },
              { id: "video", label: "Video Locale", shortLabel: "Video" },
            ] as Array<{ id: InputSource; label: string; shortLabel: string }>
          ).map((item) => {
            const active = source === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => handleSourceSwitch(item.id)}
                className={`py-1 transition-colors whitespace-nowrap shrink-0 border-b-2 ${
                  active
                    ? "text-amber-400 border-amber-400"
                    : "text-slate-400 border-transparent hover:text-slate-200"
                }`}
              >
                <span className="hidden sm:inline">{item.label}</span>
                <span className="sm:hidden">{item.shortLabel}</span>
              </button>
            );
          })}
        </nav>

        {/* Zone 3: Single primary action button */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleToggleRecord}
            className={`inline-flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 ${
              isRecordingClip
                ? "bg-rose-600 hover:bg-rose-500 text-white"
                : "bg-amber-400 hover:bg-amber-300 text-slate-950"
            }`}
          >
            {isRecordingClip ? (
              <>
                <Square className="w-3 h-3 fill-current" />
                <span>Ferma</span>
              </>
            ) : (
              <>
                <Circle className="w-3 h-3 fill-current" />
                <span className="hidden sm:inline">Registra Clip</span>
                <span className="sm:hidden">Rec</span>
              </>
            )}
          </button>
        </div>
      </header>

      {/* Main Asymmetric Split Console Workspace */}
      <main className="flex-1 flex flex-col lg:flex-row gap-4 p-3 sm:p-4 max-w-[1680px] w-full mx-auto lg:h-[calc(100vh-3.5rem)] lg:overflow-hidden">
        {/* Dominant Left/Center Stage: Live Gimbal Viewfinder + Real-Time Axis Waveform */}
        <div className="flex flex-col flex-1 min-w-0 gap-3 lg:overflow-y-auto">
          <GimbalViewport
            ref={viewportRef}
            source={source}
            scene={scene}
            onSceneChange={(next) => {
              setScene(next);
              setAiTargets([]);
            }}
            gimbalConfig={gimbalConfig}
            magneticCursor={magneticCursor}
            showThirdsGrid={showThirdsGrid}
            showPipRadar={showPipRadar}
            onTogglePipRadar={() => setShowPipRadar((v) => !v)}
            aiTargets={aiTargets}
            onTelemetry={handleTelemetry}
            onLiveFrame={handleLiveFrame}
            onRecordingChange={setIsRecordingClip}
            onRecordingReady={(url, filename) => {
              setLastClip((prev) => {
                if (prev?.url) URL.revokeObjectURL(prev.url);
                return { url, filename };
              });
              showNotice("Clip stabilizzata pronta per il download.");
            }}
          />

          <GimbalTelemetryChart history={telemetryHistory} latest={telemetry} />

          {/* Compact contextual notification or recorded clip download bar */}
          {(statusNotice || lastClip) && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-[#111620] border border-[#1E2736] rounded-lg text-xs">
              <span className="text-slate-200">
                {statusNotice ?? "Clip tracciata pronta per il salvataggio."}
              </span>
              {lastClip && (
                <a
                  href={lastClip.url}
                  download={lastClip.filename}
                  className="inline-flex items-center gap-1.5 font-semibold text-amber-400 hover:text-amber-300 whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  Scarica {lastClip.filename}
                </a>
              )}
            </div>
          )}
        </div>

        {/* Right Operator Inspector Column (360px fixed on desktop) */}
        <aside
          aria-label="Controlli Gimbal e AI"
          className="w-full lg:w-[360px] shrink-0 flex flex-col bg-[#111620] border border-[#1E2736] rounded-lg overflow-hidden"
        >
          {/* Inspector Segmented Tabs */}
          <div
            role="tablist"
            aria-label="Sezioni operatore"
            className="grid grid-cols-4 border-b border-[#1E2736] bg-[#0D1118]"
          >
            <button
              type="button"
              role="tab"
              aria-selected={inspectorTab === "gimbal"}
              onClick={() => setInspectorTab("gimbal")}
              className={`flex items-center justify-center gap-1 py-3 text-[11px] font-semibold border-b-2 transition-colors whitespace-nowrap ${
                inspectorTab === "gimbal"
                  ? "text-amber-400 border-amber-400 bg-[#111620]"
                  : "text-slate-400 border-transparent hover:text-slate-200"
              }`}
            >
              <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
              Gimbal
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspectorTab === "mouse"}
              onClick={() => setInspectorTab("mouse")}
              className={`flex items-center justify-center gap-1 py-3 text-[11px] font-semibold border-b-2 transition-colors whitespace-nowrap ${
                inspectorTab === "mouse"
                  ? "text-amber-400 border-amber-400 bg-[#111620]"
                  : "text-slate-400 border-transparent hover:text-slate-200"
              }`}
            >
              <MousePointer2 className="w-3.5 h-3.5 shrink-0" />
              Mouse OS
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspectorTab === "ai"}
              onClick={() => setInspectorTab("ai")}
              className={`flex items-center justify-center gap-1 py-3 text-[11px] font-semibold border-b-2 transition-colors whitespace-nowrap ${
                inspectorTab === "ai"
                  ? "text-amber-400 border-amber-400 bg-[#111620]"
                  : "text-slate-400 border-transparent hover:text-slate-200"
              }`}
            >
              <ScanSearch className="w-3.5 h-3.5 shrink-0" />
              AI Vision
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspectorTab === "voice"}
              onClick={() => setInspectorTab("voice")}
              className={`flex items-center justify-center gap-1 py-3 text-[11px] font-semibold border-b-2 transition-colors whitespace-nowrap ${
                inspectorTab === "voice"
                  ? "text-amber-400 border-amber-400 bg-[#111620]"
                  : "text-slate-400 border-transparent hover:text-slate-200"
              }`}
            >
              <Mic className="w-3.5 h-3.5 shrink-0" />
              Voce
            </button>
          </div>

          {/* Active Inspector Tab Body */}
          <div className="p-4 flex-1 overflow-y-auto">
            {inspectorTab === "gimbal" && (
              <GimbalControlsPanel
                config={gimbalConfig}
                onChange={setGimbalConfig}
                telemetry={telemetry}
                magneticCursor={magneticCursor}
                onToggleMagneticCursor={() => setMagneticCursor((v) => !v)}
                showThirdsGrid={showThirdsGrid}
                onToggleThirdsGrid={() => setShowThirdsGrid((v) => !v)}
                onMemorizeView={() => {
                  const ok = viewportRef.current?.memorizeView();
                  if (ok) {
                    showNotice("Nuova angolazione del soggetto aggiunta alla memoria multi-vista.");
                  }
                }}
                onResetMemory={() => {
                  viewportRef.current?.resetMemory();
                  showNotice("Memoria aspetti reimpostata alla vista iniziale.");
                }}
              />
            )}

            {inspectorTab === "mouse" && (
              <MouseBridgePanel
                config={mouseConfig}
                onChange={setMouseConfig}
                connectionState={bridgeState}
                connectionMessage={bridgeMsg}
                bridgeOs={bridgeOs}
                bridgePausedByF8={bridgePausedByF8}
                onConnect={handleConnectBridge}
                onDisconnect={handleDisconnectBridge}
                liveCommand={liveMouseCmd}
                isLocked={telemetry.status === "locked"}
              />
            )}

            {inspectorTab === "ai" && (
              <AiVisionPanel
                onCaptureFrame={() =>
                  viewportRef.current?.captureSensorFrameBase64() ?? null
                }
                targets={aiTargets}
                onTargetsUpdated={setAiTargets}
                onLockTarget={handleLockTarget}
                onApplyRecommendedMode={(mode) => {
                  setGimbalConfig((prev) => ({ ...prev, mode }));
                  showNotice(`Modalità gimbal impostata su ${mode}.`);
                }}
              />
            )}

            {inspectorTab === "voice" && (
              <VoiceDirectorPanel
                onCaptureFrame={() =>
                  viewportRef.current?.captureSensorFrameBase64() ?? null
                }
                onApplyCommand={handleApplyVoiceCommand}
              />
            )}
          </div>
        </aside>
      </main>
    </div>
  );
}
