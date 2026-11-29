import React, { useEffect, useRef, useState } from "react";
import { Loader2, Mic, Send, Square, Upload } from "lucide-react";
import type { VoiceCommandResult, VoiceLogEntry } from "../types/tracking";

interface VoiceDirectorPanelProps {
  onCaptureFrame: () => string | null;
  onApplyCommand: (cmd: VoiceCommandResult) => void;
}

export function VoiceDirectorPanel({
  onCaptureFrame,
  onApplyCommand,
}: VoiceDirectorPanelProps) {
  const [isRecording, setIsRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [autoExecute, setAutoExecute] = useState(true);
  const [audioLevel, setAudioLevel] = useState(0);
  const [transcript, setTranscript] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [logs, setLogs] = useState<VoiceLogEntry[]>([]);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const meterRafRef = useRef<number>(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      cancelAnimationFrame(meterRafRef.current);
      streamRef.current?.getTracks().forEach((t) => t.stop());
      audioCtxRef.current?.close().catch(() => {});
    };
  }, []);

  const blobToBase64 = (blob: Blob): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const res = String(reader.result ?? "");
        const idx = res.indexOf(",");
        resolve(idx >= 0 ? res.slice(idx + 1) : res);
      };
      reader.onerror = () => reject(new Error("Errore lettura audio."));
      reader.readAsDataURL(blob);
    });

  const processAudioBlob = async (blob: Blob, mimeType: string) => {
    setError(null);
    setTranscribing(true);
    try {
      const audioBase64 = await blobToBase64(blob);
      const res = await fetch("/api/ai/transcribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ audioBase64, mimeType }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Errore nella trascrizione audio.");
      }

      const text = (data.transcript ?? "").trim();
      setTranscript(text);

      if (!text) {
        setError("Nessun parlato rilevato nell'audio registrato.");
        return;
      }

      let appliedSummary: string | undefined;
      if (autoExecute) {
        appliedSummary = await interpretAndRunCommand(text);
      }

      const nowStr = new Date().toLocaleTimeString("it-IT", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      setLogs((prev) => [
        {
          id: `voice-${Date.now()}`,
          timestamp: nowStr,
          transcript: text,
          appliedSummary,
        },
        ...prev.slice(0, 14),
      ]);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Trascrizione non riuscita."
      );
    } finally {
      setTranscribing(false);
    }
  };

  const interpretAndRunCommand = async (
    text: string
  ): Promise<string | undefined> => {
    if (!text.trim()) return undefined;
    setExecuting(true);
    setError(null);
    try {
      const imageBase64 = onCaptureFrame() ?? undefined;
      const res = await fetch("/api/ai/voice-command", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          transcript: text,
          imageBase64,
          mimeType: "image/jpeg",
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Impossibile interpretare il comando.");
      }
      const cmd = data as VoiceCommandResult;
      onApplyCommand(cmd);
      return cmd.summary;
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Errore nell'esecuzione del comando vocale."
      );
      return undefined;
    } finally {
      setExecuting(false);
    }
  };

  const startRecording = async () => {
    setError(null);
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("Il browser non supporta la registrazione da microfono.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      // Live microphone VU meter
      const audioCtx = new AudioContext();
      audioCtxRef.current = audioCtx;
      const sourceNode = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 256;
      sourceNode.connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);

      const updateMeter = () => {
        analyser.getByteTimeDomainData(bins);
        let peak = 0;
        for (let i = 0; i < bins.length; i++) {
          const v = Math.abs(bins[i] - 128) / 128;
          if (v > peak) peak = v;
        }
        setAudioLevel(Math.min(1, peak * 2.6));
        meterRafRef.current = requestAnimationFrame(updateMeter);
      };
      meterRafRef.current = requestAnimationFrame(updateMeter);

      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";
      const recorder = new MediaRecorder(stream, { mimeType });
      chunksRef.current = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunksRef.current.push(ev.data);
      };
      recorder.onstop = () => {
        cancelAnimationFrame(meterRafRef.current);
        setAudioLevel(0);
        stream.getTracks().forEach((t) => t.stop());
        audioCtx.close().catch(() => {});
        const blob = new Blob(chunksRef.current, { type: "audio/webm" });
        processAudioBlob(blob, "audio/webm");
      };
      recorder.start();
      mediaRecorderRef.current = recorder;
      setIsRecording(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Permesso negato";
      setError(`Impossibile accedere al microfono (${msg}).`);
    }
  };

  const stopRecording = () => {
    if (
      mediaRecorderRef.current &&
      mediaRecorderRef.current.state !== "inactive"
    ) {
      mediaRecorderRef.current.stop();
    }
    setIsRecording(false);
  };

  const handleAudioUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    processAudioBlob(file, file.type || "audio/mp3");
    e.target.value = "";
  };

  const handleManualExecute = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transcript.trim()) return;
    const summary = await interpretAndRunCommand(transcript);
    if (summary) {
      const nowStr = new Date().toLocaleTimeString("it-IT", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
      setLogs((prev) => [
        {
          id: `voice-${Date.now()}`,
          timestamp: nowStr,
          transcript: transcript.trim(),
          appliedSummary: summary,
        },
        ...prev.slice(0, 14),
      ]);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div>
        <h2 className="text-xs font-semibold text-slate-300 mb-1">
          Comandi Vocali e Trascrizione
        </h2>
        <p className="text-xs text-slate-400 leading-relaxed">
          Parla al microfono per trascrivere note di regia o pilotare il gimbal a voce (es. «Segui l&apos;auto rossa», «Zoom 2.5x», «Modalità FPV»).
        </p>
      </div>

      {/* Microphone Capture Bar */}
      <div className="flex flex-col gap-2.5 p-3 bg-[#0D121B] border border-[#1E2736] rounded-md">
        <div className="flex items-center gap-2">
          {!isRecording ? (
            <button
              type="button"
              disabled={transcribing}
              onClick={startRecording}
              className="flex-1 inline-flex items-center justify-center gap-2 px-3 py-2.5 text-xs font-semibold text-slate-950 bg-amber-400 hover:bg-amber-300 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap"
            >
              <Mic className="w-4 h-4" />
              Registra Audio
            </button>
          ) : (
            <button
              type="button"
              onClick={stopRecording}
              className="flex-1 inline-flex items-center justify-center gap-2 px-3 py-2.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-500 rounded-md transition-colors whitespace-nowrap"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
              Ferma e Trascrivi
            </button>
          )}

          <button
            type="button"
            disabled={isRecording || transcribing}
            onClick={() => fileInputRef.current?.click()}
            aria-label="Carica file audio da trascrivere"
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-medium text-slate-200 bg-[#1A2232] hover:bg-[#232E42] disabled:opacity-50 border border-[#2A364B] rounded-md transition-colors whitespace-nowrap"
          >
            <Upload className="w-3.5 h-3.5" />
            Audio
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept="audio/*"
            onChange={handleAudioUpload}
            className="hidden"
          />
        </div>

        {/* Live Microphone Level Bar */}
        <div className="flex items-center gap-2">
          <span className="text-[11px] font-mono text-slate-400 w-10 shrink-0">
            {isRecording ? "REC" : "MIC"}
          </span>
          <div className="flex-1 h-1.5 bg-[#1B2434] rounded-sm overflow-hidden">
            <div
              className={`h-full transition-transform duration-75 origin-left ${
                isRecording ? "bg-amber-400" : "bg-slate-600"
              }`}
              style={{ transform: `scaleX(${Math.max(0.02, audioLevel)})` }}
            />
          </div>
        </div>

        <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer pt-1">
          <input
            type="checkbox"
            checked={autoExecute}
            onChange={(e) => setAutoExecute(e.target.checked)}
            className="accent-amber-500"
          />
          <span>Applica automaticamente i comandi al gimbal</span>
        </label>
      </div>

      {(transcribing || executing) && (
        <div className="flex items-center gap-2 text-xs text-amber-300">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
          <span>
            {transcribing
              ? "Trascrizione audio in corso..."
              : "Interpretazione comando sul gimbal..."}
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="p-3 text-xs text-rose-200 bg-rose-950/50 border border-rose-500/40 rounded-md"
        >
          {error}
        </div>
      )}

      {/* Editable Transcript Output + Direct Apply */}
      <form onSubmit={handleManualExecute} className="flex flex-col gap-2">
        <label htmlFor="voice-transcript-box" className="text-xs font-medium text-slate-300">
          Trascrizione / Comando
        </label>
        <textarea
          id="voice-transcript-box"
          rows={3}
          value={transcript}
          onChange={(e) => setTranscript(e.target.value)}
          placeholder="La trascrizione apparirà qui. Puoi anche modificare o scrivere un comando vocale e applicarlo."
          className="w-full px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 bg-[#0B0F17] border border-[#243044] focus:border-amber-500 focus:outline-none rounded-md resize-none"
        />
        <button
          type="submit"
          disabled={!transcript.trim() || executing || transcribing}
          className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-100 bg-[#1A2232] hover:bg-[#232E42] disabled:opacity-40 border border-[#2A364B] rounded-md transition-colors whitespace-nowrap"
        >
          <Send className="w-3.5 h-3.5 text-amber-400" />
          Esegui Comando sul Gimbal
        </button>
      </form>

      {/* Timestamped Voice Notes & Command Log */}
      <div className="pt-2 border-t border-[#1E2736]">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-xs font-semibold text-slate-300">
            Registro Trascrizioni
          </h3>
          <span className="text-xs font-mono tabular-nums text-slate-400">
            {logs.length}
          </span>
        </div>

        {logs.length === 0 ? (
          <p className="text-xs text-slate-500 py-3 text-center">
            Nessuna trascrizione registrata in questa sessione.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-[#1E2736] border border-[#1E2736] rounded-md overflow-hidden">
            {logs.map((entry) => (
              <li key={entry.id} className="p-2.5 bg-[#0D1118]">
                <div className="flex items-center justify-between text-[11px] text-slate-400 font-mono tabular-nums">
                  <span>{entry.timestamp}</span>
                </div>
                <p className="text-xs text-slate-100 mt-1">
                  «{entry.transcript}»
                </p>
                {entry.appliedSummary && (
                  <p className="text-[11px] text-emerald-400 mt-1">
                    {entry.appliedSummary}
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
