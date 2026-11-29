import { useMemo, useState } from "react";
import type { TelemetrySnapshot } from "../types/tracking";
import {
  computeSessionSummary,
  filterEventsByWindow,
  filterSamplesByWindow,
  formatElapsedTime,
  TRACKING_BOX_LEGEND,
  type LogWindowMinutes,
  type TrackingBoxStateCode,
  type TrackingSessionState,
} from "../engine/trackingLog";

export interface TelemetryPoint {
  panDeg: number;
  tiltDeg: number;
  confidence: number;
}

interface GimbalTelemetryChartProps {
  history: TelemetryPoint[];
  latest: TelemetrySnapshot;
  session: TrackingSessionState;
  windowMinutes: LogWindowMinutes;
  onChangeWindowMinutes: (w: LogWindowMinutes) => void;
}

const STATE_HEX: Record<TrackingBoxStateCode, string> = {
  idle: "#64748B",
  optimal: "#10B981",
  warning: "#F59E0B",
  learning: "#38BDF8",
  searching: "#F97316",
  error: "#F43F5E",
  override: "#A78BFA",
};

export function GimbalTelemetryChart({
  history,
  latest,
  session,
  windowMinutes,
  onChangeWindowMinutes,
}: GimbalTelemetryChartProps) {
  const [viewMode, setViewMode] = useState<"live" | "session">("live");

  const width = 640;
  const height = 84;
  const padX = 4;
  const padY = 8;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const maxPoints = 60;
  const pts =
    history.length > 0
      ? history
      : [{ panDeg: 0, tiltDeg: 0, confidence: 0 }];

  const mapX = (i: number) =>
    padX + (i / Math.max(1, maxPoints - 1)) * innerW;
  const mapAngleY = (deg: number) => {
    const norm = Math.max(-1, Math.min(1, deg / 40));
    return padY + innerH * 0.5 - norm * (innerH * 0.44);
  };
  const mapConfY = (conf: number) =>
    padY + innerH - Math.max(0, Math.min(1, conf)) * innerH;

  const panPath = pts
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapAngleY(p.panDeg).toFixed(1)}`
    )
    .join(" ");
  const tiltPath = pts
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapAngleY(p.tiltDeg).toFixed(1)}`
    )
    .join(" ");
  const confPath = pts
    .map(
      (p, i) =>
        `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapConfY(p.confidence).toFixed(1)}`
    )
    .join(" ");

  // Multi-minute session chart data
  const refNow =
    session.samples.length > 0
      ? session.samples[session.samples.length - 1].ts
      : session.startedAt;

  const sessionSamples = useMemo(() => {
    const filtered = filterSamplesByWindow(
      session.samples,
      windowMinutes,
      refNow
    );
    if (filtered.length <= 180) return filtered;
    const step = filtered.length / 180;
    const out = [];
    for (let i = 0; i < 180; i++) {
      out.push(filtered[Math.floor(i * step)]);
    }
    return out;
  }, [session.samples, windowMinutes, refNow]);

  const sessionEvents = useMemo(
    () => filterEventsByWindow(session.events, windowMinutes, refNow),
    [session.events, windowMinutes, refNow]
  );

  const summary = useMemo(
    () => computeSessionSummary(sessionSamples, sessionEvents),
    [sessionSamples, sessionEvents]
  );

  const bandH = 8;
  const sInnerH = innerH - bandH - 4;
  const mapSX = (i: number) =>
    padX + (i / Math.max(1, sessionSamples.length - 1)) * innerW;
  const mapSConfY = (c: number) =>
    padY + sInnerH - Math.max(0, Math.min(1, c)) * sInnerH;
  const mapSScaleY = (sc: number) => {
    const norm = Math.max(0, Math.min(1, (sc - 0.4) / 2.0));
    return padY + sInnerH - norm * sInnerH;
  };

  const sessionConfPath = sessionSamples
    .map(
      (s, i) =>
        `${i === 0 ? "M" : "L"}${mapSX(i).toFixed(1)},${mapSConfY(s.confidence).toFixed(1)}`
    )
    .join(" ");
  const sessionScalePath = sessionSamples
    .map(
      (s, i) =>
        `${i === 0 ? "M" : "L"}${mapSX(i).toFixed(1)},${mapSScaleY(s.scaleRatio).toFixed(1)}`
    )
    .join(" ");

  return (
    <section
      aria-label="Andamento assi gimbal e log grafico sessione"
      className="bg-[#0D1118] border border-[#1E2736] rounded-lg px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2 text-xs">
        <div className="flex items-center gap-2">
          <div
            role="group"
            aria-label="Modalità grafico telemetria"
            className="inline-flex rounded border border-[#1E2736] bg-[#090C11] p-0.5"
          >
            <button
              type="button"
              aria-pressed={viewMode === "live"}
              onClick={() => setViewMode("live")}
              className={`px-2 py-0.5 text-[11px] font-semibold rounded-[3px] transition-colors ${
                viewMode === "live"
                  ? "bg-[#1A2332] text-amber-400"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Assi Live
            </button>
            <button
              type="button"
              aria-pressed={viewMode === "session"}
              onClick={() => setViewMode("session")}
              className={`px-2 py-0.5 text-[11px] font-semibold rounded-[3px] transition-colors ${
                viewMode === "session"
                  ? "bg-[#1A2332] text-emerald-400"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              Storico Minuti
            </button>
          </div>

          {viewMode === "session" && (
            <div
              role="group"
              aria-label="Intervallo minuti grafico"
              className="inline-flex items-center gap-1"
            >
              {([1, 5, 15, 0] as LogWindowMinutes[]).map((w) => (
                <button
                  key={w}
                  type="button"
                  aria-pressed={windowMinutes === w}
                  onClick={() => onChangeWindowMinutes(w)}
                  className={`px-1.5 py-0.5 text-[10px] font-mono rounded border transition-colors ${
                    windowMinutes === w
                      ? "bg-emerald-500/15 border-emerald-500/70 text-emerald-300"
                      : "bg-[#090C11] border-[#1E2736] text-slate-400 hover:text-slate-200"
                  }`}
                >
                  {w === 0 ? "Tutto" : `${w}m`}
                </button>
              ))}
            </div>
          )}
        </div>

        {viewMode === "live" ? (
          <div className="flex items-center gap-3 font-mono tabular-nums text-[11px] text-slate-400">
            <span className="text-amber-400">
              Pan {latest.panDeg >= 0 ? "+" : ""}
              {latest.panDeg.toFixed(1)}°
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-sky-400">
              Tilt {latest.tiltDeg >= 0 ? "+" : ""}
              {latest.tiltDeg.toFixed(1)}°
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-emerald-400">
              Lock{" "}
              {latest.status === "idle"
                ? "--"
                : `${Math.round(latest.confidence * 100)}%`}
            </span>
          </div>
        ) : (
          <div className="flex items-center gap-2.5 font-mono tabular-nums text-[11px] text-slate-400">
            <span className="text-emerald-400">
              Aggancio {summary.activeSampleCount > 0 ? `${summary.lockPercent}%` : "--"}
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-sky-400">
              Scala {summary.avgScale.toFixed(2)}x
            </span>
            <span aria-hidden="true">·</span>
            <span className="text-rose-400">
              Err {summary.errorCount}
            </span>
            <span aria-hidden="true">·</span>
            <span>{formatElapsedTime(summary.durationSec)}</span>
          </div>
        )}
      </div>

      {viewMode === "live" ? (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-[76px] block"
          role="img"
          aria-label="Grafico continuo di Pan, Tilt e confidenza tracking"
        >
          <line
            x1={padX}
            y1={padY + innerH * 0.5}
            x2={width - padX}
            y2={padY + innerH * 0.5}
            stroke="#1E2736"
            strokeWidth="1"
          />
          <line
            x1={padX}
            y1={padY + innerH * 0.25}
            x2={width - padX}
            y2={padY + innerH * 0.25}
            stroke="#161E2B"
            strokeDasharray="3 4"
            strokeWidth="1"
          />
          <line
            x1={padX}
            y1={padY + innerH * 0.75}
            x2={width - padX}
            y2={padY + innerH * 0.75}
            stroke="#161E2B"
            strokeDasharray="3 4"
            strokeWidth="1"
          />
          <path
            d={confPath}
            fill="none"
            stroke="#10B981"
            strokeOpacity="0.45"
            strokeWidth="1.5"
            strokeDasharray="4 3"
          />
          <path d={tiltPath} fill="none" stroke="#38BDF8" strokeWidth="1.6" />
          <path d={panPath} fill="none" stroke="#F59E0B" strokeWidth="2" />
        </svg>
      ) : sessionSamples.length < 2 ? (
        <div className="h-[76px] flex items-center justify-center text-xs text-slate-500">
          In attesa di campioni di tracking per tracciare lo storico multi-minuto...
        </div>
      ) : (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-[76px] block"
          role="img"
          aria-label="Grafico storico multi-minuto di confidenza, scala e stati del tracking"
        >
          <line
            x1={padX}
            y1={mapSConfY(0.76)}
            x2={width - padX}
            y2={mapSConfY(0.76)}
            stroke="#1E2736"
            strokeDasharray="3 4"
            strokeWidth="1"
          />
          <line
            x1={padX}
            y1={mapSConfY(0.5)}
            x2={width - padX}
            y2={mapSConfY(0.5)}
            stroke="#161E2B"
            strokeWidth="1"
          />
          <path
            d={sessionScalePath}
            fill="none"
            stroke="#38BDF8"
            strokeOpacity="0.72"
            strokeWidth="1.5"
          />
          <path
            d={sessionConfPath}
            fill="none"
            stroke="#10B981"
            strokeWidth="2"
          />
          {sessionSamples.map((s, idx) => {
            const segW = innerW / Math.max(1, sessionSamples.length);
            return (
              <rect
                key={`${s.ts}-${idx}`}
                x={padX + idx * segW}
                y={height - bandH - 2}
                width={Math.max(2, segW + 0.5)}
                height={bandH}
                fill={STATE_HEX[s.boxStateCode]}
                opacity={s.status === "idle" ? 0.3 : 0.92}
              />
            );
          })}
        </svg>
      )}

      {/* Compact Semantic Reticle Color Legend */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mt-2 pt-2 border-t border-[#161E2B] text-[10px] text-slate-400">
        <span className="font-medium text-slate-500">Colori riquadro:</span>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {TRACKING_BOX_LEGEND.map((item) => (
            <span key={item.code} className="inline-flex items-center gap-1.5">
              <span
                className="inline-block w-2.5 h-1.5 rounded-[1px]"
                style={{ backgroundColor: item.strokeHex }}
              />
              {item.label}
            </span>
          ))}
        </div>
      </div>
    </section>
  );
}
