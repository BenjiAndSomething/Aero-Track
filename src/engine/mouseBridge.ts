/**
 * Pure math and local OS bridge generator for real-time game mouse input control.
 *
 * Browsers cannot move the OS mouse cursor inside external applications/games directly
 * due to browser sandboxing. AeroTrack streams validated low-latency aim vectors over
 * localhost WebSocket (ws://127.0.0.1:8765) to an optional user-run local Python bridge
 * that emits native OS relative (SendInput) or absolute (SetCursorPos) mouse events.
 */

import { clamp } from "./gimbalPhysics";
import type { LiveTrackFrame } from "../types/tracking";

export type MouseControlMode = "relative_fps" | "absolute_cursor";

export interface MouseBridgeConfig {
  armed: boolean;
  mode: MouseControlMode;
  wsUrl: string;
  sensitivity: number; // 0.2 .. 3.0
  smoothing: number; // 0.0 .. 0.85
  deadzonePx: number; // 0 .. 30
  maxStepPx: number; // 8 .. 120
  minConfidence: number; // 0.50 .. 0.90
  invertY: boolean;
  aimOffsetY: number; // -0.25 .. +0.25 relative to box height (e.g. -0.15 = upper center)
}

export const DEFAULT_MOUSE_BRIDGE_CONFIG: MouseBridgeConfig = {
  armed: false,
  mode: "relative_fps",
  wsUrl: "ws://127.0.0.1:8765",
  sensitivity: 1.0,
  smoothing: 0.32,
  deadzonePx: 4,
  maxStepPx: 44,
  minConfidence: 0.62,
  invertY: false,
  aimOffsetY: 0,
};

export interface MouseCommand {
  active: boolean;
  mode: MouseControlMode;
  normX: number; // 0..1 target screen position
  normY: number;
  deltaX: number; // signed pixel delta for relative 3D camera movement
  deltaY: number;
  offsetPx: number; // radial distance from center crosshair in virtual screen px
  confidence: number;
}

export const IDLE_MOUSE_COMMAND: MouseCommand = {
  active: false,
  mode: "relative_fps",
  normX: 0.5,
  normY: 0.5,
  deltaX: 0,
  deltaY: 0,
  offsetPx: 0,
  confidence: 0,
};

/**
 * Validates that a WebSocket URL strictly targets loopback localhost for safety.
 */
export function isLocalhostWsUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

/**
 * Pure control law converting a tracked target frame into smoothed, deadzone-filtered,
 * step-clamped OS mouse input commands (either relative 3D camera deltas or absolute cursor).
 */
export function computeMouseCommand(
  frame: LiveTrackFrame,
  prev: MouseCommand,
  config: MouseBridgeConfig,
  virtualWidth = 1920,
  virtualHeight = 1080
): MouseCommand {
  const lockedAndConfident =
    frame.status === "locked" && frame.confidence >= config.minConfidence;

  if (!lockedAndConfident) {
    return {
      active: false,
      mode: config.mode,
      normX: prev.normX,
      normY: prev.normY,
      deltaX: 0,
      deltaY: 0,
      offsetPx: 0,
      confidence: frame.confidence,
    };
  }

  // Apply optional vertical aim offset inside the target bounding box
  const rawX = clamp(frame.sourceX, 0, 1);
  const rawY = clamp(frame.sourceY + config.aimOffsetY * frame.boxH, 0, 1);

  const alpha = clamp(1 - config.smoothing, 0.12, 1.0);
  const smoothX = prev.active
    ? prev.normX + (rawX - prev.normX) * alpha
    : rawX;
  const smoothY = prev.active
    ? prev.normY + (rawY - prev.normY) * alpha
    : rawY;

  // Offset relative to screen center (0.5, 0.5) in virtual screen pixels
  const errPxX = (smoothX - 0.5) * virtualWidth;
  const errPxY = (smoothY - 0.5) * virtualHeight * (config.invertY ? -1 : 1);
  const radialPx = Math.hypot(errPxX, errPxY);

  let deltaX = 0;
  let deltaY = 0;

  if (radialPx > config.deadzonePx) {
    // Smoothly subtract deadzone so motion starts gently at deadzone boundary
    const effectiveMag = (radialPx - config.deadzonePx) / radialPx;
    // Proportional gain tuned so 1.0 sensitivity produces smooth ~30Hz camera tracking
    const gain = 0.14 * config.sensitivity;
    const rawDx = errPxX * effectiveMag * gain;
    const rawDy = errPxY * effectiveMag * gain;

    const smoothDx = prev.active
      ? prev.deltaX + (rawDx - prev.deltaX) * alpha
      : rawDx;
    const smoothDy = prev.active
      ? prev.deltaY + (rawDy - prev.deltaY) * alpha
      : rawDy;

    const stepMag = Math.hypot(smoothDx, smoothDy);
    if (stepMag > config.maxStepPx && stepMag > 0) {
      const cap = config.maxStepPx / stepMag;
      deltaX = smoothDx * cap;
      deltaY = smoothDy * cap;
    } else {
      deltaX = smoothDx;
      deltaY = smoothDy;
    }
  }

  // Sanitize IEEE-754 negative zero
  deltaX = Math.abs(deltaX) < 0.05 ? 0 : Number(deltaX.toFixed(2));
  deltaY = Math.abs(deltaY) < 0.05 ? 0 : Number(deltaY.toFixed(2));

  return {
    active: true,
    mode: config.mode,
    normX: smoothX,
    normY: smoothY,
    deltaX,
    deltaY,
    offsetPx: Math.round(radialPx),
    confidence: frame.confidence,
  };
}

/**
 * Generates a self-contained, localhost-only Python script that bridges AeroTrack's
 * WebSocket coordinates into native Windows (SendInput / SetCursorPos) or cross-platform
 * OS mouse input, complete with an instant F8 safety kill-switch.
 */
export function generateLocalBridgeScript(port = 8765): string {
  return `#!/usr/bin/env python3
"""
AeroTrack — Bridge Mouse OS Locale (127.0.0.1:${port})
Traduce le coordinate di tracking di AeroTrack in input mouse reale su Windows, macOS o Linux.

Requisiti:
    pip install websockets
    (Opzionale su macOS/Linux: pip install pyautogui)

Avvio:
    python aerotrack_mouse_bridge.py

Sicurezza:
    - Ascolta SOLO su 127.0.0.1 (nessuna connessione esterna accettata)
    - Premi F8 in qualsiasi momento su Windows per mettere in pausa/riattivare il controllo mouse
    - Premi Ctrl+C nel terminale per chiudere immediatamente
"""

import asyncio
import ctypes
import json
import math
import platform
import sys

try:
    import websockets
except ImportError:
    print("Errore: installa prima la libreria websockets -> pip install websockets")
    sys.exit(1)

HOST = "127.0.0.1"
PORT = ${port}
IS_WINDOWS = platform.system() == "Windows"

if IS_WINDOWS:
    user32 = ctypes.windll.user32
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

    MOUSEEVENTF_MOVE = 0x0001
    VK_F8 = 0x77

    class MOUSEINPUT(ctypes.Structure):
        _fields_ = [
            ("dx", ctypes.c_long),
            ("dy", ctypes.c_long),
            ("mouseData", ctypes.c_ulong),
            ("dwFlags", ctypes.c_ulong),
            ("time", ctypes.c_ulong),
            ("dwExtraInfo", ctypes.POINTER(ctypes.c_ulong)),
        ]

    class INPUT(ctypes.Structure):
        _fields_ = [("type", ctypes.c_ulong), ("mi", MOUSEINPUT)]

    def move_relative(dx: float, dy: float) -> None:
        ix = int(round(dx))
        iy = int(round(dy))
        if ix == 0 and iy == 0:
            return
        extra = ctypes.c_ulong(0)
        inp = INPUT(0, MOUSEINPUT(ix, iy, 0, MOUSEEVENTF_MOVE, 0, ctypes.pointer(extra)))
        user32.SendInput(1, ctypes.byref(inp), ctypes.sizeof(inp))

    def move_absolute(norm_x: float, norm_y: float) -> None:
        w = user32.GetSystemMetrics(0)
        h = user32.GetSystemMetrics(1)
        x = max(0, min(w - 1, int(round(norm_x * w))))
        y = max(0, min(h - 1, int(round(norm_y * h))))
        user32.SetCursorPos(x, y)

    def poll_f8_pressed() -> bool:
        return bool(user32.GetAsyncKeyState(VK_F8) & 0x0001)
else:
    try:
        import pyautogui
        pyautogui.FAILSAFE = True
        pyautogui.PAUSE = 0
    except ImportError:
        pyautogui = None
        print("Nota: su macOS/Linux installa pyautogui -> pip install pyautogui")

    def move_relative(dx: float, dy: float) -> None:
        if pyautogui is None:
            return
        ix = int(round(dx))
        iy = int(round(dy))
        if ix != 0 or iy != 0:
            pyautogui.moveRel(ix, iy, _pause=False)

    def move_absolute(norm_x: float, norm_y: float) -> None:
        if pyautogui is None:
            return
        w, h = pyautogui.size()
        x = max(1, min(w - 2, int(round(norm_x * w))))
        y = max(1, min(h - 2, int(round(norm_y * h))))
        pyautogui.moveTo(x, y, _pause=False)

    def poll_f8_pressed() -> bool:
        return False


paused_by_hotkey = False


async def handle_client(websocket):
    global paused_by_hotkey
    print("[AeroTrack Bridge] Connesso al browser.")
    await websocket.send(json.dumps({"type": "hello", "os": platform.system(), "paused": paused_by_hotkey}))

    try:
        async for raw in websocket:
            if poll_f8_pressed():
                paused_by_hotkey = not paused_by_hotkey
                state_txt = "IN PAUSA (F8)" if paused_by_hotkey else "ATTIVO (F8)"
                print(f"[AeroTrack Bridge] Controllo mouse {state_txt}")
                await websocket.send(json.dumps({"type": "status", "paused": paused_by_hotkey}))

            try:
                msg = json.loads(raw)
            except json.JSONDecodeError:
                continue

            if not isinstance(msg, dict) or msg.get("type") != "aim":
                continue

            if paused_by_hotkey or not msg.get("active", False):
                continue

            mode = msg.get("mode", "relative_fps")
            if mode == "absolute_cursor":
                nx = float(msg.get("normX", 0.5))
                ny = float(msg.get("normY", 0.5))
                if math.isfinite(nx) and math.isfinite(ny) and 0.0 <= nx <= 1.0 and 0.0 <= ny <= 1.0:
                    move_absolute(nx, ny)
            else:
                dx = float(msg.get("deltaX", 0.0))
                dy = float(msg.get("deltaY", 0.0))
                if math.isfinite(dx) and math.isfinite(dy):
                    dx = max(-150.0, min(150.0, dx))
                    dy = max(-150.0, min(150.0, dy))
                    move_relative(dx, dy)
    except websockets.ConnectionClosed:
        print("[AeroTrack Bridge] Browser disconnesso.")


async def main():
    print(f"AeroTrack Mouse Bridge attivo su ws://{HOST}:{PORT}")
    if IS_WINDOWS:
        print("Premi F8 in qualsiasi momento per mettere in pausa / riattivare il controllo mouse.")
    print("Premi Ctrl+C per terminare.\\n")
    async with websockets.serve(handle_client, HOST, PORT):
        await asyncio.Future()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        print("\\nBridge chiuso.")
`;
}
