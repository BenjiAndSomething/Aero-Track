import { useState } from "react";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  MousePointer2,
  Plug,
  PlugZap,
  ShieldAlert,
  Unplug,
} from "lucide-react";
import {
  generateLocalBridgeScript,
  isLocalhostBridgeUrl,
  type MouseBridgeConfig,
  type MouseCommand,
  type MouseControlMode,
} from "../engine/mouseBridge";

export type BridgeConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

interface MouseBridgePanelProps {
  config: MouseBridgeConfig;
  onChange: (next: MouseBridgeConfig) => void;
  connectionState: BridgeConnectionState;
  connectionMessage: string | null;
  bridgeOs: string | null;
  bridgePausedByF8: boolean;
  bridgeUserOverride: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  liveCommand: MouseCommand;
  isLocked: boolean;
}

export function MouseBridgePanel({
  config,
  onChange,
  connectionState,
  connectionMessage,
  bridgeOs,
  bridgePausedByF8,
  bridgeUserOverride,
  onConnect,
  onDisconnect,
  liveCommand,
  isLocked,
}: MouseBridgePanelProps) {
  const [copiedCmd, setCopiedCmd] = useState(false);

  const patch = (partial: Partial<MouseBridgeConfig>) => {
    onChange({ ...config, ...partial });
  };

  const urlValid = isLocalhostBridgeUrl(config.bridgeUrl);
  const isConnected = connectionState === "connected";

  const handleDownloadScript = () => {
    let port = 8765;
    try {
      const parsed = new URL(config.bridgeUrl);
      if (parsed.port) port = Number(parsed.port) || 8765;
    } catch {
      port = 8765;
    }
    const content = generateLocalBridgeScript(port);
    const blob = new Blob([content], { type: "text/x-python;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "aerotrack_local.py";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleCopyCommand = async () => {
    const cmd = "python aerotrack_local.py";
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2200);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  // Vector reticle visualization coordinates (SVG 120x84)
  const retW = 120;
  const retH = 84;
  const cx = retW / 2;
  const cy = retH / 2;
  const vecScale = 0.9;
  const tipX =
    config.mode === "absolute_cursor"
      ? liveCommand.normX * retW
      : Math.max(8, Math.min(retW - 8, cx + liveCommand.deltaX * vecScale));
  const tipY =
    config.mode === "absolute_cursor"
      ? liveCommand.normY * retH
      : Math.max(8, Math.min(retH - 8, cy + liveCommand.deltaY * vecScale));

  const formatSigned = (v: number) =>
    `${v > 0 ? "+" : v < 0 ? "-" : ""}${Math.abs(v).toFixed(1)}`;

  return (
    <div className="flex flex-col gap-4 text-sm">
      {/* Section 1: Honest Technical Context + Connection Status */}
      <section className="flex flex-col gap-2.5 pb-3.5 border-b border-[#1E2736]">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold text-slate-300 tracking-tight">
            Bridge Input Mouse OS
          </h2>
          <span
            className={`text-xs font-medium ${
              isConnected
                ? bridgePausedByF8
                  ? "text-amber-400"
                  : bridgeUserOverride
                    ? "text-sky-400"
                    : "text-emerald-400"
                : connectionState === "error"
                  ? "text-rose-400"
                  : "text-slate-500"
            }`}
          >
            {isConnected
              ? bridgePausedByF8
                ? "In pausa (Num 3)"
                : bridgeUserOverride
                  ? "Mano utente (pausa)"
                  : `Connesso${bridgeOs ? ` · ${bridgeOs}` : ""}`
              : connectionState === "connecting"
                ? "Connessione..."
                : "Non collegato"}
          </span>
        </div>

        <p className="text-[11px] text-slate-400 leading-relaxed">
          Per sicurezza, i browser non possono spostare il cursore di sistema in altri
          giochi o app. Avvia lo script locale sul tuo PC (solo{" "}
          <span className="font-mono text-slate-300">127.0.0.1</span>) per inviare
          l'input mouse reale a giochi 3D o finestre desktop.
        </p>

        {/* Localhost HTTP Bridge URL + Connect/Disconnect */}
        <div className="flex gap-2">
          <input
            type="text"
            value={config.bridgeUrl}
            onChange={(e) => patch({ bridgeUrl: e.target.value })}
            disabled={isConnected}
            aria-label="Indirizzo Bridge locale"
            className="flex-1 min-w-0 px-2.5 py-1.5 bg-[#0D1118] border border-[#1E2736] rounded text-xs font-mono text-slate-200 focus:outline-none focus:border-amber-400/60 disabled:opacity-60"
          />
          {isConnected ? (
            <button
              type="button"
              onClick={onDisconnect}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/35 hover:bg-rose-500/25 transition-colors whitespace-nowrap"
            >
              <Unplug className="w-3.5 h-3.5" />
              Disconnetti
            </button>
          ) : (
            <button
              type="button"
              disabled={!urlValid || connectionState === "connecting"}
              onClick={onConnect}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded text-xs font-semibold bg-amber-400 hover:bg-amber-300 text-slate-950 transition-colors disabled:opacity-45 whitespace-nowrap"
            >
              <Plug className="w-3.5 h-3.5" />
              Connetti
            </button>
          )}
        </div>

        {!urlValid && (
          <p className="text-[11px] text-rose-400">
            Per sicurezza sono consentiti solo indirizzi locali (http://127.0.0.1 o
            http://localhost).
          </p>
        )}

        {connectionMessage && (
          <div className="flex flex-col gap-1.5">
            <p
              className={`text-[11px] leading-snug ${
                connectionState === "error" ? "text-rose-400" : "text-slate-400"
              }`}
            >
              {connectionMessage}
            </p>
            {connectionState === "error" && urlValid && (
              <div className="flex flex-wrap items-center gap-3 pt-0.5 text-[11px]">
                <a
                  href={config.bridgeUrl.trim().replace(/\/+$/, "")}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-semibold text-amber-400 hover:text-amber-300"
                >
                  <ExternalLink className="w-3 h-3" />
                  Apri Console Locale ({config.bridgeUrl.trim().replace(/^https?:\/\//, "")})
                </a>
              </div>
            )}
          </div>
        )}

        {/* Arm / Pause Output Toggle */}
        <div className="flex items-center justify-between gap-2 pt-1">
          <label
            htmlFor="arm-os-mouse"
            className="flex flex-col cursor-pointer select-none"
          >
            <span className="text-xs font-medium text-slate-200 flex items-center gap-1.5">
              <PlugZap className="w-3.5 h-3.5 text-amber-400" />
              Abilita invio input mouse reale
            </span>
            <span className="text-[11px] text-slate-500">
              Invia comandi solo con soggetto agganciato · Premi Num 3 per pausa rapida
            </span>
          </label>
          <button
            id="arm-os-mouse"
            type="button"
            role="switch"
            aria-checked={config.armed}
            onClick={() => patch({ armed: !config.armed })}
            className={`relative w-10 h-5 rounded-full transition-colors shrink-0 ${
              config.armed ? "bg-emerald-500" : "bg-[#1E2736]"
            }`}
          >
            <span
              className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
                config.armed ? "translate-x-5" : "translate-x-0"
              }`}
            />
          </button>
        </div>
      </section>

      {/* Section 2: Live Vector Output Preview (works even in dry-run before connecting) */}
      <section className="flex flex-col gap-2 pb-3.5 border-b border-[#1E2736]">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-slate-300">
            Vettore Output Mouse (Anteprima Live)
          </h3>
          <span
            className={`font-mono text-[11px] tabular-nums ${
              bridgeUserOverride
                ? "text-sky-400"
                : liveCommand.active && liveCommand.engaged
                  ? "text-amber-400"
                  : liveCommand.active
                    ? "text-emerald-400"
                    : "text-slate-400"
            }`}
          >
            {bridgeUserOverride
              ? "MANO UTENTE"
              : liveCommand.active && liveCommand.engaged
                ? "INSEGUIMENTO"
                : liveCommand.active
                  ? "ZONA CALMA"
                  : isLocked
                    ? "SOTTO SOGLIA"
                    : "IN ATTESA"}
          </span>
        </div>

        <div className="flex items-center gap-3 bg-[#0D1118] border border-[#1E2736] rounded p-2.5">
          <svg
            width={retW}
            height={retH}
            viewBox={`0 0 ${retW} ${retH}`}
            className="shrink-0 bg-[#090C11] border border-[#1E2736] rounded"
            aria-label="Anteprima vettore movimento mouse"
          >
            <line x1={cx} y1={4} x2={cx} y2={retH - 4} stroke="#1E2736" strokeWidth="1" />
            <line x1={4} y1={cy} x2={retW - 4} y2={cy} stroke="#1E2736" strokeWidth="1" />
            {config.mode === "relative_fps" && (
              <circle
                cx={cx}
                cy={cy}
                r={Math.max(5, Math.min(26, config.deadzonePx * 0.45))}
                fill="none"
                stroke={liveCommand.active && !liveCommand.engaged ? "#10B981" : "#334155"}
                strokeDasharray="2 2"
                strokeWidth="1"
              />
            )}
            {liveCommand.active && liveCommand.engaged && (
              <>
                {config.mode === "relative_fps" && (
                  <line
                    x1={cx}
                    y1={cy}
                    x2={tipX}
                    y2={tipY}
                    stroke="#F59E0B"
                    strokeWidth="2"
                  />
                )}
                <circle cx={tipX} cy={tipY} r="3.5" fill="#10B981" />
              </>
            )}
          </svg>

          <div className="flex-1 grid grid-cols-2 gap-x-2 gap-y-1.5 text-[11px] font-mono tabular-nums">
            <div className="flex flex-col">
              <span className="text-[10px] font-sans text-slate-500">Delta X</span>
              <span className="text-amber-400 font-semibold">
                {formatSigned(liveCommand.deltaX)} px
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-[10px] font-sans text-slate-500">Delta Y</span>
              <span className="text-sky-400 font-semibold">
                {formatSigned(liveCommand.deltaY)} px
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-[10px] font-sans text-slate-500">Posizione</span>
              <span className="text-slate-200">
                {Math.round(liveCommand.normX * 100)}% ·{" "}
                {Math.round(liveCommand.normY * 100)}%
              </span>
            </div>
            <div className="flex flex-col">
              <span className="text-[10px] font-sans text-slate-500">Scarto</span>
              <span className="text-slate-200">{liveCommand.offsetPx} px</span>
            </div>
          </div>
        </div>
      </section>

      {/* Section 3: Game Control Mode + Precision Tuning */}
      <section className="flex flex-col gap-3 pb-3.5 border-b border-[#1E2736]">
        <div className="flex flex-col gap-1.5">
          <h3 className="text-xs font-semibold text-slate-300">
            Modalità Input nel Gioco
          </h3>
          <div className="grid grid-cols-2 gap-1.5" role="group" aria-label="Modalità controllo mouse">
            {(
              [
                {
                  id: "relative_fps",
                  label: "Camera 3D (Relativo)",
                  desc: "Usa SendInput ΔX/ΔY per ruotare la visuale in giochi 3D/FPS/TPS.",
                },
                {
                  id: "absolute_cursor",
                  label: "Cursore 2D (Assoluto)",
                  desc: "Sposta il puntatore direttamente sopra il soggetto (MOBA, 2D, app).",
                },
              ] as Array<{ id: MouseControlMode; label: string; desc: string }>
            ).map((opt) => {
              const active = config.mode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => patch({ mode: opt.id })}
                  className={`px-2 py-2 rounded text-left text-[11px] font-medium border transition-colors ${
                    active
                      ? "bg-amber-400/15 border-amber-400/70 text-amber-300"
                      : "bg-[#0D1118] border-[#1E2736] text-slate-300 hover:border-slate-600"
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
          <p className="text-[11px] text-slate-500 leading-snug">
            {config.mode === "relative_fps"
              ? "Invia spostamenti relativi ΔX/ΔY (SendInput) proporzionali alla distanza dal centro."
              : "Posiziona il cursore OS esattamente sulle coordinate del soggetto nella finestra."}
          </p>
        </div>

        {/* Anti-Wobble & Motion Threshold Sliders */}
        <div className="flex flex-col gap-2.5">
          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-xs">
              <label htmlFor="bridge-minmotion" className="text-slate-300">
                Soglia Movimento Soggetto
              </label>
              <span className="font-mono text-amber-400 tabular-nums">
                {config.minMotionPx} px
              </span>
            </div>
            <input
              id="bridge-minmotion"
              type="range"
              min={1}
              max={24}
              step={1}
              value={config.minMotionPx}
              onChange={(e) => patch({ minMotionPx: Number(e.target.value) })}
              className="w-full"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-xs">
              <label htmlFor="bridge-deadzone" className="text-slate-300">
                Zona Calma Centro
              </label>
              <span className="font-mono text-slate-300 tabular-nums">
                {config.deadzonePx} px
              </span>
            </div>
            <input
              id="bridge-deadzone"
              type="range"
              min={4}
              max={60}
              step={2}
              value={config.deadzonePx}
              onChange={(e) => patch({ deadzonePx: Number(e.target.value) })}
              className="w-full"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-xs">
              <label htmlFor="bridge-antiwobble" className="text-slate-300">
                Freno Anti-Wobble (PD)
              </label>
              <span className="font-mono text-emerald-400 tabular-nums">
                {Math.round(config.antiWobble * 100)}%
              </span>
            </div>
            <input
              id="bridge-antiwobble"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={config.antiWobble}
              onChange={(e) => patch({ antiWobble: Number(e.target.value) })}
              className="w-full"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-xs">
              <label htmlFor="bridge-sens" className="text-slate-300">
                Sensibilità Gimbal
              </label>
              <span className="font-mono text-amber-400 tabular-nums">
                {config.sensitivity.toFixed(2)}x
              </span>
            </div>
            <input
              id="bridge-sens"
              type="range"
              min={0.15}
              max={2.0}
              step={0.05}
              value={config.sensitivity}
              onChange={(e) => patch({ sensitivity: Number(e.target.value) })}
              className="w-full"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-xs">
              <label htmlFor="bridge-smooth" className="text-slate-300">
                Morbidezza Traiettoria
              </label>
              <span className="font-mono text-slate-300 tabular-nums">
                {Math.round(config.smoothing * 100)}%
              </span>
            </div>
            <input
              id="bridge-smooth"
              type="range"
              min={0}
              max={0.85}
              step={0.05}
              value={config.smoothing}
              onChange={(e) => patch({ smoothing: Number(e.target.value) })}
              className="w-full"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-xs">
              <label htmlFor="bridge-maxstep" className="text-slate-300">
                Velocità Max per Frame
              </label>
              <span className="font-mono text-slate-300 tabular-nums">
                {config.maxStepPx} px
              </span>
            </div>
            <input
              id="bridge-maxstep"
              type="range"
              min={6}
              max={50}
              step={2}
              value={config.maxStepPx}
              onChange={(e) => patch({ maxStepPx: Number(e.target.value) })}
              className="w-full"
            />
          </div>

          <div className="flex flex-col gap-1">
            <div className="flex justify-between text-xs">
              <label htmlFor="bridge-conf" className="text-slate-300">
                Soglia Sicurezza Confidenza
              </label>
              <span className="font-mono text-slate-300 tabular-nums">
                {Math.round(config.minConfidence * 100)}%
              </span>
            </div>
            <input
              id="bridge-conf"
              type="range"
              min={0.5}
              max={0.88}
              step={0.02}
              value={config.minConfidence}
              onChange={(e) => patch({ minConfidence: Number(e.target.value) })}
              className="w-full"
            />
          </div>

          <div className="flex items-center justify-between pt-0.5">
            <label htmlFor="bridge-inverty" className="text-xs text-slate-300 cursor-pointer">
              Inverti Asse Y (visuale volo/camera)
            </label>
            <button
              id="bridge-inverty"
              type="button"
              role="switch"
              aria-checked={config.invertY}
              onClick={() => patch({ invertY: !config.invertY })}
              className={`relative w-9 h-5 rounded-full transition-colors ${
                config.invertY ? "bg-amber-400" : "bg-[#1E2736]"
              }`}
            >
              <span
                className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
                  config.invertY ? "translate-x-4" : "translate-x-0"
                }`}
              />
            </button>
          </div>
        </div>
      </section>

      {/* Section 4: Download & Launch Local Bridge Script */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-slate-300 flex items-center gap-1.5">
            <MousePointer2 className="w-3.5 h-3.5 text-amber-400" />
            Script Bridge Locale (PC)
          </h3>
          <span className="text-[11px] text-slate-500">Windows · macOS · Linux</span>
        </div>

        <button
          type="button"
          onClick={handleDownloadScript}
          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded text-xs font-semibold bg-[#172030] hover:bg-[#1E2A3F] text-amber-300 border border-amber-400/35 transition-colors"
        >
          <Download className="w-3.5 h-3.5" />
          Scarica aerotrack_local.py (v8 Anti-Impostore 48 Slot + NumPad)
        </button>

        <div className="flex items-center justify-between gap-2 px-2.5 py-2 bg-[#090C11] border border-[#1E2736] rounded font-mono text-[10px] text-slate-300">
          <span className="truncate">
            python aerotrack_local.py
          </span>
          <button
            type="button"
            onClick={handleCopyCommand}
            aria-label="Copia comando terminale"
            className="text-slate-400 hover:text-amber-300 shrink-0"
          >
            {copiedCmd ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>
        </div>

        <div className="flex items-start gap-2 text-[11px] text-slate-500 leading-snug pt-0.5">
          <ShieldAlert className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
          <span>
            Profili, blacklist 48 impostori con miniature e log si salvano in <span className="font-mono text-slate-300">aerotrack_profiles.json</span>. Tasti NumPad (F1-F12 disattivati di default, personalizzabili nella console): <span className="font-mono text-slate-300">Num 1</span>/<span className="font-mono text-slate-300">Mouse4</span> correggi auto (3D centro / 2D cursore), <span className="font-mono text-slate-300">Num 2</span> blocca impostore, <span className="font-mono text-slate-300">Num 3</span> pausa, <span className="font-mono text-slate-300">Num 4</span>/<span className="font-mono text-slate-300">5</span> opzionali.
          </span>
        </div>
      </section>
    </div>
  );
}
