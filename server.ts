import "dotenv/config";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === "production";

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === "MY_GEMINI_API_KEY") {
    throw new Error(
      "Chiave GEMINI_API_KEY non configurata sul server. Controlla il pannello Settings > Secrets."
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function normalizeBoxFrom1000(box: {
  ymin: number;
  xmin: number;
  ymax: number;
  xmax: number;
}) {
  const x1 = Math.max(0, Math.min(1, box.xmin / 1000));
  const y1 = Math.max(0, Math.min(1, box.ymin / 1000));
  const x2 = Math.max(x1 + 0.02, Math.min(1, box.xmax / 1000));
  const y2 = Math.max(y1 + 0.02, Math.min(1, box.ymax / 1000));
  return {
    x: x1,
    y: y1,
    w: Math.min(1 - x1, x2 - x1),
    h: Math.min(1 - y1, y2 - y1),
  };
}

function formatGeminiError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes("GEMINI_API_KEY")) {
    return { status: 503, message: raw };
  }
  if (raw.includes("API_KEY_INVALID") || raw.includes("PERMISSION_DENIED") || raw.includes("403")) {
    return {
      status: 403,
      message: "Chiave API Gemini non valida o priva di permessi. Verifica in Settings > Secrets.",
    };
  }
  if (raw.includes("RESOURCE_EXHAUSTED") || raw.includes("429")) {
    return {
      status: 429,
      message: "Quota API temporaneamente esaurita. Riprova tra qualche secondo.",
    };
  }
  return {
    status: 500,
    message: `Errore servizio AI: ${raw}`,
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "25mb" }));

  // Health endpoint
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  // 1. Gemini Vision Object Detection & Smart Subject Lock (gemini-4-hydrogen)
  app.post("/api/ai/detect", async (req, res) => {
    try {
      const { imageBase64, mimeType = "image/jpeg", query = "" } = req.body as {
        imageBase64?: string;
        mimeType?: string;
        query?: string;
      };

      if (!imageBase64 || typeof imageBase64 !== "string") {
        return res.status(400).json({ error: "Immagine fotogramma mancante." });
      }

      const ai = getGeminiClient();
      const prompt = query.trim()
        ? `Analizza questo fotogramma video da telecamera/drone. L'operatore cerca in particolare: "${query.trim()}". Individua fino a 6 soggetti o oggetti tracciabili nell'inquadratura (veicoli, persone, atleti, ciclisti, droni, oggetti in primo piano), mettendo per primo il soggetto più coerente con la richiesta. Restituisci per ciascuno etichetta in italiano, categoria breve, bounding box [ymin, xmin, ymax, xmax] in scala 0-1000, e un breve consiglio di regia/inquadratura gimbal in italiano.`
        : `Analizza questo fotogramma video da telecamera/drone. Individua fino a 6 soggetti o oggetti principali tracciabili nell'inquadratura (veicoli, persone, atleti, ciclisti, oggetti salienti). Restituisci per ciascuno etichetta in italiano, categoria breve, bounding box [ymin, xmin, ymax, xmax] in scala 0-1000, e un breve consiglio di regia/inquadratura gimbal in italiano.`;

      const response = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: {
          parts: [
            {
              inlineData: {
                mimeType,
                data: imageBase64,
              },
            },
            { text: prompt },
          ],
        },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              directorNote: {
                type: Type.STRING,
                description: "Consiglio sintetico di inquadratura o tracking in italiano (max 20 parole).",
              },
              recommendedMode: {
                type: Type.STRING,
                description: "Una tra: activeTrack, panFollow, fpv, lock",
              },
              targets: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    category: { type: Type.STRING },
                    ymin: { type: Type.INTEGER },
                    xmin: { type: Type.INTEGER },
                    ymax: { type: Type.INTEGER },
                    xmax: { type: Type.INTEGER },
                    confidence: { type: Type.NUMBER },
                  },
                  required: ["label", "category", "ymin", "xmin", "ymax", "xmax"],
                },
              },
            },
            required: ["directorNote", "targets"],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? "{}").trim()) as {
        directorNote?: string;
        recommendedMode?: string;
        targets?: Array<{
          label: string;
          category: string;
          ymin: number;
          xmin: number;
          ymax: number;
          xmax: number;
          confidence?: number;
        }>;
      };

      const targets = (parsed.targets ?? []).map((t, index) => ({
        id: `ai-target-${Date.now()}-${index}`,
        label: t.label,
        category: t.category,
        confidence: typeof t.confidence === "number" ? t.confidence : 0.9,
        box: normalizeBoxFrom1000(t),
      }));

      res.json({
        directorNote: parsed.directorNote ?? "Scena analizzata.",
        recommendedMode: parsed.recommendedMode ?? "activeTrack",
        targets,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 2. Audio Transcription using gemini-3.5-transcribe
  app.post("/api/ai/transcribe", async (req, res) => {
    try {
      const { audioBase64, mimeType = "audio/webm" } = req.body as {
        audioBase64?: string;
        mimeType?: string;
      };

      if (!audioBase64 || typeof audioBase64 !== "string") {
        return res.status(400).json({ error: "Dati audio mancanti." });
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: "gemini-3.5-transcribe",
        contents: {
          parts: [
            {
              inlineData: {
                mimeType,
                data: audioBase64,
              },
            },
            {
              text: "Trascrivi questo audio in modo accurato e naturale nella lingua parlata. Restituisci esclusivamente il testo trascritto.",
            },
          ],
        },
      });

      const transcript = (response.text ?? "").trim();
      res.json({ transcript });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  // 3. Interpret Voice Command + Optional Frame into Gimbal Action (gemini-4-hydrogen)
  app.post("/api/ai/voice-command", async (req, res) => {
    try {
      const { transcript, imageBase64, mimeType = "image/jpeg" } = req.body as {
        transcript?: string;
        imageBase64?: string;
        mimeType?: string;
      };

      if (!transcript || !transcript.trim()) {
        return res.status(400).json({ error: "Trascrizione vuota." });
      }

      const ai = getGeminiClient();
      const parts: Array<
        { inlineData: { mimeType: string; data: string } } | { text: string }
      > = [];

      if (imageBase64) {
        parts.push({
          inlineData: {
            mimeType,
            data: imageBase64,
          },
        });
      }

      parts.push({
        text: `Sei il copilota di un sistema di tracking AI per gimbal/drone. L'operatore ha pronunciato questo comando: "${transcript.trim()}".
Traduci l'istruzione in un'azione concreta:
- "lock_target": se chiede di agganciare/seguire/inquadrare un oggetto o persona visibile nell'immagine; fornisci le coordinate [ymin, xmin, ymax, xmax] in scala 0-1000 del bersaglio richiesto e targetLabel.
- "unlock": se chiede di sbloccare, fermare il tracking o rilasciare il bersaglio.
- "set_mode": se chiede una modalità gimbal ("activeTrack", "panFollow", "fpv", "lock").
- "set_zoom": se chiede di avvicinare/allontanare o impostare uno zoom (valore 1.0 - 3.5).
- "set_framing": se chiede inquadratura "center", "thirdsLeft" (terzi a sinistra), o "thirdsRight" (terzi a destra).
- "reset_camera": se chiede di ricentrare la visuale.
- "note_only": se è una semplice nota vocale di regia senza comando operativo.
Scrivi sempre un breve summary in italiano.`,
      });

      const response = await ai.models.generateContent({
        model: "gemini-4-hydrogen",
        contents: { parts },
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              action: {
                type: Type.STRING,
                description:
                  "lock_target | unlock | set_mode | set_zoom | set_framing | reset_camera | note_only",
              },
              mode: { type: Type.STRING },
              zoom: { type: Type.NUMBER },
              framing: { type: Type.STRING },
              targetLabel: { type: Type.STRING },
              ymin: { type: Type.INTEGER },
              xmin: { type: Type.INTEGER },
              ymax: { type: Type.INTEGER },
              xmax: { type: Type.INTEGER },
              summary: { type: Type.STRING },
            },
            required: ["action", "summary"],
          },
        },
      });

      const parsed = JSON.parse((response.text ?? "{}").trim()) as {
        action: string;
        mode?: string;
        zoom?: number;
        framing?: string;
        targetLabel?: string;
        ymin?: number;
        xmin?: number;
        ymax?: number;
        xmax?: number;
        summary: string;
      };

      const targetBox =
        parsed.action === "lock_target" &&
        typeof parsed.ymin === "number" &&
        typeof parsed.xmin === "number" &&
        typeof parsed.ymax === "number" &&
        typeof parsed.xmax === "number"
          ? normalizeBoxFrom1000({
              ymin: parsed.ymin,
              xmin: parsed.xmin,
              ymax: parsed.ymax,
              xmax: parsed.xmax,
            })
          : undefined;

      res.json({
        action: parsed.action,
        mode: parsed.mode,
        zoom: parsed.zoom,
        framing: parsed.framing,
        targetLabel: parsed.targetLabel,
        targetBox,
        summary: parsed.summary,
      });
    } catch (err) {
      const { status, message } = formatGeminiError(err);
      res.status(status).json({ error: message });
    }
  });

  if (!IS_PROD) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`AeroTrack server ready on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
