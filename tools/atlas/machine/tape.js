// The tape: the floor of the world. A recorded run printed onto one strip that slides under a fixed playhead.
//
//   x is the record's position: its seq (log time) or its wall-clock moment (wall time).
//   Three tracks: timeline entries in ink, journal operations in fine ink, bus events in pencil that fades.
//   Left of the playhead is printed history, winding onto the stores; right of it is blank stock.
import * as THREE from "three";

export const TRACKS = { timeline: [3.0, 5.2], journal: [5.35, 6.25], bus: [6.4, 7.3] };
const TAPE_Z = [2.7, 7.5];
const PITCH = 0.72;
const STOCK = "#ece5d3";
const KIND = {
  user: ["#c9b48a", "user"],
  assistant: ["#8a5fd0", "model"],
  tool_use: ["#d08a2c", "tool call"],
  tool_result: ["#d08a2c", "tool result"],
  turn_boundary: ["#2b3138", "turn"],
};
const kindOf = (r) => KIND[r.kind] ?? ["#9a958a", r.kind ?? "entry"];

export function createTape({ renderer, takeUpX = -30 }) {
  const root = new THREE.Group();
  const depth = TAPE_Z[1] - TAPE_Z[0],
    zMid = (TAPE_Z[0] + TAPE_Z[1]) / 2;

  const stock = new THREE.Mesh(
    new THREE.PlaneGeometry(400, depth),
    new THREE.MeshStandardMaterial({ color: STOCK, roughness: 0.92 }),
  );
  stock.rotation.x = -Math.PI / 2;
  stock.position.set(0, 0.0, zMid);
  stock.receiveShadow = true;
  root.add(stock);
  for (const z of TAPE_Z) {
    const edge = new THREE.Mesh(
      new THREE.BoxGeometry(400, 0.05, 0.06),
      new THREE.MeshStandardMaterial({ color: "#b9b09a" }),
    );
    edge.position.set(0, 0.02, z);
    root.add(edge);
  }

  // Printed history: one plane, one texture. The shader hides what lies right of the playhead or past the take-up reel,
  // and fades the pencil track with distance from the playhead.
  const uniforms = {
    map: { value: null },
    uPlay: { value: 0 },
    uLeft: { value: takeUpX },
    uBus: { value: new THREE.Vector2(0, 0) },
    uFade: { value: 14 },
  };
  const printedMat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    vertexShader: `varying vec2 vUv; varying float vX;
      void main() { vUv = uv; vec4 w = modelMatrix * vec4(position, 1.0); vX = w.x; gl_Position = projectionMatrix * viewMatrix * w; }`,
    fragmentShader: `uniform sampler2D map; uniform float uPlay; uniform float uLeft; uniform vec2 uBus; uniform float uFade;
      varying vec2 vUv; varying float vX;
      void main() {
        if (vX > uPlay || vX < uLeft) discard;
        vec4 c = texture2D(map, vUv);
        if (vUv.y > uBus.x && vUv.y < uBus.y) c.a *= exp(-(uPlay - vX) / uFade);
        gl_FragColor = c;
      }`,
  });
  let printed = null;

  const sheet = new THREE.Mesh(
    new THREE.BoxGeometry(0.06, 2.4, depth + 0.4),
    new THREE.MeshBasicMaterial({
      color: "#fff6dc",
      transparent: true,
      opacity: 0.55,
      depthWrite: false,
    }),
  );
  sheet.position.set(0, 1.2, zMid);
  root.add(sheet);

  let rows = [],
    xs = [],
    mode = "log",
    span = 0,
    keep = null;

  function layout() {
    if (mode === "log") xs = rows.map((_, i) => i * PITCH);
    else {
      const T = Math.max(1, rows.at(-1)?.t ?? 1),
        L = Math.max(rows.length * PITCH, 20);
      xs = rows.map((r) => ((r.t ?? 0) / T) * L);
    }
    span = (xs.at(-1) ?? 0) + 4;
  }

  function draw() {
    if (printed) {
      root.remove(printed);
      printed.geometry.dispose();
      uniforms.map.value?.dispose();
      printed = null;
    }
    if (!rows.length) return;
    const W = span,
      D = depth;
    const ppu = Math.min(64, 16000 / W);
    const c = document.createElement("canvas");
    c.width = Math.ceil(W * ppu);
    c.height = Math.ceil(D * ppu);
    const g = c.getContext("2d");
    g.scale(ppu, ppu);
    const zt = (z) => z - TAPE_Z[0];
    // With a filter set, the records it does not keep are printed faint: the tape stays whole, the eye goes to the kept ones.
    const ink = (r) => (g.globalAlpha = !keep || keep(r) ? 1 : 0.14);
    // Tick and execution marks along the far edge.
    let tick = null,
      exec = null;
    g.font = "600 0.16px IBM Plex Mono, monospace";
    rows.forEach((r, i) => {
      if (r.exec !== exec || r.tick !== tick) {
        exec = r.exec;
        tick = r.tick;
        if (tick == null) return;
        g.fillStyle = "#3a3f46";
        g.fillRect(xs[i], 0, 0.03, zt(TRACKS.timeline[0]));
        g.fillText(`tick ${tick}`, xs[i] + 0.06, 0.2);
      }
    });
    // Timeline: each entry is printed as a cell that ends where it was written and covers the stretch since the
    // previous entry, so the model's reply spans its own stream and is complete the moment it reaches the playhead.
    const tl = rows.map((r, i) => [r, i]).filter(([r]) => r.track === "timeline");
    tl.forEach(([r, i], k) => {
      ink(r);
      const end = xs[i],
        prev = k > 0 ? xs[tl[k - 1][1]] + 0.08 : end - 9;
      const w = Math.max(PITCH * 0.9, Math.min(end - prev, 9)),
        x0 = end - w;
      const [col, label] = kindOf(r);
      const z0 = zt(TRACKS.timeline[0]),
        d = TRACKS.timeline[1] - TRACKS.timeline[0];
      if (r.kind === "turn_boundary") {
        g.fillStyle = col;
        g.fillRect(x0, z0, 0.12, d);
        return;
      }
      g.fillStyle = col;
      g.fillRect(x0, z0 + 0.12, w, d - 0.24);
      if (r.kind === "assistant") {
        g.fillStyle = "rgba(255,255,255,0.35)";
        g.fillRect(x0, z0 + d / 2 - 0.05, w, 0.1);
      }
      if (r.kind === "tool_result" || r.kind === "tool_use") {
        g.fillStyle = col;
        g.fillRect(x0 + 0.1, z0 + d - 0.14, 0.4, 0.14);
      }
      g.fillStyle = r.kind === "assistant" || r.kind === "turn_boundary" ? "#f4f1e8" : "#1d2228";
      g.font = "700 0.22px IBM Plex Mono, monospace";
      g.fillText(
        `${label}${r.tseq != null ? ` #${r.tseq}` : ""}`,
        x0 + 0.12,
        z0 + 0.48,
        Math.max(w - 0.2, 0.3),
      );
      if (r.text) {
        g.font = "0.19px IBM Plex Sans, sans-serif";
        const words = String(r.text).replace(/\s+/g, " ");
        for (let line = 0, at = 0; line < 4 && at < words.length; line++) {
          let n = Math.max(4, Math.floor((w - 0.24) / 0.1));
          const s = words.slice(at, at + n);
          g.fillText(s, x0 + 0.12, z0 + 0.82 + line * 0.28, w - 0.2);
          at += n;
        }
      }
    });
    // Journal: a hairline per envelope; a terminal runs the full track. Asks are bracketed in amber.
    const jz0 = zt(TRACKS.journal[0]),
      jd = TRACKS.journal[1] - TRACKS.journal[0];
    // An ask is bracketed from its elicitation's first record to its terminal.
    const askFrom = new Map();
    rows.forEach((r, i) => {
      if (r.surface === "elicitation" && r.op) {
        if (r.phase === "terminal" && askFrom.has(r.op)) {
          const x0 = askFrom.get(r.op);
          g.fillStyle = "rgba(208,138,44,0.35)";
          g.fillRect(x0, jz0, xs[i] - x0, jd);
          g.fillStyle = "#d08a2c";
          g.fillRect(x0, jz0, xs[i] - x0, 0.06);
          askFrom.delete(r.op);
        } else if (!askFrom.has(r.op)) askFrom.set(r.op, xs[i]);
      }
      if (r.track !== "journal") return;
      ink(r);
      const full = /terminal|succeeded|failed|completed|vetoed/i.test(r.phase ?? "");
      g.fillStyle = full ? "#1d2228" : "#5a6068";
      g.fillRect(
        xs[i],
        jz0 + (full ? 0.05 : jd * 0.45),
        full ? 0.035 : 0.022,
        full ? jd - 0.1 : jd * 0.5,
      );
    });
    for (const x0 of askFrom.values()) {
      g.fillStyle = "rgba(208,138,44,0.35)";
      g.fillRect(x0, jz0, span - x0, jd);
    }
    // Bus: pencil strokes.
    const bz0 = zt(TRACKS.bus[0]),
      bd = TRACKS.bus[1] - TRACKS.bus[0];
    g.strokeStyle = "rgba(60,64,70,0.7)";
    g.lineWidth = 0.025;
    rows.forEach((r, i) => {
      if (r.track !== "bus") return;
      ink(r);
      const h = 0.25 + ((i * 37) % 10) / 20;
      g.beginPath();
      g.moveTo(xs[i], bz0 + bd / 2 - h / 2);
      g.lineTo(xs[i] + 0.05, bz0 + bd / 2 + h / 2);
      g.stroke();
    });
    g.globalAlpha = 1;
    // A crash: process 1 stops mid-run and a new process resumes from the record. Cut the tape there.
    rows.forEach((r, i) => {
      if (r.name !== "app:command:resume-session" || r.phase !== "requested") return;
      g.fillStyle = "#c4513f";
      g.fillRect(xs[i] - 0.18, 0, 0.08, D);
      g.font = "700 0.2px Barlow Condensed, sans-serif";
      g.fillText("CRASH · RESUME", xs[i] - 0.1, D - 0.1);
    });
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
    uniforms.map.value = tex;
    // Canvas top is the tape's far edge; on the plane that is uv.y = 1.
    uniforms.uBus.value.set(1 - zt(TRACKS.bus[1]) / D, 1 - zt(TRACKS.bus[0]) / D);
    const geo = new THREE.PlaneGeometry(W, D);
    geo.translate(W / 2, 0, 0);
    printed = new THREE.Mesh(geo, printedMat);
    printed.rotation.x = -Math.PI / 2;
    printed.position.set(0, 0.012, zMid);
    printed.renderOrder = 2;
    root.add(printed);
  }

  const xAt = (p) => {
    if (!xs.length) return 0;
    const i = Math.max(0, Math.min(xs.length - 1, Math.floor(p))),
      f = p - i;
    return i + 1 < xs.length ? xs[i] + (xs[i + 1] - xs[i]) * f : xs[i];
  };
  // The playhead stays at x = 0; the printed strip slides so record p sits under it (a hair past, so it is printed).
  const pose = (p) => {
    if (printed) printed.position.x = -xAt(p) - 0.02;
  };
  // The record index whose x is nearest to a given offset from the playhead.
  const indexAt = (p, dx) => {
    const target = xAt(p) + dx;
    let lo = 0,
      hi = xs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  return {
    root,
    stock,
    get rows() {
      return rows;
    },
    get mode() {
      return mode;
    },
    load(r) {
      rows = r ?? [];
      layout();
      draw();
    },
    setMode(m) {
      mode = m;
      layout();
      draw();
    },
    setFilter(f) {
      keep = f;
      draw();
    },
    pose,
    indexAt,
    xAt,
  };
}
