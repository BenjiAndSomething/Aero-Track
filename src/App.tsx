import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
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
  createInitialMouseControllerState,
  DEFAULT_MOUSE_BRIDGE_CONFIG,
  IDLE_MOUSE_COMMAND,
  isLocalhostBridgeUrl,
  stepMouseController,
  type MouseBridgeConfig,
  type MouseCommand,
  type MouseControllerState,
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
import { TrackingLogPanel } from "./components/TrackingLogPanel";
import { ProfileSessionBar } from "./components/ProfileSessionBar";
import {
  GimbalTelemetryChart,
  type TelemetryPoint,
} from "./components/GimbalTelemetryChart";
import {
  appendSessionMetadataEvent,
  createTrackingSession,
  ingestTelemetrySnapshot,
  type LogWindowMinutes,
  type TrackingSessionState,
} from "./engine/trackingLog";
import {
  archiveSessionInStore,
  createNewProfileInStore,
  deleteArchivedSessionFromStore,
  deleteProfileFromStore,
  exportProfileBundleJson,
  extractProfileKnowledge,
  getActiveProfile,
  importProfileBundleJson,
  loadProfileStoreFromStorage,
  persistProfileStoreToStorage,
  saveActiveProfileInStore,
  type ProfileStoreState,
} from "./engine/profileStore";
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
  depthTrend: "steady",
  negativeCount: 0,
  correctionCount: 0,
};

export default function App() {
  const viewportRef = useRef<GimbalViewportHandle | null>(null);

  const [source, setSource] = useState<InputSource>("simulation");
  const [scene, setScene] = useState<DemoSceneId>("coastal");
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("gimbal");

  const [profileStore, setProfileStore] = useState<ProfileStoreState>(() =>
    loadProfileStoreFromStorage()
  );
  const activeProfile = getActiveProfile(profileStore);

  const [gimbalConfig, setGimbalConfig] = useState<GimbalConfig>(() => ({
    ...DEFAULT_GIMBAL_CONFIG,
    ...activeProfile.gimbalConfig,
  }));
  const [magneticCursor, setMagneticCursor] = useState(true);
  const [showThirdsGrid, setShowThirdsGrid] = useState(true);
  const [showPipRadar, setShowPipRadar] = useState(true);
  const [correctionMode, setCorrectionMode] = useState(false);

  const [telemetry, setTelemetry] =
    useState<TelemetrySnapshot>(INITIAL_TELEMETRY);
  const [telemetryHistory, setTelemetryHistory] = useState<TelemetryPoint[]>(
    () => Array.from({ length: 24 }, () => ({ panDeg: 0, tiltDeg: 0, confidence: 0 }))
  );
  const [trackingSession, setTrackingSession] = useState<TrackingSessionState>(
    () =>
      createTrackingSession(Date.now(), {
        profileId: activeProfile.id,
        profileName: activeProfile.name,
        appName: activeProfile.appName,
      })
  );
  const [logWindowMinutes, setLogWindowMinutes] =
    useState<LogWindowMinutes>(5);
  const [aiTargets, setAiTargets] = useState<AiDetectedTarget[]>([]);
  const [isRecordingClip, setIsRecordingClip] = useState(false);
  const [lastClip, setLastClip] = useState<{
    url: string;
    filename: string;
  } | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Local OS Mouse Bridge state & low-latency WebSocket refs
  const [mouseConfig, setMouseConfig] = useState<MouseBridgeConfig>(() => ({
    ...DEFAULT_MOUSE_BRIDGE_CONFIG,
    ...activeProfile.mouseConfig,
    armed: false,
  }));
  const mouseConfigRef = useRef<MouseBridgeConfig>(mouseConfig);
  mouseConfigRef.current = mouseConfig;
  const trackingSessionRef = useRef<TrackingSessionState>(trackingSession);
  trackingSessionRef.current = trackingSession;

  const [bridgeState, setBridgeState] =
    useState<BridgeConnectionState>("disconnected");
  const [bridgeMsg, setBridgeMsg] = useState<string | null>(null);
  const [bridgeOs, setBridgeOs] = useState<string | null>(null);
  const [bridgePausedByF8, setBridgePausedByF8] = useState(false);
  const [bridgeUserOverride, setBridgeUserOverride] = useState(false);
  const [liveMouseCmd, setLiveMouseCmd] =
    useState<MouseCommand>(IDLE_MOUSE_COMMAND);

  const bridgeConnectedRef = useRef<boolean>(false);
  const bridgeBaseUrlRef = useRef<string>("http://127.0.0.1:8765");
  const aimInFlightRef = useRef<boolean>(false);
  const aimFailCountRef = useRef<number>(0);
  const userOverrideRef = useRef<boolean>(false);
  const mouseCtlStateRef = useRef<MouseControllerState>(
    createInitialMouseControllerState()
  );
  const lastMouseUiPushRef = useRef<number>(0);
  const alertFlagsRef = useRef({
    bridgeError: false,
    userOverride: false,
    pausedByF8: false,
  });
  alertFlagsRef.current = {
    bridgeError: bridgeState === "error",
    userOverride: bridgeUserOverride,
    pausedByF8: bridgePausedByF8,
  };

  // Persist profile store cleanly to localStorage whenever updated
  useEffect(() => {
    persistProfileStoreToStorage(profileStore);
  }, [profileStore]);

  // Hydrate tracker with active saved profile knowledge once on initial mount
  const hydratedProfileRef = useRef(false);
  useEffect(() => {
    if (hydratedProfileRef.current) return;
    hydratedProfileRef.current = true;
    if (activeProfile.views.length > 0 || activeProfile.negatives.length > 0) {
      viewportRef.current?.loadTrackerKnowledge(
        extractProfileKnowledge(activeProfile)
      );
      setTrackingSession((prev) =>
        appendSessionMetadataEvent(
          prev,
          "info",
          "learning",
          `Profilo Ripristinato: ${activeProfile.name}`,
          `${activeProfile.views.length} viste e ${activeProfile.negatives.length} impostori caricati automaticamente`,
          { memoryCount: activeProfile.views.length }
        )
      );
    }
  }, [activeProfile]);

  // Clean up object URLs on unmount
  useEffect(() => {
    return () => {
      if (lastClip?.url) URL.revokeObjectURL(lastClip.url);
    };
  }, [lastClip]);

  // Global keyboard shortcuts (Escape = unlock, R = recenter)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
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

  const handleSaveProfile = useCallback(() => {
    const knowledge = viewportRef.current?.exportTrackerKnowledge();
    if (!knowledge) return;
    setProfileStore((prev) =>
      saveActiveProfileInStore(prev, knowledge, gimbalConfig, mouseConfig)
    );
    setTrackingSession((prev) =>
      appendSessionMetadataEvent(
        prev,
        "learning",
        "learning",
        `Profilo Salvato: ${activeProfile.name}`,
        `${knowledge.memoryBank.length} viste, ${knowledge.negativeBank.length} impostori, ${knowledge.correctionCount} correzioni`,
        { memoryCount: knowledge.memoryBank.length }
      )
    );
    showNotice(
      `Profilo "${activeProfile.name}" salvato (${knowledge.memoryBank.length} viste · ${knowledge.negativeBank.length} impostori).`
    );
  }, [activeProfile.name, gimbalConfig, mouseConfig, showNotice]);

  const handleSelectProfile = useCallback(
    (nextProfileId: string) => {
      if (nextProfileId === profileStore.activeProfileId) return;
      const target = profileStore.profiles.find((p) => p.id === nextProfileId);
      if (!target) return;

      const outgoingKnowledge = viewportRef.current?.exportTrackerKnowledge();
      const outgoingSession = trackingSessionRef.current;

      setProfileStore((prev) => {
        let next = outgoingKnowledge
          ? saveActiveProfileInStore(
              prev,
              outgoingKnowledge,
              gimbalConfig,
              mouseConfig
            )
          : prev;
        next = archiveSessionInStore(next, outgoingSession);
        return { ...next, activeProfileId: target.id };
      });

      const knowledge = extractProfileKnowledge(target);
      viewportRef.current?.loadTrackerKnowledge(knowledge);
      setGimbalConfig({ ...DEFAULT_GIMBAL_CONFIG, ...target.gimbalConfig });
      setMouseConfig({
        ...DEFAULT_MOUSE_BRIDGE_CONFIG,
        ...target.mouseConfig,
        armed: false,
      });
      setCorrectionMode(false);

      const fresh = appendSessionMetadataEvent(
        createTrackingSession(Date.now(), {
          profileId: target.id,
          profileName: target.name,
          appName: target.appName,
        }),
        "info",
        "learning",
        `Profilo Caricato: ${target.name}`,
        `Ripristinate ${target.views.length} viste e ${target.negatives.length} impostori bloccati (${target.appName})`,
        { memoryCount: target.views.length }
      );
      setTrackingSession(fresh);
      showNotice(
        `Profilo "${target.name}" caricato (${target.views.length} viste · ${target.negatives.length} impostori).`
      );
    },
    [gimbalConfig, mouseConfig, profileStore.activeProfileId, profileStore.profiles, showNotice]
  );

  const handleCreateProfile = useCallback(
    (name: string, appName: string) => {
      const outgoingKnowledge = viewportRef.current?.exportTrackerKnowledge();
      const outgoingSession = trackingSessionRef.current;
      let createdId = "";
      let createdName = name;
      let createdApp = appName;

      setProfileStore((prev) => {
        let base = outgoingKnowledge
          ? saveActiveProfileInStore(
              prev,
              outgoingKnowledge,
              gimbalConfig,
              mouseConfig
            )
          : prev;
        base = archiveSessionInStore(base, outgoingSession);
        const res = createNewProfileInStore(base, {
          name,
          appName,
          gimbalConfig,
          mouseConfig: { ...mouseConfig, armed: false },
        });
        createdId = res.profile.id;
        createdName = res.profile.name;
        createdApp = res.profile.appName;
        return res.store;
      });

      viewportRef.current?.loadTrackerKnowledge(null);
      setCorrectionMode(false);
      setAiTargets([]);

      const fresh = appendSessionMetadataEvent(
        createTrackingSession(Date.now(), {
          profileId: createdId || `prof-${Date.now()}`,
          profileName: createdName,
          appName: createdApp,
        }),
        "info",
        "idle",
        `Nuovo Profilo & Sessione: ${createdName}`,
        `Memoria azzerata per nuovo soggetto su ${createdApp} (sessione precedente archiviata)`,
        { memoryCount: 0 }
      );
      setTrackingSession(fresh);
      showNotice(
        `Creato profilo "${createdName}" con nuova sessione separata.`
      );
    },
    [gimbalConfig, mouseConfig, showNotice]
  );

  const handleStartNewSessionSameProfile = useCallback(() => {
    const outgoingSession = trackingSessionRef.current;
    const knowledge = viewportRef.current?.exportTrackerKnowledge();

    setProfileStore((prev) => {
      let next = knowledge
        ? saveActiveProfileInStore(prev, knowledge, gimbalConfig, mouseConfig)
        : prev;
      return archiveSessionInStore(next, outgoingSession);
    });

    const fresh = appendSessionMetadataEvent(
      createTrackingSession(Date.now(), {
        profileId: activeProfile.id,
        profileName: activeProfile.name,
        appName: activeProfile.appName,
      }),
      "info",
      "idle",
      `Nuova Sessione Avviata (${activeProfile.name})`,
      `Sessione precedente archiviata · memoria profilo mantenuta (${knowledge?.memoryBank.length ?? 0} viste)`,
      { memoryCount: knowledge?.memoryBank.length ?? 0 }
    );
    setTrackingSession(fresh);
    showNotice("Sessione precedente salvata nel log e nuova sessione avviata.");
  }, [activeProfile.appName, activeProfile.id, activeProfile.name, gimbalConfig, mouseConfig, showNotice]);

  const handleDeleteProfile = useCallback(
    (profileId: string) => {
      const nextStore = deleteProfileFromStore(profileStore, profileId);
      const nextActive = getActiveProfile(nextStore);
      setProfileStore(nextStore);
      viewportRef.current?.loadTrackerKnowledge(
        extractProfileKnowledge(nextActive)
      );
      setGimbalConfig({ ...DEFAULT_GIMBAL_CONFIG, ...nextActive.gimbalConfig });
      setMouseConfig({
        ...DEFAULT_MOUSE_BRIDGE_CONFIG,
        ...nextActive.mouseConfig,
        armed: false,
      });
      setTrackingSession(
        createTrackingSession(Date.now(), {
          profileId: nextActive.id,
          profileName: nextActive.name,
          appName: nextActive.appName,
        })
      );
      showNotice(`Profilo eliminato. Attivo: "${nextActive.name}".`);
    },
    [profileStore, showNotice]
  );

  const handleExportProfile = useCallback(() => {
    const knowledge = viewportRef.current?.exportTrackerKnowledge();
    const updatedStore = knowledge
      ? saveActiveProfileInStore(
          profileStore,
          knowledge,
          gimbalConfig,
          mouseConfig
        )
      : profileStore;
    const prof = getActiveProfile(updatedStore);
    const json = exportProfileBundleJson(prof, updatedStore.archivedSessions);
    const slug = prof.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 36);
    const blob = new Blob([json], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `aerotrack-profilo-${slug || "salvato"}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    showNotice(`Profilo "${prof.name}" esportato in JSON.`);
  }, [gimbalConfig, mouseConfig, profileStore, showNotice]);

  const handleImportProfileFile = useCallback(
    (file: File) => {
      const reader = new FileReader();
      reader.onload = () => {
        const text = typeof reader.result === "string" ? reader.result : "";
        const imported = importProfileBundleJson(text, profileStore);
        if (!imported) {
          showNotice("File profilo JSON non valido.");
          return;
        }
        const archived = archiveSessionInStore(
          imported.store,
          trackingSessionRef.current
        );
        setProfileStore(archived);
        const prof = imported.importedProfile;
        viewportRef.current?.loadTrackerKnowledge(
          extractProfileKnowledge(prof)
        );
        setGimbalConfig({ ...DEFAULT_GIMBAL_CONFIG, ...prof.gimbalConfig });
        setMouseConfig({
          ...DEFAULT_MOUSE_BRIDGE_CONFIG,
          ...prof.mouseConfig,
          armed: false,
        });
        setTrackingSession(
          appendSessionMetadataEvent(
            createTrackingSession(Date.now(), {
              profileId: prof.id,
              profileName: prof.name,
              appName: prof.appName,
            }),
            "learning",
            "learning",
            `Profilo Importato: ${prof.name}`,
            `${prof.views.length} viste e ${prof.negatives.length} impostori caricati da file`,
            { memoryCount: prof.views.length }
          )
        );
        showNotice(`Profilo "${prof.name}" importato con successo.`);
      };
      reader.readAsText(file);
    },
    [profileStore, showNotice]
  );

  const handleDisconnectBridge = useCallback(() => {
    bridgeConnectedRef.current = false;
    aimInFlightRef.current = false;
    aimFailCountRef.current = 0;
    userOverrideRef.current = false;
    mouseCtlStateRef.current = createInitialMouseControllerState();
    setBridgeState("disconnected");
    setBridgeOs(null);
    setBridgePausedByF8(false);
    setBridgeUserOverride(false);
    setBridgeMsg(null);
  }, []);

  const handleConnectBridge = useCallback(async () => {
    const rawUrl = mouseConfigRef.current.bridgeUrl.trim().replace(/\/+$/, "");
    if (!isLocalhostBridgeUrl(rawUrl)) {
      setBridgeState("error");
      setBridgeMsg("Indirizzo non valido: usa http://127.0.0.1:8765.");
      return;
    }

    bridgeConnectedRef.current = false;
    aimFailCountRef.current = 0;
    setBridgeState("connecting");
    setBridgeMsg("Verifica connessione allo script locale...");

    // Try requested loopback host first, then automatic 127.0.0.1 <-> localhost fallback
    const candidates = [rawUrl];
    if (rawUrl.includes("127.0.0.1")) {
      candidates.push(rawUrl.replace("127.0.0.1", "localhost"));
    } else if (rawUrl.includes("localhost")) {
      candidates.push(rawUrl.replace("localhost", "127.0.0.1"));
    }

    let lastErr = "connessione rifiutata o bloccata dal browser";
    for (const candidateUrl of candidates) {
      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 3000);
      try {
        const resp = await fetch(`${candidateUrl}/ping`, {
          method: "GET",
          mode: "cors",
          cache: "no-store",
          signal: controller.signal,
        });
        window.clearTimeout(timeoutId);

        if (!resp.ok) {
          throw new Error(`HTTP ${resp.status}`);
        }
        const data = (await resp.json()) as {
          ok?: boolean;
          os?: string;
          paused?: boolean;
          userOverride?: boolean;
        };
        if (!data.ok) {
          throw new Error("Risposta non valida dal bridge locale");
        }

        bridgeBaseUrlRef.current = candidateUrl;
        bridgeConnectedRef.current = true;
        userOverrideRef.current = Boolean(data.userOverride);
        setBridgeOs(data.os ?? null);
        setBridgePausedByF8(Boolean(data.paused));
        setBridgeUserOverride(Boolean(data.userOverride));
        setBridgeState("connected");
        setBridgeMsg(
          "Bridge locale collegato. Attiva l'interruttore per inviare l'input mouse al gioco."
        );
        return;
      } catch (err) {
        window.clearTimeout(timeoutId);
        lastErr = err instanceof Error ? err.message : String(err);
      }
    }

    bridgeConnectedRef.current = false;
    setBridgeState("error");
    const inIframe =
      typeof window !== "undefined" && window.self !== window.top;
    setBridgeMsg(
      inIframe
        ? `L'anteprima incorporata di AI Studio blocca le connessioni a 127.0.0.1. Scarica 'aerotrack_local.py' qui sotto e avvialo con 'python aerotrack_local.py': aprirà automaticamente la Console Locale su http://127.0.0.1:8765 senza blocchi!`
        : `Impossibile raggiungere ${rawUrl} (${lastErr}). Avvia 'python aerotrack_local.py' sul PC oppure apri direttamente http://127.0.0.1:8765.`
    );
  }, []);

  // Poll bridge heartbeat while connected & armed so user hand-override / F8 status stays synced even in calm zone
  useEffect(() => {
    if (bridgeState !== "connected" || !mouseConfig.armed) return;
    const id = window.setInterval(async () => {
      if (!bridgeConnectedRef.current) return;
      try {
        const resp = await fetch(`${bridgeBaseUrlRef.current}/ping`, {
          method: "GET",
          mode: "cors",
          cache: "no-store",
        });
        if (!resp.ok) return;
        const data = (await resp.json()) as {
          paused?: boolean;
          userOverride?: boolean;
        };
        if (typeof data.paused === "boolean") {
          setBridgePausedByF8(data.paused);
        }
        if (typeof data.userOverride === "boolean") {
          userOverrideRef.current = data.userOverride;
          setBridgeUserOverride(data.userOverride);
        }
      } catch {
        // Ignore transient poll errors; /aim tracks hard disconnects
      }
    }, 350);
    return () => window.clearInterval(id);
  }, [bridgeState, mouseConfig.armed]);

  // High-frequency (~33Hz) live track handler for low-latency Anti-Wobble Mouse OS Bridge streaming
  const handleLiveFrame = useCallback((frame: LiveTrackFrame) => {
    const cfg = mouseConfigRef.current;
    const sw = typeof window !== "undefined" ? window.screen?.width || 1920 : 1920;
    const sh = typeof window !== "undefined" ? window.screen?.height || 1080 : 1080;

    const { command: cmd, state: nextState } = stepMouseController(
      frame,
      mouseCtlStateRef.current,
      cfg,
      sw,
      sh,
      userOverrideRef.current
    );
    mouseCtlStateRef.current = nextState;

    // Transmit to local OS mouse bridge ONLY when engaged past movement threshold / calm zone
    const hasMovement =
      cmd.mode === "absolute_cursor" || cmd.deltaX !== 0 || cmd.deltaY !== 0;
    if (
      bridgeConnectedRef.current &&
      cfg.armed &&
      cmd.active &&
      cmd.engaged &&
      hasMovement &&
      !aimInFlightRef.current
    ) {
      aimInFlightRef.current = true;
      const body = JSON.stringify({
        active: true,
        mode: cmd.mode,
        normX: cmd.normX,
        normY: cmd.normY,
        deltaX: cmd.deltaX,
        deltaY: cmd.deltaY,
      });
      fetch(`${bridgeBaseUrlRef.current}/aim`, {
        method: "POST",
        mode: "cors",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body,
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP"))))
        .then((res: { paused?: boolean; userOverride?: boolean }) => {
          aimFailCountRef.current = 0;
          if (typeof res.paused === "boolean") {
            setBridgePausedByF8(res.paused);
          }
          if (typeof res.userOverride === "boolean") {
            userOverrideRef.current = res.userOverride;
            setBridgeUserOverride(res.userOverride);
          }
        })
        .catch(() => {
          aimFailCountRef.current += 1;
          if (aimFailCountRef.current >= 5) {
            bridgeConnectedRef.current = false;
            setBridgeState("error");
            setBridgeMsg(
              "Connessione al bridge locale interrotta. Verifica che aerotrack_local.py sia ancora in esecuzione."
            );
          }
        })
        .finally(() => {
          aimInFlightRef.current = false;
        });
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
    const flags = alertFlagsRef.current;
    setTrackingSession((prev) =>
      ingestTelemetrySnapshot(prev, snapshot, Date.now(), {
        bridgeError: flags.bridgeError,
        userOverride: flags.userOverride,
        pausedByHotkey: flags.pausedByF8,
      })
    );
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
            correctionMode={correctionMode}
            onCorrectionApplied={(negCount, corrCount) => {
              setCorrectionMode(false);
              const knowledge = viewportRef.current?.exportTrackerKnowledge();
              if (knowledge) {
                setProfileStore((prev) =>
                  saveActiveProfileInStore(
                    prev,
                    knowledge,
                    gimbalConfig,
                    mouseConfig
                  )
                );
              }
              showNotice(
                `Correzione #${corrCount} salvata nel profilo "${activeProfile.name}": impostore bloccato (${negCount}/48).`
              );
            }}
            aiTargets={aiTargets}
            externalAlert={{
              bridgeError: bridgeState === "error",
              userOverride: bridgeUserOverride,
              pausedByF8: bridgePausedByF8,
            }}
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

          <GimbalTelemetryChart
            history={telemetryHistory}
            latest={telemetry}
            session={trackingSession}
            windowMinutes={logWindowMinutes}
            onChangeWindowMinutes={setLogWindowMinutes}
          />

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
          {/* Persistent Profile & Separated Session Switcher Bar */}
          <ProfileSessionBar
            profiles={profileStore.profiles}
            activeProfile={activeProfile}
            currentSessionName={trackingSession.sessionName}
            archivedSessionCount={profileStore.archivedSessions.length}
            liveViewCount={telemetry.memorizedViews.length}
            liveNegativeCount={telemetry.negativeCount ?? 0}
            onSelectProfile={handleSelectProfile}
            onSaveProfile={handleSaveProfile}
            onCreateProfile={handleCreateProfile}
            onNewSessionSameProfile={handleStartNewSessionSameProfile}
            onDeleteProfile={handleDeleteProfile}
            onExportProfile={handleExportProfile}
            onImportProfileFile={handleImportProfileFile}
          />

          {/* Inspector Segmented Tabs */}
          <div
            role="tablist"
            aria-label="Sezioni operatore"
            className="grid grid-cols-5 border-b border-[#1E2736] bg-[#0D1118]"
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
              Mouse
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={inspectorTab === "log"}
              onClick={() => setInspectorTab("log")}
              className={`flex items-center justify-center gap-1 py-3 text-[11px] font-semibold border-b-2 transition-colors whitespace-nowrap ${
                inspectorTab === "log"
                  ? "text-amber-400 border-amber-400 bg-[#111620]"
                  : "text-slate-400 border-transparent hover:text-slate-200"
              }`}
            >
              <Activity className="w-3.5 h-3.5 shrink-0" />
              Log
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
              AI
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
                  showNotice("Viste automatiche azzerate (vista iniziale e foto caricate mantenute).");
                }}
                correctionMode={correctionMode}
                onToggleCorrectionMode={() => setCorrectionMode((v) => !v)}
                onBlacklistCurrent={() => {
                  const ok = viewportRef.current?.blacklistCurrent();
                  if (ok) {
                    const knowledge = viewportRef.current?.exportTrackerKnowledge();
                    if (knowledge) {
                      setProfileStore((prev) =>
                        saveActiveProfileInStore(
                          prev,
                          knowledge,
                          gimbalConfig,
                          mouseConfig
                        )
                      );
                    }
                    showNotice(
                      "Impostore bloccato con zona di esclusione 2,8s — ricerca del vero soggetto avviata."
                    );
                  }
                }}
                onRemoveNegative={(negativeId) => {
                  viewportRef.current?.removeNegative(negativeId);
                  const knowledge = viewportRef.current?.exportTrackerKnowledge();
                  if (knowledge) {
                    setProfileStore((prev) =>
                      saveActiveProfileInStore(
                        prev,
                        knowledge,
                        gimbalConfig,
                        mouseConfig
                      )
                    );
                  }
                  showNotice("Impostore rimosso dalla blacklist.");
                }}
                onClearNegatives={() => {
                  viewportRef.current?.clearNegatives();
                  showNotice("Blacklist impostori azzerata.");
                }}
                onUploadReferencePhotos={async (files) => {
                  const count =
                    (await viewportRef.current?.addReferencePhotos(files)) ?? 0;
                  if (count > 0) {
                    showNotice(
                      count === 1
                        ? "Foto riferimento aggiunta alla memoria AI del soggetto."
                        : `${count} foto riferimento aggiunte alla memoria AI del soggetto.`
                    );
                  }
                }}
                onRemoveReferenceView={(viewId) => {
                  viewportRef.current?.removeReferenceView(viewId);
                }}
                onSearchByReferences={() => {
                  const ok = viewportRef.current?.searchByReferences();
                  if (ok) {
                    showNotice("Ricerca automatica del soggetto avviata dalle foto caricate.");
                  }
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
                bridgeUserOverride={bridgeUserOverride}
                onConnect={handleConnectBridge}
                onDisconnect={handleDisconnectBridge}
                liveCommand={liveMouseCmd}
                isLocked={telemetry.status === "locked"}
              />
            )}

            {inspectorTab === "log" && (
              <TrackingLogPanel
                session={trackingSession}
                archivedSessions={profileStore.archivedSessions}
                windowMinutes={logWindowMinutes}
                onChangeWindowMinutes={setLogWindowMinutes}
                onStartNewSession={handleStartNewSessionSameProfile}
                onDeleteArchivedSession={(sessionId) => {
                  setProfileStore((prev) =>
                    deleteArchivedSessionFromStore(prev, sessionId)
                  );
                  showNotice("Sessione archiviata eliminata dal registro.");
                }}
                onResetLog={() => {
                  setTrackingSession(
                    createTrackingSession(Date.now(), {
                      profileId: activeProfile.id,
                      profileName: activeProfile.name,
                      appName: activeProfile.appName,
                    })
                  );
                  showNotice("Log della sessione corrente azzerato.");
                }}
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
