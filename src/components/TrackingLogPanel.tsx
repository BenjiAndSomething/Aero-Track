import { useMemo, useState } from "react";
import { Download, FileSpreadsheet, FolderPlus, RotateCcw, Trash2 } from "lucide-react";
import {
  computeSessionSummary,
  exportSessionToCsv,
  exportSessionToJson,
  filterEventsByWindow,
  filterSamplesByWindow,
  formatElapsedTime,
  TRACKING_BOX_LEGEND,
  type LogWindowMinutes,
  type TrackingBoxStateCode,
  type TrackingEventKind,
  type TrackingSessionState,
} from "../engine/trackingLog";
import {
  savedSessionToTrackingState,
  type SavedSessionRecord,
} from "../engine/profileStore";

interface TrackingLogPanelProps {
  session: TrackingSessionState;
  archivedSessions: SavedSessionRecord[];
  windowMinutes: LogWindowMinutes;
  onChangeWindowMinutes: (w: LogWindowMinutes) => void;
  onStartNewSession: () => void;
  onDeleteArchivedSession: (sessionId: string) => void;
  onResetLog: () => void;
}

type EventFilter = "all" | "state" | "learning" | "error";

const WINDOW_OPTIONS: Array<{ value: LogWindowMinutes; label: string }> = [
  { value: 1, label: "1 min" },
  { value: 5, label: "5 min" },
  { value: 15, label: "15 min" },
  { value: 0, label: "Tutto" },
];

const STATE_COLOR_MAP: Record<TrackingBoxStateCode, string> = {
  idle: "#64748B",
  optimal: "#10B981",
  warning: "#F59E0B",
  learning: "#38BDF8",
  searching: "#F97316",
  error: "#F43F5E",
  override: "#A78BFA",
};

function triggerDownload(content: string, filename: string, mime: string) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function TrackingLogPanel({
  session: liveSession,
  archivedSessions,
  windowMinutes,
  onChangeWindowMinutes,
  onStartNewSession,
  onDeleteArchivedSession,
  onResetLog,
}: TrackingLogPanelProps) {
  const [eventFilter, setEventFilter] = useState<EventFilter>("all");
  const [selectedSessionId, setSelectedSessionId] = useState<string>("live");

  const activeArchived = useMemo(
    () =>
      selectedSessionId === "live"
        ? null
        : archivedSessions.find((s) => s.sessionId === selectedSessionId) ?? null,
    [archivedSessions, selectedSessionId]
  );

  const session = useMemo(
    () =>
      activeArchived ? savedSessionToTrackingState(activeArchived) : liveSession,
    [activeArchived, liveSession]
  );

  const isViewingArchived = Boolean(activeArchived);

  const refNow =
    session.samples.length > 0
      ? session.samples[session.samples.length - 1].ts
      : session.startedAt;

  const windowedSamples = useMemo(
    () => filterSamplesByWindow(session.samples, windowMinutes, refNow),
    [session.samples, windowMinutes, refNow]
  );

  const windowedEvents = useMemo(
    () => filterEventsByWindow(session.events, windowMinutes, refNow),
    [session.events, windowMinutes, refNow]
  );

  const summary = useMemo(
    () => computeSessionSummary(windowedSamples, windowedEvents),
    [windowedSamples, windowedEvents]
  );

  const filteredEvents = useMemo(() => {
    const rev = [...windowedEvents].reverse();
    if (eventFilter === "all") return rev;
    if (eventFilter === "error") {
      return rev.filter((e) => e.kind === "error" || e.kind === "warning");
    }
    return rev.filter((e) => e.kind === (eventFilter as TrackingEventKind));
  }, [windowedEvents, eventFilter]);

  // SVG chart paths for multi-minute tracking results
  const chartW = 316;
  const chartH = 92;
  const padX = 4;
  const padY = 8;
  const bandH = 8;
  const innerW = chartW - padX * 2;
  const innerH = chartH - padY * 2 - bandH - 4;

  const maxPts = 120;
  const chartSamples = useMemo(() => {
    if (windowedSamples.length <= maxPts) return windowedSamples;
    const step = windowedSamples.length / maxPts;
    const out = [];
    for (let i = 0; i < maxPts; i++) {
      out.push(windowedSamples[Math.floor(i * step)]);
    }
    return out;
  }, [windowedSamples]);

  const mapX = (i: number) =>
    padX + (i / Math.max(1, chartSamples.length - 1)) * innerW;
  const mapConfY = (c: number) =>
    padY + innerH - Math.max(0, Math.min(1, c)) * innerH;
  const mapScaleY = (sc: number) => {
    const norm = Math.max(0, Math.min(1, (sc - 0.4) / 2.0));
    return padY + innerH - norm * innerH;
  };

  const confPath = chartSamples
    .map((s, i) => `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapConfY(s.confidence).toFixed(1)}`)
    .join(" ");

  const scalePath = chartSamples
    .map((s, i) => `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapScaleY(s.scaleRatio).toFixed(1)}`)
    .join(" ");

  const safeSlug = `${session.profileName}-${session.sessionName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 42);

  const handleExportCsv = () => {
    const csv = exportSessionToCsv(windowedSamples, windowedEvents, {
      profileName: session.profileName,
      appName: session.appName,
      sessionName: session.sessionName,
    });
    const suffix = windowMinutes === 0 ? "all" : `${windowMinutes}m`;
    triggerDownload(
      csv,
      `aerotrack-${safeSlug || "session"}-${suffix}.csv`,
      "text/csv;charset=utf-8"
    );
  };

  const handleExportJson = () => {
    const json = exportSessionToJson(
      { ...session, samples: windowedSamples, events: windowedEvents },
      summary
    );
    const suffix = windowMinutes === 0 ? "all" : `${windowMinutes}m`;
    triggerDownload(
      json,
      `aerotrack-${safeSlug || "session"}-${suffix}.json`,
      "application/json;charset=utf-8"
    );
  };

  return (
    <div className="flex flex-col gap-4 text-sm">
      {/* Header + Separated Per-Session Selector + Multi-Minute Time Window */}
      <section className="flex flex-col gap-2.5 pb-3.5 border-b border-[#1E2736]">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold text-slate-300 tracking-tight">
            Log Separati per Sessione
          </h2>
          <span className="font-mono text-[11px] tabular-nums text-slate-400">
            {formatElapsedTime(summary.durationSec)} · {summary.sampleCount} camp.
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          <select
            aria-label="Seleziona sessione log"
            value={isViewingArchived ? activeArchived!.sessionId : "live"}
            onChange={(e) => setSelectedSessionId(e.target.value)}
            className="flex-1 min-w-0 px-2 py-1.5 text-[11px] font-medium bg-[#0D1118] border border-[#243044] rounded-md text-slate-100 focus:outline-none focus:border-amber-400/70"
          >
            <option value="live">
              ● Live — {liveSession.profileName} ({liveSession.sessionName})
            </option>
            {archivedSessions.map((rec) => (
              <option key={rec.sessionId} value={rec.sessionId}>
                [{rec.profileName}] {rec.sessionName} · {formatElapsedTime(rec.summary.durationSec)} · {rec.summary.lockPercent}%
              </option>
            ))}
          </select>

          {isViewingArchived ? (
            <button
              type="button"
              onClick={() => {
                onDeleteArchivedSession(activeArchived!.sessionId);
                setSelectedSessionId("live");
              }}
              aria-label="Elimina sessione archiviata"
              title="Elimina questa sessione dal registro"
              className="p-1.5 text-slate-400 hover:text-rose-400 bg-[#0D1118] hover:bg-rose-500/10 border border-[#243044] rounded-md transition-colors"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              type="button"
              onClick={onStartNewSession}
              title="Archivia il log attuale e inizia una nuova sessione separata"
              className="inline-flex items-center gap-1 px-2 py-1.5 text-[11px] font-semibold text-amber-300 bg-[#0D1118] hover:bg-[#1A2232] border border-[#243044] rounded-md transition-colors whitespace-nowrap"
            >
              <FolderPlus className="w-3.5 h-3.5" />
              Nuova
            </button>
          )}
        </div>

        <div className="flex items-center justify-between text-[10.5px] font-mono text-slate-400">
          <span className="truncate">
            Profilo: <strong className="text-slate-200">{session.profileName}</strong> · {session.appName}
          </span>
          <span className="shrink-0 text-slate-500">
            {archivedSessions.length} arch.
          </span>
        </div>

        <div
          role="group"
          aria-label="Finestra temporale log"
          className="grid grid-cols-4 gap-1.5"
        >
          {WINDOW_OPTIONS.map((opt) => {
            const active = windowMinutes === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                aria-pressed={active}
                onClick={() => onChangeWindowMinutes(opt.value)}
                className={`py-1.5 text-[11px] font-semibold rounded border transition-colors ${
                  active
                    ? "bg-amber-400/15 border-amber-400 text-amber-300"
                    : "bg-[#0D1118] border-[#1E2736] text-slate-400 hover:text-slate-200"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </section>

      {/* 4 Crisp KPI Readouts */}
      <section className="grid grid-cols-2 gap-2.5 pb-3.5 border-b border-[#1E2736]">
        <div className="p-2.5 rounded-md bg-[#0D1118] border border-[#1E2736]">
          <span className="text-[11px] text-slate-400 block">Tempo Agganciato</span>
          <span className="font-mono text-base font-semibold tabular-nums text-emerald-400">
            {summary.activeSampleCount > 0 ? `${summary.lockPercent}%` : "--"}
          </span>
          <span className="text-[10px] font-mono text-slate-500 block mt-0.5">
            Ott. {summary.optimalPercent}% · Perso {summary.lostPercent}%
          </span>
        </div>

        <div className="p-2.5 rounded-md bg-[#0D1118] border border-[#1E2736]">
          <span className="text-[11px] text-slate-400 block">Confidenza Media</span>
          <span className="font-mono text-base font-semibold tabular-nums text-slate-100">
            {summary.activeSampleCount > 0
              ? `${Math.round(summary.avgConfidence * 100)}%`
              : "--%"}
          </span>
          <span className="text-[10px] font-mono text-slate-500 block mt-0.5">
            Min {Math.round(summary.minConfidence * 100)}% · Max{" "}
            {Math.round(summary.maxConfidence * 100)}%
          </span>
        </div>

        <div className="p-2.5 rounded-md bg-[#0D1118] border border-[#1E2736]">
          <span className="text-[11px] text-slate-400 block">Scala Soggetto</span>
          <span className="font-mono text-base font-semibold tabular-nums text-sky-400">
            {summary.avgScale.toFixed(2)}x
          </span>
          <span className="text-[10px] font-mono text-slate-500 block mt-0.5">
            {summary.minScale.toFixed(2)}x – {summary.maxScale.toFixed(2)}x
          </span>
        </div>

        <div className="p-2.5 rounded-md bg-[#0D1118] border border-[#1E2736]">
          <span className="text-[11px] text-slate-400 block">Eventi &amp; Errori</span>
          <span className="font-mono text-base font-semibold tabular-nums text-amber-400">
            {summary.errorCount + summary.warningCount}
          </span>
          <span className="text-[10px] font-mono text-slate-500 block mt-0.5">
            {summary.errorCount} err · {summary.learningCount} viste AI
          </span>
        </div>
      </section>

      {/* Multi-Minute Graphical Chart (Confidence + Scale + Color State Band) */}
      <section className="flex flex-col gap-2 pb-3.5 border-b border-[#1E2736]">
        <div className="flex items-center justify-between text-[11px]">
          <span className="font-semibold text-slate-300">
            Grafico Prestazioni ({windowMinutes === 0 ? "Sessione" : `Ultimi ${windowMinutes} min`})
          </span>
          <div className="flex items-center gap-2 font-mono text-[10px]">
            <span className="text-emerald-400">Conf%</span>
            <span className="text-sky-400">Scala</span>
          </div>
        </div>

        <div className="rounded-md bg-[#0D1118] border border-[#1E2736] p-2">
          {chartSamples.length < 2 ? (
            <div className="h-[88px] flex items-center justify-center text-[11px] text-slate-500 text-center px-3">
              Aggancia un soggetto per registrare l&apos;andamento nel tempo.
            </div>
          ) : (
            <svg
              viewBox={`0 0 ${chartW} ${chartH}`}
              className="w-full h-[88px] block"
              role="img"
              aria-label="Grafico sessione tracking di confidenza, scala e stati nel tempo"
            >
              {/* Reference lines: 100%, 75% (optimal gate), 50% */}
              <line
                x1={padX}
                y1={mapConfY(0.76)}
                x2={chartW - padX}
                y2={mapConfY(0.76)}
                stroke="#1E2736"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
              <line
                x1={padX}
                y1={mapConfY(0.5)}
                x2={chartW - padX}
                y2={mapConfY(0.5)}
                stroke="#161E2B"
                strokeWidth="1"
              />

              {/* Scale ratio curve (sky) */}
              <path
                d={scalePath}
                fill="none"
                stroke="#38BDF8"
                strokeOpacity="0.7"
                strokeWidth="1.4"
              />

              {/* Confidence curve (emerald) */}
              <path
                d={confPath}
                fill="none"
                stroke="#10B981"
                strokeWidth="1.9"
              />

              {/* Color-coded state strip along the bottom matching bounding box colors */}
              {chartSamples.map((s, idx) => {
                const segW = innerW / Math.max(1, chartSamples.length);
                return (
                  <rect
                    key={`${s.ts}-${idx}`}
                    x={padX + idx * segW}
                    y={chartH - bandH - 2}
                    width={Math.max(1.5, segW + 0.5)}
                    height={bandH}
                    fill={STATE_COLOR_MAP[s.boxStateCode]}
                    opacity={s.status === "idle" ? 0.35 : 0.9}
                  />
                );
              })}
            </svg>
          )}
        </div>

        {/* Dynamic Bounding Box Color Legend */}
        <div className="grid grid-cols-3 gap-x-2 gap-y-1 text-[10px] text-slate-400">
          {TRACKING_BOX_LEGEND.map((item) => (
            <div key={item.code} className="flex items-center gap-1.5 min-w-0">
              <span
                className="w-2.5 h-1.5 rounded-[1px] shrink-0"
                style={{ backgroundColor: item.strokeHex }}
              />
              <span className="truncate">{item.label}</span>
            </div>
          ))}
        </div>
      </section>

      {/* Filterable Metadata Event Log */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-slate-300">
            Registro Metadati ({filteredEvents.length})
          </h3>
          <div role="group" aria-label="Filtro eventi log" className="flex gap-1">
            {(
              [
                { id: "all", label: "Tutti" },
                { id: "state", label: "Stati" },
                { id: "learning", label: "Viste" },
                { id: "error", label: "Errori" },
              ] as Array<{ id: EventFilter; label: string }>
            ).map((f) => {
              const active = eventFilter === f.id;
              return (
                <button
                  key={f.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setEventFilter(f.id)}
                  className={`px-1.5 py-0.5 text-[10px] font-medium rounded border transition-colors ${
                    active
                      ? "bg-amber-400/15 border-amber-400 text-amber-300"
                      : "bg-[#0D1118] border-[#1E2736] text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {f.label}
                </button>
              );
            })}
          </div>
        </div>

        <div className="max-h-[210px] overflow-y-auto flex flex-col gap-1.5 pr-0.5">
          {filteredEvents.length === 0 ? (
            <p className="text-[11px] text-slate-500 py-4 text-center bg-[#0D1118] border border-[#1E2736] rounded-md">
              Nessun evento registrato in questa finestra temporale.
            </p>
          ) : (
            filteredEvents.slice(0, 80).map((ev) => (
              <div
                key={ev.id}
                className="flex flex-col gap-0.5 px-2.5 py-2 rounded-md bg-[#0D1118] border border-[#1E2736]"
                style={{
                  borderLeftWidth: "3px",
                  borderLeftColor: STATE_COLOR_MAP[ev.boxStateCode],
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-slate-100 truncate">
                    {ev.title}
                  </span>
                  <span className="font-mono text-[10px] tabular-nums text-slate-500 shrink-0">
                    {ev.timeLabel}
                  </span>
                </div>
                <p className="text-[10px] text-slate-400 leading-snug">
                  {ev.detail}
                </p>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[9.5px] tabular-nums text-slate-500 pt-0.5">
                  <span>Conf {Math.round(ev.confidence * 100)}%</span>
                  <span>·</span>
                  <span>Scala {ev.scaleRatio.toFixed(2)}x</span>
                  <span>·</span>
                  <span>
                    Pos {Math.round(ev.targetX * 100)},{Math.round(ev.targetY * 100)}
                  </span>
                  <span>·</span>
                  <span>{ev.speedPxPerSec}px/s</span>
                  <span>·</span>
                  <span>Mem {ev.memoryCount}/16</span>
                </div>
              </div>
            ))
          )}
        </div>

        {/* Export & Clear Actions */}
        <div className="grid grid-cols-3 gap-1.5 pt-1">
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={windowedSamples.length === 0 && windowedEvents.length === 0}
            className="inline-flex items-center justify-center gap-1 py-1.5 px-2 text-[11px] font-semibold rounded-md border border-[#1E2736] bg-[#0D1118] hover:bg-[#161E2C] text-slate-200 disabled:opacity-40 transition-colors"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            CSV
          </button>
          <button
            type="button"
            onClick={handleExportJson}
            disabled={windowedSamples.length === 0 && windowedEvents.length === 0}
            className="inline-flex items-center justify-center gap-1 py-1.5 px-2 text-[11px] font-semibold rounded-md border border-[#1E2736] bg-[#0D1118] hover:bg-[#161E2C] text-slate-200 disabled:opacity-40 transition-colors"
          >
            <Download className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            JSON
          </button>
          <button
            type="button"
            onClick={
              isViewingArchived
                ? () => {
                    onDeleteArchivedSession(activeArchived!.sessionId);
                    setSelectedSessionId("live");
                  }
                : onResetLog
            }
            disabled={
              !isViewingArchived &&
              session.samples.length === 0 &&
              session.events.length === 0
            }
            className="inline-flex items-center justify-center gap-1 py-1.5 px-2 text-[11px] font-semibold rounded-md border border-[#1E2736] bg-[#0D1118] hover:bg-[#161E2C] text-slate-300 disabled:opacity-40 transition-colors"
          >
            <RotateCcw className="w-3.5 h-3.5 shrink-0" />
            {isViewingArchived ? "Elimina" : "Azzera"}
          </button>
        </div>
      </section>
    </div>
  );
}
