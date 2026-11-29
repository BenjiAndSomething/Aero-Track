import { useRef } from "react";
import {
  BookmarkPlus,
  Crosshair,
  ImagePlus,
  RotateCcw,
  Search,
  ShieldAlert,
  X,
} from "lucide-react";
import type {
  FramingPreset,
  GimbalConfig,
  GimbalMode,
} from "../engine/gimbalPhysics";
import { MAX_MEMORY_VIEWS, MAX_NEGATIVE_VIEWS } from "../engine/trackerCore";
import type {
  MemorizedViewSummary,
  NegativeSummary,
  TelemetrySnapshot,
} from "../types/tracking";

interface GimbalControlsPanelProps {
  config: GimbalConfig;
  onChange: (next: GimbalConfig) => void;
  telemetry: TelemetrySnapshot;
  magneticCursor: boolean;
  onToggleMagneticCursor: () => void;
  showThirdsGrid: boolean;
  onToggleThirdsGrid: () => void;
  onMemorizeView: () => void;
  onResetMemory: () => void;
  correctionMode: boolean;
  onToggleCorrectionMode: () => void;
  onBlacklistCurrent: () => void;
  onRemoveNegative: (negativeId: string) => void;
  onClearNegatives: () => void;
  onUploadReferencePhotos: (files: FileList) => void;
  onRemoveReferenceView: (viewId: string) => void;
  onSearchByReferences: () => void;
}

const GIMBAL_MODES: Array<{ id: GimbalMode; label: string; desc: string }> = [
  {
    id: "activeTrack",
    label: "ActiveTrack",
    desc: "Inseguimento fluido su pan, tilt e zoom con anticipo predittivo.",
  },
  {
    id: "panFollow",
    label: "Pan Follow",
    desc: "Segue sul piano orizzontale mantenendo l'orizzonte stabile.",
  },
  {
    id: "fpv",
    label: "FPV Dinamico",
    desc: "Risposta rapida con leggero rollio laterale nelle curve veloci.",
  },
  {
    id: "lock",
    label: "Blocco Rigido",
    desc: "Mantiene il bersaglio incollato al centro con latenza minima.",
  },
];

const FRAMING_PRESETS: Array<{ id: FramingPreset; label: string }> = [
  { id: "thirdsLeft", label: "Terzi Sx" },
  { id: "center", label: "Centro" },
  { id: "thirdsRight", label: "Terzi Dx" },
];

export function GimbalControlsPanel({
  config,
  onChange,
  telemetry,
  magneticCursor,
  onToggleMagneticCursor,
  showThirdsGrid,
  onToggleThirdsGrid,
  onMemorizeView,
  onResetMemory,
  correctionMode,
  onToggleCorrectionMode,
  onBlacklistCurrent,
  onRemoveNegative,
  onClearNegatives,
  onUploadReferencePhotos,
  onRemoveReferenceView,
  onSearchByReferences,
}: GimbalControlsPanelProps) {
  const refPhotoInputRef = useRef<HTMLInputElement | null>(null);

  const statusLabel =
    telemetry.status === "locked"
      ? "Agganciato"
      : telemetry.status === "searching"
        ? "Ricerca multi-vista"
        : telemetry.status === "lost"
          ? "In attesa rientro"
          : "In attesa selezione";

  const statusTone =
    telemetry.status === "locked"
      ? "text-emerald-400"
      : telemetry.status === "searching"
        ? "text-amber-400"
        : telemetry.status === "lost"
          ? "text-rose-400"
          : "text-slate-400";

  const depthLabel =
    telemetry.depthTrend === "approaching"
      ? "Avvicinamento"
      : telemetry.depthTrend === "receding"
        ? "Allontanamento"
        : "Distanza stabile";

  const activeModeInfo =
    GIMBAL_MODES.find((m) => m.id === config.mode) ?? GIMBAL_MODES[0];

  const views = telemetry.memorizedViews;
  const userRefCount = views.filter((v) => v.isUserReference).length;
  const autoViewCount = views.filter((v) => !v.isAnchor && !v.isUserReference).length;

  return (
    <div className="flex flex-col gap-3.5">
      {/* Live Telemetry Readout (flat unboxed metrics with hairline dividers) */}
      <div>
        <div className="flex items-baseline justify-between mb-1.5">
          <h2 className="text-xs font-semibold text-slate-300 tracking-wide">
            Telemetria Ottica
          </h2>
          <span className={`text-xs font-medium ${statusTone}`}>
            {statusLabel}
          </span>
        </div>

        <div className="grid grid-cols-2 gap-x-4 gap-y-2 py-2.5 border-y border-[#1E2736]">
          <div>
            <div className="text-[11px] text-slate-400">Confidenza</div>
            <div className="mt-0.5 text-lg font-mono font-semibold tabular-nums text-slate-100">
              {telemetry.status === "idle"
                ? "--"
                : `${Math.round(telemetry.confidence * 100)}`}
              <span className="text-xs font-normal text-slate-400 ml-1">%</span>
            </div>
          </div>

          <div>
            <div className="text-[11px] text-slate-400">Zoom Ottico</div>
            <div className="mt-0.5 text-lg font-mono font-semibold tabular-nums text-amber-400">
              {telemetry.zoom.toFixed(2)}
              <span className="text-xs font-normal text-slate-400 ml-1">x</span>
            </div>
          </div>

          <div>
            <div className="text-[11px] text-slate-400">Assi Pan / Tilt</div>
            <div className="mt-0.5 text-sm font-mono tabular-nums text-slate-200">
              {telemetry.panDeg >= 0 ? "+" : ""}
              {telemetry.panDeg.toFixed(1)}° /{" "}
              {telemetry.tiltDeg >= 0 ? "+" : ""}
              {telemetry.tiltDeg.toFixed(1)}°
            </div>
          </div>

          <div>
            <div className="text-[11px] text-slate-400">Velocità Soggetto</div>
            <div className="mt-0.5 text-sm font-mono tabular-nums text-slate-200">
              {telemetry.speedPxPerSec}
              <span className="text-[11px] text-slate-400 ml-1">px/s</span>
            </div>
          </div>
        </div>

        {telemetry.status !== "idle" && telemetry.label && (
          <div className="mt-1.5 flex items-center justify-between text-xs text-slate-400">
            <span className="truncate">
              {telemetry.label}
              {telemetry.activePoseLabel ? ` · ${telemetry.activePoseLabel}` : ""}
            </span>
            <span
              className={`font-mono tabular-nums shrink-0 ml-2 ${
                telemetry.depthTrend === "approaching"
                  ? "text-emerald-400"
                  : telemetry.depthTrend === "receding"
                    ? "text-sky-400"
                    : "text-slate-300"
              }`}
            >
              {telemetry.scaleRatio.toFixed(2)}x · {depthLabel}
            </span>
          </div>
        )}
      </div>

      {/* Multi-View Appearance Memory Bank (16 Event-Driven Views + Uploaded Reference Photos) */}
      <div className="pb-3 border-b border-[#1E2736]">
        <div className="flex items-center justify-between mb-1.5">
          <h3 className="text-xs font-semibold text-slate-300">
            Memoria Aspetti Multi-Vista
          </h3>
          <span className="text-[11px] font-mono tabular-nums text-slate-400">
            {views.length}/{MAX_MEMORY_VIEWS} viste
          </span>
        </div>

        <input
          ref={refPhotoInputRef}
          type="file"
          accept="image/*"
          multiple
          aria-label="Carica foto riferimento soggetto"
          className="hidden"
          onChange={(e) => {
            if (e.target.files && e.target.files.length > 0) {
              onUploadReferencePhotos(e.target.files);
              e.target.value = "";
            }
          }}
        />

        {views.length === 0 ? (
          <p className="text-[11px] text-slate-400 leading-snug mb-2">
            Salva automaticamente solo su cambi reali di posa, direzione o distanza (zero doppioni). Puoi anche caricare foto del soggetto per aiutare l'AI.
          </p>
        ) : (
          <div className="grid grid-cols-4 gap-1.5 mb-2 max-h-36 overflow-y-auto pr-0.5">
            {views.map((view) => (
              <AspectSwatchCard
                key={view.id}
                view={view}
                active={view.poseLabel === telemetry.activePoseLabel && telemetry.status === "locked"}
                onRemove={
                  view.isUserReference
                    ? () => onRemoveReferenceView(view.id)
                    : undefined
                }
              />
            ))}
          </div>
        )}

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => refPhotoInputRef.current?.click()}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-sky-300 bg-sky-500/10 hover:bg-sky-500/20 border border-sky-500/35 rounded-md transition-colors whitespace-nowrap"
            >
              <ImagePlus className="w-3.5 h-3.5" />
              Carica Foto Soggetto
            </button>

            {telemetry.status === "idle" && views.length > 0 && (
              <button
                type="button"
                onClick={onSearchByReferences}
                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-emerald-300 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 rounded-md transition-colors whitespace-nowrap"
              >
                <Search className="w-3.5 h-3.5" />
                {userRefCount > 0 ? "Cerca da Foto" : "Cerca da Profilo"}
              </button>
            )}
          </div>

          {views.length > 0 && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onMemorizeView}
                disabled={telemetry.status !== "locked"}
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 disabled:opacity-40 border border-amber-500/35 rounded-md transition-colors whitespace-nowrap"
              >
                <BookmarkPlus className="w-3.5 h-3.5" />
                Salva Vista Ora
              </button>
              <button
                type="button"
                onClick={onResetMemory}
                disabled={autoViewCount === 0}
                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-300 bg-[#0D1118] hover:bg-[#1A2232] disabled:opacity-40 border border-[#243044] rounded-md transition-colors whitespace-nowrap"
              >
                <RotateCcw className="w-3 h-3" />
                Azzera Auto
              </button>
            </div>
          )}

          {/* Direct Correction & 48-Slot Hard-Negative Impostor Blacklist */}
          <div className="pt-1.5 mt-0.5 border-t border-[#1E2736]/80 flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onToggleCorrectionMode}
                disabled={telemetry.status === "idle"}
                aria-pressed={correctionMode}
                className={`flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap disabled:opacity-40 ${
                  correctionMode
                    ? "bg-rose-500/20 border-rose-400/70 text-rose-200"
                    : "bg-[#0D1118] hover:bg-[#1A2232] border-[#2A364B] text-slate-200"
                }`}
              >
                <Crosshair className="w-3.5 h-3.5 text-rose-400" />
                {correctionMode ? "Clicca sul VERO..." : "Correggi (Shift+Click)"}
              </button>
              <button
                type="button"
                onClick={onBlacklistCurrent}
                disabled={telemetry.status === "idle"}
                title="Segna il soggetto attuale come impostore, crea zona di esclusione e cerca il vero bersaglio"
                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-rose-300 bg-rose-500/10 hover:bg-rose-500/20 disabled:opacity-40 border border-rose-500/35 rounded-md transition-colors whitespace-nowrap"
              >
                <ShieldAlert className="w-3.5 h-3.5" />
                Impostore
              </button>
            </div>
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <ShieldAlert className="w-3 h-3 text-amber-400" />
                Impostori bloccati:{" "}
                <strong className="font-mono tabular-nums text-slate-200">
                  {telemetry.negativeCount ?? 0}/{MAX_NEGATIVE_VIEWS}
                </strong>
                {(telemetry.correctionCount ?? 0) > 0 && (
                  <span className="text-emerald-400 font-mono">
                    · {telemetry.correctionCount} corr.
                  </span>
                )}
              </span>
              {(telemetry.negativeCount ?? 0) > 0 && (
                <button
                  type="button"
                  onClick={onClearNegatives}
                  className="text-[11px] text-slate-400 hover:text-slate-200 underline underline-offset-2"
                >
                  Azzera
                </button>
              )}
            </div>
            {(telemetry.negatives?.length ?? 0) > 0 && (
              <div
                aria-label="Miniature impostori bloccati"
                className="grid grid-cols-5 gap-1.5 max-h-28 overflow-y-auto pr-0.5 pt-0.5"
              >
                {telemetry.negatives!.map((neg) => (
                  <ImpostorSwatchCard
                    key={neg.id}
                    entry={neg}
                    onRemove={() => onRemoveNegative(neg.id)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Gimbal Mode Selector */}
      <div>
        <h3 className="text-xs font-semibold text-slate-300 mb-1.5">
          Modalità Gimbal
        </h3>
        <div
          role="group"
          aria-label="Modalità Gimbal"
          className="grid grid-cols-2 gap-1.5"
        >
          {GIMBAL_MODES.map((m) => {
            const active = config.mode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ ...config, mode: m.id })}
                className={`px-3 py-1.5 text-xs font-medium rounded-md border text-left transition-colors whitespace-nowrap ${
                  active
                    ? "bg-amber-500/15 border-amber-500/50 text-amber-300"
                    : "bg-[#0D1118] border-[#1E2736] text-slate-300 hover:border-[#334155] hover:text-slate-100"
                }`}
              >
                {m.label}
              </button>
            );
          })}
        </div>
        <p className="mt-1.5 text-[11px] text-slate-400 leading-snug">
          {activeModeInfo.desc}
        </p>
      </div>

      {/* Composition Framing */}
      <div>
        <h3 className="text-xs font-semibold text-slate-300 mb-1.5">
          Inquadratura Soggetto
        </h3>
        <div
          role="group"
          aria-label="Composizione inquadratura"
          className="grid grid-cols-3 gap-1 p-1 bg-[#0B0F17] border border-[#1E2736] rounded-md"
        >
          {FRAMING_PRESETS.map((preset) => {
            const active = config.framing === preset.id;
            return (
              <button
                key={preset.id}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ ...config, framing: preset.id })}
                className={`py-1.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                  active
                    ? "bg-[#1E2736] text-amber-300"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Calibrated Physics Sliders */}
      <div className="flex flex-col gap-2.5 pt-2 border-t border-[#1E2736]">
        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="slider-smoothness" className="text-slate-300">
              Fluidità Gimbal
            </label>
            <span className="font-mono tabular-nums text-slate-300">
              {Math.round(config.smoothness * 100)}%
            </span>
          </div>
          <input
            id="slider-smoothness"
            type="range"
            min={0}
            max={1}
            step={0.02}
            value={config.smoothness}
            onChange={(e) =>
              onChange({ ...config, smoothness: Number(e.target.value) })
            }
            className="w-full"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="slider-deadzone" className="text-slate-300">
              Zona Morta Stabilizzazione
            </label>
            <span className="font-mono tabular-nums text-slate-300">
              {Math.round(config.deadzone * 100)}%
            </span>
          </div>
          <input
            id="slider-deadzone"
            type="range"
            min={0}
            max={0.12}
            step={0.005}
            value={config.deadzone}
            onChange={(e) =>
              onChange({ ...config, deadzone: Number(e.target.value) })
            }
            className="w-full"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="slider-zoom" className="text-slate-300">
              Zoom Target
            </label>
            <span className="font-mono tabular-nums text-amber-400">
              {config.manualZoom.toFixed(2)}x
            </span>
          </div>
          <input
            id="slider-zoom"
            type="range"
            min={1.1}
            max={3.5}
            step={0.05}
            value={config.manualZoom}
            onChange={(e) =>
              onChange({ ...config, manualZoom: Number(e.target.value) })
            }
            className="w-full"
          />
        </div>

        <div>
          <div className="flex items-center justify-between text-xs mb-1">
            <label htmlFor="slider-lead" className="text-slate-300">
              Anticipo Movimento
            </label>
            <span className="font-mono tabular-nums text-slate-300">
              {config.leadLookAhead.toFixed(2)} s
            </span>
          </div>
          <input
            id="slider-lead"
            type="range"
            min={0}
            max={0.5}
            step={0.02}
            value={config.leadLookAhead}
            onChange={(e) =>
              onChange({ ...config, leadLookAhead: Number(e.target.value) })
            }
            className="w-full"
          />
        </div>
      </div>

      {/* Functional Toggles */}
      <div className="flex flex-col gap-2 pt-2.5 border-t border-[#1E2736]">
        <ToggleRow
          id="toggle-magnetic-cursor"
          label="Puntatore magnetico sull'oggetto"
          description="Il cursore si aggancia e segue il bersaglio nella visuale."
          checked={magneticCursor}
          onChange={onToggleMagneticCursor}
        />
        <ToggleRow
          id="toggle-auto-zoom"
          label="Auto-Zoom cinematografico"
          description="Adatta lo zoom alla dimensione del soggetto."
          checked={config.autoZoom}
          onChange={() => onChange({ ...config, autoZoom: !config.autoZoom })}
        />
        <ToggleRow
          id="toggle-ignore-hud"
          label="Ignora bordi/HUD in Re-ID"
          description="Evita falsi riagganci su minimappe, barre vita o icone agli angoli."
          checked={config.ignoreHudEdges !== false}
          onChange={() =>
            onChange({
              ...config,
              ignoreHudEdges: config.ignoreHudEdges === false,
            })
          }
        />
        <ToggleRow
          id="toggle-thirds-grid"
          label="Griglia regola dei terzi"
          description="Mostra guide ottiche di composizione nel mirino."
          checked={showThirdsGrid}
          onChange={onToggleThirdsGrid}
        />
      </div>
    </div>
  );
}

function AspectSwatchCard({
  view,
  active,
  onRemove,
}: {
  view: MemorizedViewSummary;
  active: boolean;
  onRemove?: () => void;
}) {
  const n = view.previewSize || 6;
  const cells: string[] = [];
  if (!view.previewDataUrl) {
    for (let i = 0; i < n * n; i++) {
      const r = view.previewRgb[i * 3] ?? 20;
      const g = view.previewRgb[i * 3 + 1] ?? 26;
      const b = view.previewRgb[i * 3 + 2] ?? 36;
      cells.push(`rgb(${r},${g},${b})`);
    }
  }

  return (
    <div
      className={`relative flex flex-col items-center p-1 rounded border bg-[#0B0F17] ${
        active
          ? "border-emerald-500/70"
          : view.isUserReference
            ? "border-sky-500/50"
            : "border-[#1E2736]"
      }`}
    >
      {onRemove && (
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Rimuovi ${view.poseLabel}`}
          className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-[#0D1118] border border-slate-600 text-slate-300 hover:text-rose-400 hover:border-rose-400 flex items-center justify-center"
        >
          <X className="w-2.5 h-2.5" />
        </button>
      )}
      {view.previewDataUrl ? (
        <img
          src={view.previewDataUrl}
          alt={view.poseLabel}
          className="w-full aspect-square object-cover rounded-xs"
        />
      ) : (
        <div
          aria-hidden="true"
          className="w-full aspect-square grid rounded-xs overflow-hidden"
          style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}
        >
          {cells.map((bg, idx) => (
            <span key={idx} style={{ backgroundColor: bg }} />
          ))}
        </div>
      )}
      <span className="mt-1 text-[10px] font-medium text-slate-300 truncate max-w-full">
        {view.poseLabel}
      </span>
    </div>
  );
}

function ImpostorSwatchCard({
  entry,
  onRemove,
}: {
  entry: NegativeSummary;
  onRemove: () => void;
}) {
  const n = entry.previewSize || 6;
  const cells: string[] = [];
  if (!entry.previewDataUrl) {
    for (let i = 0; i < n * n; i++) {
      const r = entry.previewRgb[i * 3] ?? 32;
      const g = entry.previewRgb[i * 3 + 1] ?? 20;
      const b = entry.previewRgb[i * 3 + 2] ?? 24;
      cells.push(`rgb(${r},${g},${b})`);
    }
  }

  return (
    <div className="relative flex flex-col items-center p-1 rounded border border-rose-500/45 bg-[#120B0F]">
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Rimuovi impostore ${entry.label}`}
        className="absolute -top-1 -right-1 w-4 h-4 rounded-full bg-[#0D1118] border border-rose-500/60 text-slate-300 hover:text-rose-400 hover:border-rose-400 flex items-center justify-center"
      >
        <X className="w-2.5 h-2.5" />
      </button>
      {entry.previewDataUrl ? (
        <img
          src={entry.previewDataUrl}
          alt={entry.label}
          className="w-full aspect-square object-cover rounded-xs"
        />
      ) : (
        <div
          aria-hidden="true"
          className="w-full aspect-square grid rounded-xs overflow-hidden"
          style={{ gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}
        >
          {cells.map((bg, idx) => (
            <span key={idx} style={{ backgroundColor: bg }} />
          ))}
        </div>
      )}
      <span className="mt-0.5 text-[9px] font-mono text-rose-300 truncate max-w-full">
        {entry.label}
        {entry.hitCount > 1 ? ` ×${entry.hitCount}` : ""}
      </span>
    </div>
  );
}

function ToggleRow({
  id,
  label,
  description,
  checked,
  onChange,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: () => void;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <label htmlFor={id} className="cursor-pointer">
        <div className="text-xs font-medium text-slate-200">{label}</div>
        <div className="text-[11px] text-slate-400 mt-0.5">{description}</div>
      </label>
      <button
        id={id}
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={onChange}
        className={`relative shrink-0 w-9 h-5 rounded-full transition-colors mt-0.5 ${
          checked ? "bg-amber-500" : "bg-[#243044]"
        }`}
      >
        <span
          className={`block w-3.5 h-3.5 rounded-full bg-white transition-transform ${
            checked ? "translate-x-4.5" : "translate-x-1"
          }`}
        />
      </button>
    </div>
  );
}
