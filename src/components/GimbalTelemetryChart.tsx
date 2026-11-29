import type { TelemetrySnapshot } from "../types/tracking";

export interface TelemetryPoint {
  panDeg: number;
  tiltDeg: number;
  confidence: number;
}

interface GimbalTelemetryChartProps {
  history: TelemetryPoint[];
  latest: TelemetrySnapshot;
}

export function GimbalTelemetryChart({
  history,
  latest,
}: GimbalTelemetryChartProps) {
  const width = 640;
  const height = 84;
  const padX = 4;
  const padY = 8;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const maxPoints = 60;
  const pts = history.length > 0 ? history : [{ panDeg: 0, tiltDeg: 0, confidence: 0 }];

  const mapX = (i: number) =>
    padX + (i / Math.max(1, maxPoints - 1)) * innerW;
  const mapAngleY = (deg: number) => {
    const norm = Math.max(-1, Math.min(1, deg / 40));
    return padY + innerH * 0.5 - norm * (innerH * 0.44);
  };
  const mapConfY = (conf: number) =>
    padY + innerH - Math.max(0, Math.min(1, conf)) * innerH;

  const panPath = pts
    .map((p, i) => `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapAngleY(p.panDeg).toFixed(1)}`)
    .join(" ");
  const tiltPath = pts
    .map((p, i) => `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapAngleY(p.tiltDeg).toFixed(1)}`)
    .join(" ");
  const confPath = pts
    .map((p, i) => `${i === 0 ? "M" : "L"}${mapX(i).toFixed(1)},${mapConfY(p.confidence).toFixed(1)}`)
    .join(" ");

  return (
    <section
      aria-label="Andamento assi gimbal e confidenza"
      className="bg-[#0D1118] border border-[#1E2736] rounded-lg px-4 py-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2 text-xs">
        <span className="font-semibold text-slate-300">
          Risposta Assi Gimbal in Tempo Reale
        </span>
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
            Lock {latest.status === "idle" ? "--" : `${Math.round(latest.confidence * 100)}%`}
          </span>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-[76px] block"
        role="img"
        aria-label="Grafico continuo di Pan, Tilt e confidenza tracking"
      >
        {/* Horizontal zero baseline and +-20 deg reference lines */}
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

        {/* Confidence curve (subtle emerald) */}
        <path
          d={confPath}
          fill="none"
          stroke="#10B981"
          strokeOpacity="0.45"
          strokeWidth="1.5"
          strokeDasharray="4 3"
        />
        {/* Tilt curve (sky) */}
        <path
          d={tiltPath}
          fill="none"
          stroke="#38BDF8"
          strokeWidth="1.6"
        />
        {/* Pan curve (amber primary) */}
        <path
          d={panPath}
          fill="none"
          stroke="#F59E0B"
          strokeWidth="2"
        />
      </svg>
    </section>
  );
}
