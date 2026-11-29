import React, { useState } from "react";
import { Crosshair, Loader2, RefreshCw, ScanSearch } from "lucide-react";
import type { GimbalMode, NormalizedBox } from "../engine/gimbalPhysics";
import type { AiDetectedTarget } from "../types/tracking";

interface AiVisionPanelProps {
  onCaptureFrame: () => string | null;
  targets: AiDetectedTarget[];
  onTargetsUpdated: (targets: AiDetectedTarget[]) => void;
  onLockTarget: (box: NormalizedBox, label: string) => void;
  onApplyRecommendedMode: (mode: GimbalMode) => void;
}

const VALID_MODES: GimbalMode[] = ["activeTrack", "panFollow", "fpv", "lock"];

export function AiVisionPanel({
  onCaptureFrame,
  targets,
  onTargetsUpdated,
  onLockTarget,
  onApplyRecommendedMode,
}: AiVisionPanelProps) {
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [directorNote, setDirectorNote] = useState<string | null>(null);
  const [recommendedMode, setRecommendedMode] = useState<GimbalMode | null>(
    null
  );

  const runDetection = async (autoLockFirst: boolean) => {
    setError(null);
    const frameBase64 = onCaptureFrame();
    if (!frameBase64) {
      setError("Nessun fotogramma disponibile dal sensore video.");
      return;
    }

    setLoading(true);
    try {
      const response = await fetch("/api/ai/detect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          imageBase64: frameBase64,
          mimeType: "image/jpeg",
          query: query.trim(),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || "Errore durante l'analisi visiva.");
      }

      const detected = (data.targets ?? []) as AiDetectedTarget[];
      onTargetsUpdated(detected);
      setDirectorNote(data.directorNote ?? null);

      const rec = VALID_MODES.includes(data.recommendedMode)
        ? (data.recommendedMode as GimbalMode)
        : null;
      setRecommendedMode(rec);

      if (autoLockFirst && detected.length > 0) {
        onLockTarget(detected[0].box, detected[0].label);
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Impossibile completare il riconoscimento AI."
      );
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    runDetection(Boolean(query.trim()));
  };

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-xs font-semibold text-slate-300 mb-1">
          Riconoscimento e Aggancio AI
        </h2>
        <p className="text-xs text-slate-400 leading-relaxed">
          Analizza il fotogramma attivo per individuare personaggi o oggetti e agganciare automaticamente il gimbal.
        </p>
      </div>

      <form onSubmit={handleSubmit} className="flex flex-col gap-2.5">
        <label htmlFor="ai-target-query" className="text-xs text-slate-300">
          Cerca un soggetto specifico (opzionale)
        </label>
        <input
          id="ai-target-query"
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Es. auto sportiva rossa, ciclista, pallone..."
          className="w-full px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 bg-[#0B0F17] border border-[#243044] focus:border-amber-500 focus:outline-none rounded-md"
        />

        <div className="flex items-center gap-2">
          <button
            type="submit"
            disabled={loading}
            className="flex-1 inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap"
          >
            {loading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <ScanSearch className="w-3.5 h-3.5" />
            )}
            {query.trim() ? "Trova e Aggancia" : "Scansiona Scena"}
          </button>

          <button
            type="button"
            disabled={loading}
            onClick={() => runDetection(true)}
            title="Riaggancia automaticamente il soggetto principale"
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-200 bg-[#1A2232] hover:bg-[#232E42] disabled:opacity-50 border border-[#2A364B] rounded-md transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            Riaggancia
          </button>
        </div>
      </form>

      {error && (
        <div
          role="alert"
          className="p-3 text-xs text-rose-200 bg-rose-950/50 border border-rose-500/40 rounded-md"
        >
          {error}
        </div>
      )}

      {directorNote && (
        <div className="p-3 bg-[#0D121B] border border-[#1E2736] rounded-md">
          <div className="text-[11px] font-semibold text-amber-400 mb-1">
            Nota di Regia AI
          </div>
          <p className="text-xs text-slate-200 leading-relaxed">
            {directorNote}
          </p>
          {recommendedMode && (
            <button
              type="button"
              onClick={() => onApplyRecommendedMode(recommendedMode)}
              className="mt-2 text-xs font-medium text-amber-400 hover:text-amber-300 underline underline-offset-4"
            >
              Applica modalità consigliata ({recommendedMode})
            </button>
          )}
        </div>
      )}

      {/* Detected Subjects List */}
      <div className="pt-2 border-t border-[#1E2736]">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-xs font-semibold text-slate-300">
            Soggetti Rilevati
          </h3>
          <span className="text-xs font-mono tabular-nums text-slate-400">
            {targets.length}
          </span>
        </div>

        {targets.length === 0 ? (
          <p className="text-xs text-slate-500 py-4 text-center">
            Avvia una scansione per elencare tutti i soggetti agganciabili nel fotogramma corrente.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-[#1E2736] border border-[#1E2736] rounded-md overflow-hidden">
            {targets.map((target) => (
              <li key={target.id} className="bg-[#0D1118]">
                <button
                  type="button"
                  onClick={() => onLockTarget(target.box, target.label)}
                  className="w-full flex items-center justify-between gap-3 px-3 py-2.5 text-left hover:bg-[#161E2C] transition-colors"
                >
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-slate-100 truncate">
                      {target.label}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      {target.category} · {Math.round(target.confidence * 100)}%
                    </div>
                  </div>
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400 shrink-0">
                    <Crosshair className="w-3.5 h-3.5" />
                    Segui
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
