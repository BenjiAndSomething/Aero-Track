/**
 * Deterministic high-framerate aerial/cinema simulation scenes rendered to
 * the wide virtual camera sensor (1600x900). Designed to give real visual
 * subjects with distinct silhouettes, smooth trajectories, and realistic speed
 * variations so users can immediately test manual ROI selection and gimbal tracking.
 */

export type DemoSceneId = "coastal" | "park" | "arena";

export interface DemoSceneMeta {
  id: DemoSceneId;
  name: string;
  subtitle: string;
  subjectsHint: string;
}

export const DEMO_SCENES: DemoSceneMeta[] = [
  {
    id: "coastal",
    name: "Circuito Costiero",
    subtitle: "Ripresa aerea grandangolare con auto sportiva, moto e ciclista",
    subjectsHint: "Trascina un riquadro sull'auto rossa, la moto gialla o il motoscafo",
  },
  {
    id: "park",
    name: "Parco Urbano",
    subtitle: "Inquadratura dall'alto con runner, skater e biciclette tra i viali",
    subjectsHint: "Seleziona un runner o il ciclista azzurro lungo il viale",
  },
  {
    id: "arena",
    name: "Arena Sportiva",
    subtitle: "Campo dinamico con giocatori in corsa e pallone ad alta velocità",
    subjectsHint: "Aggancia un atleta o il pallone arancione in movimento rapido",
  },
];

export interface SimulatedActor {
  id: string;
  label: string;
  x: number; // normalized [0..1]
  y: number;
  angle: number; // radians
  w: number;
  h: number;
}

/**
 * Evaluates a point and tangent angle along a smooth figure-eight / loop path.
 */
function evalCoastalRoad(t: number): { x: number; y: number; angle: number } {
  const x = 0.5 + 0.36 * Math.cos(t);
  const y = 0.52 + 0.25 * Math.sin(t) + 0.08 * Math.sin(2 * t);
  const dx = -0.36 * Math.sin(t);
  const dy = 0.25 * Math.cos(t) + 0.16 * Math.cos(2 * t);
  return { x, y, angle: Math.atan2(dy, dx) };
}

/**
 * Computes current normalized actor positions for deterministic testing and rendering.
 */
export function getSceneActors(scene: DemoSceneId, timeSec: number): SimulatedActor[] {
  if (scene === "coastal") {
    const car = evalCoastalRoad(timeSec * 0.42 + 0.4);
    const moto = evalCoastalRoad(-timeSec * 0.56 + 2.8);
    const boatAngle = timeSec * 0.28 + 1.1;
    const boatX = 0.22 + 0.14 * Math.cos(boatAngle);
    const boatY = 0.17 + 0.06 * Math.sin(boatAngle * 1.4);
    const boatDx = -0.14 * Math.sin(boatAngle);
    const boatDy = 0.06 * 1.4 * Math.cos(boatAngle * 1.4);
    const droneT = timeSec * 0.65;
    const droneX = 0.68 + 0.18 * Math.sin(droneT);
    const droneY = 0.24 + 0.1 * Math.cos(droneT * 1.3);

    return [
      { id: "red-car", label: "Auto Sportiva Rossa", x: car.x, y: car.y, angle: car.angle, w: 0.068, h: 0.044 },
      { id: "yellow-moto", label: "Moto Gialla", x: moto.x, y: moto.y, angle: moto.angle, w: 0.052, h: 0.036 },
      { id: "white-boat", label: "Motoscafo Bianco", x: boatX, y: boatY, angle: Math.atan2(boatDy, boatDx), w: 0.064, h: 0.038 },
      { id: "cyan-drone", label: "Drone Ciano", x: droneX, y: droneY, angle: droneT, w: 0.046, h: 0.046 },
    ];
  }

  if (scene === "park") {
    const r1T = timeSec * 0.5 + 0.2;
    const r1x = 0.5 + 0.34 * Math.cos(r1T);
    const r1y = 0.5 + 0.3 * Math.sin(r1T);
    const r2T = -timeSec * 0.38 + 1.6;
    const r2x = 0.5 + 0.22 * Math.cos(r2T);
    const r2y = 0.5 + 0.19 * Math.sin(r2T);
    const bikeT = timeSec * 0.55;
    const bikeX = 0.12 + ((bikeT * 0.18) % 0.76);
    const bikeY = 0.8 + 0.04 * Math.sin(bikeT * 2.5);
    const skaterT = timeSec * 0.72 + 0.8;
    const skX = 0.5 + 0.28 * Math.sin(skaterT);
    const skY = 0.22 + 0.08 * Math.sin(skaterT * 2);

    return [
      { id: "orange-runner", label: "Runner Arancione", x: r1x, y: r1y, angle: r1T + Math.PI / 2, w: 0.044, h: 0.052 },
      { id: "emerald-runner", label: "Runner Verde", x: r2x, y: r2y, angle: r2T - Math.PI / 2, w: 0.044, h: 0.052 },
      { id: "blue-cyclist", label: "Ciclista Blu", x: bikeX, y: bikeY, angle: 0, w: 0.06, h: 0.04 },
      { id: "pink-skater", label: "Skater Magenta", x: skX, y: skY, angle: Math.cos(skaterT) > 0 ? 0 : Math.PI, w: 0.048, h: 0.048 },
    ];
  }

  // Arena scene
  const ballT = timeSec * 1.15;
  const ballX = 0.5 + 0.33 * Math.sin(ballT) * Math.cos(ballT * 0.37);
  const ballY = 0.5 + 0.28 * Math.cos(ballT * 0.83);
  const p1X = 0.36 + 0.22 * Math.sin(timeSec * 0.85);
  const p1Y = 0.45 + 0.22 * Math.cos(timeSec * 0.65);
  const p2X = 0.64 + 0.21 * Math.cos(timeSec * 0.78 + 1.2);
  const p2Y = 0.54 + 0.21 * Math.sin(timeSec * 0.92);
  const p3X = 0.5 + 0.26 * Math.cos(timeSec * 0.62 + 2.5);
  const p3Y = 0.28 + 0.14 * Math.sin(timeSec * 1.05);

  return [
    { id: "ball", label: "Pallone Arancione", x: ballX, y: ballY, angle: ballT * 2, w: 0.036, h: 0.036 },
    { id: "athlete-red", label: "Atleta Rosso #10", x: p1X, y: p1Y, angle: timeSec, w: 0.05, h: 0.054 },
    { id: "athlete-yellow", label: "Atleta Giallo #7", x: p2X, y: p2Y, angle: -timeSec, w: 0.05, h: 0.054 },
    { id: "athlete-white", label: "Atleta Bianco #4", x: p3X, y: p3Y, angle: timeSec * 0.5, w: 0.05, h: 0.054 },
  ];
}

// Cache static background layers per scene+dimensions to cut per-frame CPU work by >90%
let cachedBgKey = "";
let cachedBgCanvas: HTMLCanvasElement | null = null;

function ensureBackdrop(
  width: number,
  height: number,
  scene: DemoSceneId
): HTMLCanvasElement | null {
  if (typeof document === "undefined") return null;
  const key = `${scene}:${width}x${height}`;
  if (cachedBgKey === key && cachedBgCanvas) {
    return cachedBgCanvas;
  }
  const c = document.createElement("canvas");
  c.width = width;
  c.height = height;
  const bctx = c.getContext("2d");
  if (!bctx) return null;
  if (scene === "coastal") {
    renderCoastalBackdrop(bctx, width, height);
  } else if (scene === "park") {
    renderParkBackdrop(bctx, width, height);
  } else {
    renderArenaBackdrop(bctx, width, height);
  }
  cachedBgKey = key;
  cachedBgCanvas = c;
  return c;
}

/**
 * Renders the chosen aerial/cinema demo scene onto the wide sensor 2D canvas.
 */
export function renderDemoScene(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  scene: DemoSceneId,
  timeSec: number
): void {
  const bg = ensureBackdrop(width, height, scene);
  if (bg) {
    ctx.drawImage(bg, 0, 0);
  }
  if (scene === "coastal") {
    renderCoastalActors(ctx, width, height, timeSec);
  } else if (scene === "park") {
    renderParkActors(ctx, width, height, timeSec);
  } else {
    renderArenaActors(ctx, width, height, timeSec);
  }
}

function renderCoastalBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
) {
  // Deep Mediterranean coastal water on upper portion
  const seaGrad = ctx.createLinearGradient(0, 0, 0, h * 0.42);
  seaGrad.addColorStop(0, "#0A2B45");
  seaGrad.addColorStop(0.75, "#104A6E");
  seaGrad.addColorStop(1, "#1A6B8A");
  ctx.fillStyle = seaGrad;
  ctx.fillRect(0, 0, w, h * 0.44);

  // Subtle static sea highlight lines
  ctx.strokeStyle = "rgba(186, 230, 253, 0.12)";
  ctx.lineWidth = 2;
  for (let i = 0; i < 10; i++) {
    const wy = h * (0.05 + i * 0.03);
    ctx.beginPath();
    ctx.moveTo(w * 0.05, wy);
    ctx.lineTo(w * 0.36, wy);
    ctx.moveTo(w * 0.54, wy + 5);
    ctx.lineTo(w * 0.89, wy + 5);
    ctx.stroke();
  }

  // Coastal cliffs and terrain
  ctx.fillStyle = "#1E2D24";
  ctx.beginPath();
  ctx.moveTo(0, h * 0.31);
  ctx.bezierCurveTo(w * 0.25, h * 0.26, w * 0.45, h * 0.38, w * 0.68, h * 0.3);
  ctx.bezierCurveTo(w * 0.82, h * 0.25, w * 0.92, h * 0.33, w, h * 0.29);
  ctx.lineTo(w, h);
  ctx.lineTo(0, h);
  ctx.closePath();
  ctx.fill();

  // Sandy coastal shoreline strip
  ctx.strokeStyle = "#8C7D65";
  ctx.lineWidth = Math.max(8, h * 0.015);
  ctx.beginPath();
  ctx.moveTo(0, h * 0.31);
  ctx.bezierCurveTo(w * 0.25, h * 0.26, w * 0.45, h * 0.38, w * 0.68, h * 0.3);
  ctx.bezierCurveTo(w * 0.82, h * 0.25, w * 0.92, h * 0.33, w, h * 0.29);
  ctx.stroke();

  // Terrain contour grid for spatial parallax reference while gimbal pans
  ctx.strokeStyle = "rgba(255,255,255,0.045)";
  ctx.lineWidth = 1.5;
  for (let gx = 1; gx < 12; gx++) {
    ctx.beginPath();
    ctx.moveTo((gx / 12) * w, h * 0.34);
    ctx.lineTo((gx / 12) * w, h);
    ctx.stroke();
  }
  for (let gy = 4; gy < 10; gy++) {
    ctx.beginPath();
    ctx.moveTo(0, (gy / 10) * h);
    ctx.lineTo(w, (gy / 10) * h);
    ctx.stroke();
  }

  // Winding asphalt coastal circuit loop
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const drawRoadPath = () => {
    ctx.beginPath();
    const steps = 100;
    for (let i = 0; i <= steps; i++) {
      const p = evalCoastalRoad((i / steps) * Math.PI * 2);
      const px = p.x * w;
      const py = p.y * h;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
  };

  drawRoadPath();
  ctx.strokeStyle = "#475569";
  ctx.lineWidth = h * 0.088;
  ctx.stroke();

  drawRoadPath();
  ctx.strokeStyle = "#262D38";
  ctx.lineWidth = h * 0.072;
  ctx.stroke();

  drawRoadPath();
  ctx.save();
  ctx.setLineDash([18, 16]);
  ctx.strokeStyle = "#CBD5E1";
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.restore();

  // Mediterranean pines (parallax landmarks)
  const trees = [
    [0.11, 0.44, 24],
    [0.16, 0.72, 28],
    [0.32, 0.56, 22],
    [0.48, 0.62, 26],
    [0.64, 0.53, 25],
    [0.88, 0.46, 29],
    [0.84, 0.79, 24],
    [0.42, 0.88, 22],
  ];
  for (const [tx, ty, r] of trees) {
    const px = tx * w;
    const py = ty * h;
    ctx.fillStyle = "rgba(0,0,0,0.32)";
    ctx.beginPath();
    ctx.arc(px + 8, py + 8, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#1B4332";
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#2D6A4F";
    ctx.beginPath();
    ctx.arc(px - 4, py - 4, r * 0.65, 0, Math.PI * 2);
    ctx.fill();
  }
}

function renderCoastalActors(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  timeSec: number
) {
  const actors = getSceneActors("coastal", timeSec);

  // 1. White Speedboat on water
  const boat = actors[2];
  ctx.save();
  ctx.translate(boat.x * w, boat.y * h);
  ctx.rotate(boat.angle);
  ctx.fillStyle = "rgba(224, 242, 254, 0.35)";
  ctx.beginPath();
  ctx.moveTo(-26, 0);
  ctx.lineTo(-92, -16);
  ctx.lineTo(-92, 16);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "#F8FAFC";
  ctx.beginPath();
  ctx.moveTo(34, 0);
  ctx.quadraticCurveTo(14, -14, -28, -11);
  ctx.lineTo(-28, 11);
  ctx.quadraticCurveTo(14, 14, 34, 0);
  ctx.closePath();
  ctx.fill();
  ctx.fillStyle = "#0F172A";
  ctx.fillRect(-6, -6, 16, 12);
  ctx.restore();

  // 2. Red Sports Car
  const car = actors[0];
  ctx.save();
  ctx.translate(car.x * w, car.y * h);
  ctx.rotate(car.angle);
  ctx.fillStyle = "rgba(0,0,0,0.45)";
  roundRect(ctx, -34, -15, 72, 36, 10);
  ctx.fill();
  ctx.fillStyle = "#E11D48";
  roundRect(ctx, -36, -18, 72, 36, 10);
  ctx.fill();
  ctx.fillStyle = "#FFF1F2";
  ctx.fillRect(-34, -3, 68, 6);
  ctx.fillStyle = "#0F172A";
  roundRect(ctx, -14, -13, 30, 26, 5);
  ctx.fill();
  ctx.fillStyle = "#BE123C";
  roundRect(ctx, -8, -10, 16, 20, 3);
  ctx.fill();
  ctx.fillStyle = "#FEF08A";
  ctx.fillRect(32, -13, 4, 7);
  ctx.fillRect(32, 6, 4, 7);
  ctx.restore();

  // 3. Yellow Racing Motorcycle
  const moto = actors[1];
  ctx.save();
  ctx.translate(moto.x * w, moto.y * h);
  ctx.rotate(moto.angle);
  ctx.fillStyle = "rgba(0,0,0,0.4)";
  roundRect(ctx, -20, -8, 44, 20, 6);
  ctx.fill();
  ctx.fillStyle = "#FACC15";
  roundRect(ctx, -22, -10, 44, 20, 6);
  ctx.fill();
  ctx.fillStyle = "#1E293B";
  ctx.beginPath();
  ctx.arc(0, 0, 9, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#38BDF8";
  ctx.fillRect(4, -5, 4, 10);
  ctx.restore();

  // 4. Cyan Quadcopter Drone flying overhead
  const drone = actors[3];
  ctx.save();
  ctx.translate(drone.x * w, drone.y * h);
  ctx.rotate(drone.angle);
  ctx.strokeStyle = "#38BDF8";
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(-20, -20);
  ctx.lineTo(20, 20);
  ctx.moveTo(20, -20);
  ctx.lineTo(-20, 20);
  ctx.stroke();
  for (const [rx, ry] of [
    [-20, -20],
    [20, -20],
    [-20, 20],
    [20, 20],
  ]) {
    ctx.strokeStyle = "rgba(224, 242, 254, 0.7)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(rx, ry, 10, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.fillStyle = "#0EA5E9";
  roundRect(ctx, -10, -10, 20, 20, 4);
  ctx.fill();
  ctx.restore();
}

function renderParkBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
) {
  ctx.fillStyle = "#1C3828";
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = "#20402D";
  for (let i = 0; i < 16; i += 2) {
    ctx.fillRect((i / 16) * w, 0, w / 16, h);
  }

  ctx.strokeStyle = "#B8A992";
  ctx.lineWidth = h * 0.065;
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.5, w * 0.34, h * 0.3, 0, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeStyle = "#8E8477";
  ctx.lineWidth = h * 0.042;
  ctx.beginPath();
  ctx.ellipse(w * 0.5, h * 0.5, w * 0.22, h * 0.19, 0, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = "#334155";
  ctx.fillRect(0, h * 0.76, w, h * 0.11);
  ctx.strokeStyle = "#E2E8F0";
  ctx.setLineDash([20, 14]);
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, h * 0.815);
  ctx.lineTo(w, h * 0.815);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = "#64748B";
  ctx.beginPath();
  ctx.arc(w * 0.5, h * 0.5, h * 0.095, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#0EA5E9";
  ctx.beginPath();
  ctx.arc(w * 0.5, h * 0.5, h * 0.075, 0, Math.PI * 2);
  ctx.fill();

  const treeCoords = [
    [0.1, 0.16, 36],
    [0.9, 0.18, 38],
    [0.12, 0.62, 32],
    [0.88, 0.64, 34],
    [0.34, 0.14, 28],
    [0.68, 0.14, 30],
  ];
  for (const [tx, ty, r] of treeCoords) {
    ctx.fillStyle = "rgba(0,0,0,0.28)";
    ctx.beginPath();
    ctx.arc(tx * w + 8, ty * h + 8, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#14532D";
    ctx.beginPath();
    ctx.arc(tx * w, ty * h, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#166534";
    ctx.beginPath();
    ctx.arc(tx * w - 5, ty * h - 5, r * 0.68, 0, Math.PI * 2);
    ctx.fill();
  }
}

function renderParkActors(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  timeSec: number
) {
  const ripple = ((timeSec * 0.5) % 1) * h * 0.07;
  ctx.strokeStyle = "rgba(255,255,255,0.45)";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(w * 0.5, h * 0.5, ripple, 0, Math.PI * 2);
  ctx.stroke();

  const actors = getSceneActors("park", timeSec);
  drawTopDownPerson(ctx, actors[0].x * w, actors[0].y * h, actors[0].angle, "#F97316", "#FFEDD5", timeSec * 8);
  drawTopDownPerson(ctx, actors[1].x * w, actors[1].y * h, actors[1].angle, "#10B981", "#D1FAE5", timeSec * 7);
  drawTopDownPerson(ctx, actors[3].x * w, actors[3].y * h, actors[3].angle, "#EC4899", "#FCE7F3", timeSec * 5);

  const bike = actors[2];
  ctx.save();
  ctx.translate(bike.x * w, bike.y * h);
  ctx.fillStyle = "rgba(0,0,0,0.35)";
  roundRect(ctx, -28, -9, 58, 22, 6);
  ctx.fill();
  ctx.fillStyle = "#0F172A";
  ctx.fillRect(-30, -3, 60, 6);
  ctx.fillStyle = "#3B82F6";
  roundRect(ctx, -14, -14, 28, 28, 8);
  ctx.fill();
  ctx.fillStyle = "#F8FAFC";
  ctx.beginPath();
  ctx.arc(4, 0, 8, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function renderArenaBackdrop(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number
) {
  ctx.fillStyle = "#164E33";
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = "#195A3B";
  for (let i = 0; i < 12; i += 2) {
    ctx.fillRect((i / 12) * w, 0, w / 12, h);
  }

  ctx.strokeStyle = "rgba(241, 245, 249, 0.72)";
  ctx.lineWidth = 3;
  const padX = w * 0.08;
  const padY = h * 0.1;
  ctx.strokeRect(padX, padY, w - padX * 2, h - padY * 2);

  ctx.beginPath();
  ctx.moveTo(w * 0.5, padY);
  ctx.lineTo(w * 0.5, h - padY);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(w * 0.5, h * 0.5, h * 0.16, 0, Math.PI * 2);
  ctx.stroke();

  ctx.strokeRect(padX, h * 0.28, w * 0.13, h * 0.44);
  ctx.strokeRect(w - padX - w * 0.13, h * 0.28, w * 0.13, h * 0.44);
}

function renderArenaActors(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  timeSec: number
) {
  const actors = getSceneActors("arena", timeSec);

  drawTopDownPerson(ctx, actors[1].x * w, actors[1].y * h, actors[1].angle, "#EF4444", "#FEE2E2", timeSec * 10);
  drawTopDownPerson(ctx, actors[2].x * w, actors[2].y * h, actors[2].angle, "#EAB308", "#FEF9C3", timeSec * 9);
  drawTopDownPerson(ctx, actors[3].x * w, actors[3].y * h, actors[3].angle, "#F8FAFC", "#CBD5E1", timeSec * 8);

  const ball = actors[0];
  ctx.save();
  ctx.translate(ball.x * w, ball.y * h);
  ctx.fillStyle = "rgba(0,0,0,0.4)";
  ctx.beginPath();
  ctx.arc(5, 6, 15, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#FF6B00";
  ctx.beginPath();
  ctx.arc(0, 0, 15, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#FFF7ED";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(0, 0, 14, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

function drawTopDownPerson(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angle: number,
  jacketColor: string,
  accentColor: string,
  stridePhase: number
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  const swing = Math.sin(stridePhase) * 6;
  // Shadow
  ctx.fillStyle = "rgba(0,0,0,0.35)";
  ctx.beginPath();
  ctx.ellipse(5, 6, 18, 22, 0, 0, Math.PI * 2);
  ctx.fill();
  // Shoulders & jacket
  ctx.fillStyle = jacketColor;
  roundRect(ctx, -13, -21, 26, 42, 11);
  ctx.fill();
  // Swinging arms
  ctx.fillStyle = accentColor;
  ctx.beginPath();
  ctx.arc(swing, -21, 6, 0, Math.PI * 2);
  ctx.arc(-swing, 21, 6, 0, Math.PI * 2);
  ctx.fill();
  // Head
  ctx.fillStyle = "#0F172A";
  ctx.beginPath();
  ctx.arc(2, 0, 11, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = accentColor;
  ctx.beginPath();
  ctx.arc(7, 0, 4, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}
