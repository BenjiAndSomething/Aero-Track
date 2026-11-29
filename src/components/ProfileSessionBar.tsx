import { useRef, useState } from "react";
import {
  Download,
  FolderPlus,
  History,
  Save,
  Trash2,
  Upload,
} from "lucide-react";
import type { TrackingProfile } from "../engine/profileStore";

interface ProfileSessionBarProps {
  profiles: TrackingProfile[];
  activeProfile: TrackingProfile;
  currentSessionName: string;
  archivedSessionCount: number;
  liveViewCount: number;
  liveNegativeCount: number;
  onSelectProfile: (profileId: string) => void;
  onSaveProfile: () => void;
  onCreateProfile: (name: string, appName: string) => void;
  onNewSessionSameProfile: () => void;
  onDeleteProfile: (profileId: string) => void;
  onExportProfile: () => void;
  onImportProfileFile: (file: File) => void;
}

export function ProfileSessionBar({
  profiles,
  activeProfile,
  currentSessionName,
  archivedSessionCount,
  liveViewCount,
  liveNegativeCount,
  onSelectProfile,
  onSaveProfile,
  onCreateProfile,
  onNewSessionSameProfile,
  onDeleteProfile,
  onExportProfile,
  onImportProfileFile,
}: ProfileSessionBarProps) {
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [newApp, setNewApp] = useState("");
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const handleSubmitCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    onCreateProfile(trimmed, newApp.trim() || "Applicazione / Gioco");
    setNewName("");
    setNewApp("");
    setShowCreate(false);
  };

  return (
    <div
      className="px-3.5 py-2.5 bg-[#0B0F17] border-b border-[#1E2736] flex flex-col gap-2"
      data-testid="profile-session-bar"
    >
      <div className="flex items-center justify-between gap-1.5">
        <span className="text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
          Profilo &amp; Sessione
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onNewSessionSameProfile}
            title="Archivia il log attuale e avvia una nuova sessione su questo profilo"
            aria-label="Nuova sessione sullo stesso profilo"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium text-slate-300 bg-[#111620] hover:bg-[#1A2232] border border-[#243044] rounded transition-colors whitespace-nowrap"
          >
            <History className="w-3 h-3 text-sky-400" />
            Nuova Sess.
          </button>
          <button
            type="button"
            onClick={onExportProfile}
            title="Esporta profilo salvato in JSON"
            aria-label="Esporta profilo JSON"
            className="p-1 text-slate-400 hover:text-slate-200 bg-[#111620] hover:bg-[#1A2232] border border-[#243044] rounded transition-colors"
          >
            <Download className="w-3 h-3" />
          </button>
          <button
            type="button"
            onClick={() => importInputRef.current?.click()}
            title="Importa profilo da file JSON"
            aria-label="Importa profilo JSON"
            className="p-1 text-slate-400 hover:text-slate-200 bg-[#111620] hover:bg-[#1A2232] border border-[#243044] rounded transition-colors"
          >
            <Upload className="w-3 h-3" />
          </button>
          {profiles.length > 1 && (
            <button
              type="button"
              onClick={() => onDeleteProfile(activeProfile.id)}
              title="Elimina profilo selezionato"
              aria-label="Elimina profilo attivo"
              className="p-1 text-slate-400 hover:text-rose-400 bg-[#111620] hover:bg-rose-500/10 border border-[#243044] rounded transition-colors"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          )}
        </div>
      </div>

      <input
        ref={importInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        aria-label="Carica file profilo JSON"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) {
            onImportProfileFile(f);
            e.target.value = "";
          }
        }}
      />

      {/* Profile Selector + Save + New */}
      <div className="flex items-center gap-1.5">
        <select
          aria-label="Profilo attivo"
          value={activeProfile.id}
          onChange={(e) => onSelectProfile(e.target.value)}
          className="flex-1 min-w-0 px-2 py-1.5 text-xs font-medium bg-[#111620] border border-[#243044] rounded-md text-slate-100 focus:outline-none focus:border-amber-400/70"
        >
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name} ({p.views.length}v · {p.negatives.length}i)
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={onSaveProfile}
          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-emerald-300 bg-emerald-500/12 hover:bg-emerald-500/22 border border-emerald-500/40 rounded-md transition-colors whitespace-nowrap"
        >
          <Save className="w-3.5 h-3.5" />
          Salva
        </button>

        <button
          type="button"
          onClick={() => setShowCreate((v) => !v)}
          aria-expanded={showCreate}
          className={`inline-flex items-center gap-1 px-2 py-1.5 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap ${
            showCreate
              ? "bg-amber-400/20 border-amber-400 text-amber-300"
              : "bg-[#111620] hover:bg-[#1A2232] border-[#243044] text-amber-300"
          }`}
        >
          <FolderPlus className="w-3.5 h-3.5" />
          Nuovo
        </button>
      </div>

      {/* Compact Active Context Meta Strip */}
      <div className="flex items-center justify-between gap-2 text-[10.5px] text-slate-400 font-mono">
        <span className="truncate">
          {activeProfile.appName} · {currentSessionName}
        </span>
        <span className="shrink-0 tabular-nums text-slate-300">
          {liveViewCount}v · {liveNegativeCount}i · {archivedSessionCount} log
        </span>
      </div>

      {/* Inline New Profile / New Subject Creator */}
      {showCreate && (
        <form
          onSubmit={handleSubmitCreate}
          className="mt-0.5 p-2.5 rounded-md bg-[#111620] border border-amber-500/35 flex flex-col gap-2"
        >
          <div className="text-[11px] font-semibold text-amber-300">
            Nuovo Profilo &amp; Sessione Separata
          </div>
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder="Nome profilo (es. Gioco FPS — Boss)"
            aria-label="Nome nuovo profilo"
            required
            className="w-full px-2.5 py-1.5 text-xs bg-[#090C11] border border-[#243044] rounded text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-amber-400"
          />
          <input
            type="text"
            value={newApp}
            onChange={(e) => setNewApp(e.target.value)}
            placeholder="App / Gioco / Scena (es. Valorant, Webcam)"
            aria-label="Applicazione o gioco del profilo"
            className="w-full px-2.5 py-1.5 text-xs bg-[#090C11] border border-[#243044] rounded text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-amber-400"
          />
          <div className="flex items-center gap-1.5">
            <button
              type="submit"
              className="flex-1 py-1.5 px-2.5 text-xs font-semibold bg-amber-400 hover:bg-amber-300 text-slate-950 rounded transition-colors"
            >
              Crea Profilo &amp; Avvia
            </button>
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="py-1.5 px-2.5 text-xs font-medium text-slate-300 bg-[#0D1118] hover:bg-[#1A2232] border border-[#243044] rounded transition-colors"
            >
              Annulla
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
