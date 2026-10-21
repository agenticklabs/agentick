// The inspection bench: one package opened up, built entirely from extracted data by one grammar.
//
//   package → a tray (the casing with its lid off)      file → a board
//   class → a chip, its methods → pins                   function → a small part, coloured by complexity
//   command → a connector on the back edge, with two test points (its onBefore / onAfter hooks)
//   Effect ↔ Promise crossing → a level shifter          TODO → a red flag
//   dependency → a ribbon cable off the left edge        exports → gold fingers on the front edge
import * as THREE from "three";

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const DOUBLES = /fake|stub|testing|mock/i;
const PCB = "#1f5a45";
const GOLD = new THREE.MeshStandardMaterial({ color: "#d4a640", metalness: 0.7, roughness: 0.35 });
const CHIP = new THREE.MeshStandardMaterial({ color: "#1c1f24", roughness: 0.55 });
const SHIFTER = new THREE.MeshStandardMaterial({ color: "#e2c044", roughness: 0.5 });
const FLAG = new THREE.MeshStandardMaterial({
  color: "#c8463a",
  roughness: 0.6,
  side: THREE.DoubleSide,
});
const TRAY = new THREE.MeshStandardMaterial({ color: "#5d646d", metalness: 0.55, roughness: 0.5 });
const SOCKET = new THREE.MeshStandardMaterial({ color: "#2a2e34", roughness: 0.6 });
const PART_BY_CC = [
  [2, new THREE.MeshStandardMaterial({ color: "#cdb98e", roughness: 0.6 })],
  [5, new THREE.MeshStandardMaterial({ color: "#d79b58", roughness: 0.6 })],
  [10, new THREE.MeshStandardMaterial({ color: "#d4683a", roughness: 0.6 })],
  [Infinity, new THREE.MeshStandardMaterial({ color: "#b8302a", roughness: 0.6 })],
];
const partMat = (cc) => PART_BY_CC.find(([max]) => cc <= max)[1];
const hookName = (command) => {
  const [s, a] = command.split(":");
  const pc = (x) =>
    x
      .split(/[-_]/)
      .map((w) => w[0].toUpperCase() + w.slice(1))
      .join("");
  return a ? [`onBefore${pc(s)}${pc(a)}`, `onAfter${pc(s)}${pc(a)}`] : [];
};

function canvasTexture(renderer, wUnits, dUnits, draw, maxPx = 4096, ppu = 140) {
  const s = Math.min(ppu, maxPx / wUnits, maxPx / dUnits);
  const c = document.createElement("canvas");
  c.width = Math.max(2, Math.round(wUnits * s));
  c.height = Math.max(2, Math.round(dUnits * s));
  const g = c.getContext("2d");
  g.scale(s, s);
  draw(g);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  return tex;
}
const fit = (g, text, maxW) => {
  let t = text;
  while (t.length > 3 && g.measureText(t).width > maxW) t = t.slice(0, -2);
  return t === text ? t : `${t}…`;
};

// Class methods arrive as "Class.method"; anything else on the file is a free function.
function membersOf(file) {
  const byClass = new Map(file.classes.map((c) => [c.name, []]));
  const loose = [];
  for (const f of file.allFns ?? []) {
    const dot = f.n.indexOf(".");
    const owner = dot > 0 ? f.n.slice(0, dot) : null;
    if (owner && byClass.has(owner)) byClass.get(owner).push({ ...f, short: f.n.slice(dot + 1) });
    else loose.push({ ...f, short: f.n });
  }
  return { byClass, loose };
}

function layoutBoard(file) {
  const { byClass, loose } = membersOf(file);
  const W = clamp(Math.sqrt(file.loc) * 0.17, 2.6, 8.5);
  const M = 0.3;
  let x = M,
    z = 0.75,
    rowD = 0;
  const chips = [];
  for (const cls of file.classes) {
    const pins = byClass.get(cls.name);
    const perSide = Math.max(1, Math.ceil(pins.length / 2));
    const w = clamp(0.8 + perSide * 0.14, 1.2, W - 2 * M);
    const d = 1;
    if (x + w > W - M && x > M) {
      x = M;
      z += rowD + 0.75;
      rowD = 0;
    }
    chips.push({
      cls,
      pins,
      x,
      z,
      w,
      d,
      h: 0.14 + clamp(Math.max(0, ...pins.map((p) => p.cc)) / 60, 0, 0.22),
    });
    x += w + 0.5;
    rowD = Math.max(rowD, d);
  }
  if (chips.length) z += rowD + 0.8;
  x = M;
  const parts = [];
  for (const fn of loose) {
    const w = clamp(0.22 + fn.len / 260, 0.22, 0.75),
      slot = Math.max(w, Math.min(fn.short.length, 16) * 0.062) + 0.28;
    if (x + slot > W - M && x > M) {
      x = M;
      z += 0.62;
    }
    parts.push({ fn, x, z, w, d: 0.17 });
    x += slot;
  }
  if (parts.length) z += 0.75;
  const shifters = file.crossings.map((c, i) => ({
    c,
    x: M + 0.1 + (i % 10) * 0.48,
    z: z + 0.25 + Math.floor(i / 10) * 0.42,
  }));
  if (shifters.length) z += 0.5 + Math.ceil(shifters.length / 10) * 0.42;
  const todos = file.todos.map((t, i) => ({
    t,
    x: M + 0.2 + (i % 8) * 0.7,
    z: z + 0.4 + Math.floor(i / 8) * 0.7,
  }));
  if (todos.length) z += 0.4 + Math.ceil(todos.length / 8) * 0.7;
  return { file, W, D: Math.max(z + M, 1.6), chips, parts, shifters, todos };
}

export function createBench({ scene, renderer, filesByPkg, pkgs, layerColour }) {
  const root = new THREE.Group();
  root.visible = false;
  scene.add(root);
  const pickables = [];
  let state = null;

  const add = (geom, mat, x, y, z, info, parent = root, edges = true) => {
    const m = new THREE.Mesh(geom, mat);
    m.position.set(x, y, z);
    m.castShadow = true;
    m.receiveShadow = true;
    if (edges)
      m.add(
        new THREE.LineSegments(
          new THREE.EdgesGeometry(geom, 30),
          new THREE.LineBasicMaterial({ color: "#0e1114", transparent: true, opacity: 0.45 }),
        ),
      );
    if (info) {
      m.userData.info = info;
      pickables.push(m);
    }
    parent.add(m);
    return m;
  };

  function buildBoard(L, at, tint) {
    const { file, W, D } = L;
    const g = new THREE.Group();
    g.position.copy(at);
    root.add(g);
    const silk = canvasTexture(renderer, W, D, (c) => {
      c.fillStyle = tint;
      c.fillRect(0, 0, W, D);
      c.strokeStyle = "rgba(210, 190, 120, 0.12)";
      c.lineWidth = 0.025;
      for (let y = 0.9; y < D; y += 0.22) {
        c.beginPath();
        c.moveTo(0.15, y);
        c.lineTo(W - 0.15, y);
        c.stroke();
      }
      c.strokeStyle = "rgba(255,255,255,0.75)";
      c.lineWidth = 0.02;
      c.strokeRect(0.08, 0.08, W - 0.16, D - 0.16);
      c.fillStyle = "#f4f1e8";
      c.font = "600 0.26px IBM Plex Mono, monospace";
      c.fillText(fit(c, file.id.split("/").slice(3).join("/") || file.id, W - 1.4), 0.25, 0.45);
      c.font = "0.17px IBM Plex Mono, monospace";
      c.fillStyle = "rgba(244,241,232,0.7)";
      c.textAlign = "right";
      c.fillText(`${file.loc} lines`, W - 0.25, 0.45);
      c.textAlign = "left";
      c.font = "0.12px IBM Plex Mono, monospace";
      c.fillStyle = "#f4f1e8";
      for (const p of L.parts)
        c.fillText(fit(c, `${p.fn.short} ${p.fn.l}`, Math.max(p.w, 1.1)), p.x, p.z + p.d + 0.17);
      if (L.shifters.length) {
        c.fillStyle = "rgba(244,241,232,0.7)";
        c.fillText("⇄ Effect / Promise crossings", 0.3, L.shifters[0].z - 0.05);
      }
      for (const t of L.todos)
        c.fillText(fit(c, `TODO ${t.t.tag || t.t.text}`, 0.68), t.x - 0.15, t.z + 0.32);
    });
    const name = file.id.split("/").pop();
    const card = canvasTexture(
      renderer,
      W,
      D,
      (c) => {
        c.fillStyle = tint;
        c.fillRect(0, 0, W, D);
        c.strokeStyle = "rgba(255,255,255,0.75)";
        c.lineWidth = 0.03;
        c.strokeRect(0.08, 0.08, W - 0.16, D - 0.16);
        const size = Math.min(0.62, (W - 0.5) / Math.max(4, name.length * 0.52));
        c.fillStyle = "#f4f1e8";
        c.textAlign = "center";
        c.font = `600 ${size}px IBM Plex Mono, monospace`;
        c.fillText(name, W / 2, D / 2);
        c.font = `${size * 0.6}px IBM Plex Mono, monospace`;
        c.fillStyle = "rgba(244,241,232,0.65)";
        c.fillText(`${file.loc} lines`, W / 2, D / 2 + size * 1.1);
      },
      2048,
      90,
    );
    const topMat = new THREE.MeshStandardMaterial({ map: card, roughness: 0.75 });
    const pcbMat = [CHIP, CHIP, topMat, CHIP, CHIP, CHIP];
    const pcb = add(
      new THREE.BoxGeometry(W, 0.08, D),
      pcbMat,
      0,
      0.04,
      0,
      {
        kind: "board",
        title: file.id.split("/").pop(),
        sub: `${file.loc} lines · ${file.classes.length} classes · ${(file.allFns ?? []).length} functions`,
        ref: { file: file.id, line: 1 },
        file,
      },
      g,
    );
    pcb.userData.board = L;
    const local = (x, z) => [x - W / 2, z - D / 2];
    const found = new Map();
    for (const ch of L.chips) {
      const [cx, cz] = local(ch.x + ch.w / 2, ch.z + ch.d / 2);
      const top = canvasTexture(renderer, ch.w, ch.d, (c) => {
        c.fillStyle = "#1c1f24";
        c.fillRect(0, 0, ch.w, ch.d);
        c.fillStyle = "#c9ccd1";
        c.font = "600 0.17px IBM Plex Mono, monospace";
        c.fillText(fit(c, ch.cls.name, ch.w - 0.2), 0.12, 0.36);
        c.font = "0.11px IBM Plex Mono, monospace";
        c.fillStyle = "#8e939b";
        c.fillText(
          fit(c, `L${ch.cls.line}${ch.cls.extends ? ` · ${ch.cls.extends}` : ""}`, ch.w - 0.2),
          0.12,
          0.56,
        );
        c.fillText(`${ch.pins.length} methods`, 0.12, 0.74);
        c.beginPath();
        c.arc(ch.w - 0.18, 0.18, 0.06, 0, Math.PI * 2);
        c.fill();
      });
      const chip = add(
        new THREE.BoxGeometry(ch.w, ch.h, ch.d),
        [
          CHIP,
          CHIP,
          new THREE.MeshStandardMaterial({ map: top, roughness: 0.5 }),
          CHIP,
          CHIP,
          CHIP,
        ],
        cx,
        0.08 + ch.h / 2,
        cz,
        {
          kind: "chip",
          title: ch.cls.name,
          sub: `${ch.cls.extends ? `extends ${ch.cls.extends} · ` : ""}${ch.pins.length} methods`,
          ref: { file: file.id, line: ch.cls.line },
          cls: ch.cls,
          pins: ch.pins,
          file,
        },
        g,
      );
      chip.userData.chip = ch;
      const perSide = Math.max(1, Math.ceil(ch.pins.length / 2));
      ch.pins.forEach((pin, i) => {
        const side = i % 2 ? 1 : -1,
          k = Math.floor(i / 2);
        const px = cx - ch.w / 2 + ((k + 1) * ch.w) / (perSide + 1);
        const m = add(
          new THREE.BoxGeometry(0.07, 0.05, 0.18),
          GOLD,
          px,
          0.1,
          cz + side * (ch.d / 2 + 0.08),
          {
            kind: "pin",
            title: `${ch.cls.name}.${pin.short}`,
            sub: `line ${pin.l} · ${pin.len} lines · cc ${pin.cc}`,
            ref: { file: file.id, line: pin.l },
          },
          g,
          false,
        );
        found.set(pin.short, m);
      });
    }
    for (const p of L.parts) {
      const [x, z] = local(p.x + p.w / 2, p.z + p.d / 2);
      const m = add(
        new THREE.BoxGeometry(p.w, 0.08, p.d),
        partMat(p.fn.cc),
        x,
        0.12,
        z,
        {
          kind: "part",
          title: p.fn.short,
          sub: `line ${p.fn.l} · ${p.fn.len} lines · cc ${p.fn.cc} · cog ${p.fn.cog}`,
          ref: { file: file.id, line: p.fn.l },
        },
        g,
      );
      found.set(p.fn.short, m);
    }
    for (const s of L.shifters) {
      const [x, z] = local(s.x + 0.15, s.z + 0.1);
      add(
        new THREE.BoxGeometry(0.3, 0.12, 0.2),
        SHIFTER,
        x,
        0.14,
        z,
        {
          kind: "shifter",
          title: "Level shifter",
          sub: `${s.c.kind} · line ${s.c.line}: Effect and Promise meet here`,
          ref: { file: file.id, line: s.c.line },
        },
        g,
      );
    }
    for (const t of L.todos) {
      const [x, z] = local(t.x, t.z);
      add(new THREE.CylinderGeometry(0.02, 0.02, 0.5, 6), SOCKET, x, 0.33, z, null, g, false);
      const tri = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, 0, 0),
        new THREE.Vector3(0.28, -0.08, 0),
        new THREE.Vector3(0, -0.16, 0),
      ]);
      tri.computeVertexNormals();
      add(
        tri,
        FLAG,
        x,
        0.57,
        z,
        {
          kind: "todo",
          title: `TODO${t.t.tag ? `(${t.t.tag})` : ""}`,
          sub: t.t.text,
          ref: { file: file.id, line: t.t.line },
        },
        g,
        false,
      );
    }
    return { g, pcb, found, L, silk, card, topMat };
  }

  // Files gather into bays: a piece's declared stages in order, else its directories. Test fixtures get their own rig.
  function bayOf(rel, spec) {
    const hit = spec?.bays?.find((b) => b.match.some((m) => rel === m || rel.startsWith(m)));
    if (hit) return hit.id;
    if (DOUBLES.test(rel) || rel.startsWith("testing/")) return "test rig";
    return rel.includes("/") ? rel.split("/").slice(0, -1).join("/") : "(root)";
  }
  function packBay(layouts, cap) {
    const area = layouts.reduce((s, l) => s + l.W * l.D, 0);
    const w = clamp(Math.sqrt(area) * 1.3, Math.max(...layouts.map((l) => l.W)), cap);
    let x = 0,
      z = 0,
      rowD = 0;
    const at = [];
    for (const l of layouts) {
      if (x + l.W > w && x > 0) {
        x = 0;
        z += rowD + 0.6;
        rowD = 0;
      }
      at.push({ l, x, z });
      x += l.W + 0.6;
      rowD = Math.max(rowD, l.D);
    }
    return { at, w: Math.max(...at.map((a) => a.x + a.l.W)), d: z + rowD };
  }

  function open(pkgId, spec = {}, opts = {}) {
    close();
    const internals = spec.internals;
    const pkg = pkgs.get(pkgId);
    const files = (filesByPkg.get(pkgId) ?? []).filter((f) => f.loc > 0);
    const srcPrefix = `packages/${pkg?.dir}/src/`;
    const groups = new Map();
    let rig = 0;
    for (const f of files) {
      const id = bayOf(f.id.replace(srcPrefix, ""), spec);
      if (id === "test rig" && !opts.rig) {
        rig++;
        continue;
      }
      (groups.get(id) ?? groups.set(id, []).get(id)).push(layoutBoard(f));
    }
    const declared = spec.bays ?? [];
    const meta = (id) =>
      declared.find((b) => b.id === id) ?? {
        id,
        caption: id === "(root)" ? "top level" : id,
        side: id === "test rig",
      };
    const order = [...groups.keys()].sort((a, b) => {
      const ia = declared.findIndex((d) => d.id === a),
        ib = declared.findIndex((d) => d.id === b);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      if (a === "test rig" || b === "test rig") return a === "test rig" ? 1 : -1;
      return (
        groups.get(b).reduce((s, l) => s + l.W * l.D, 0) -
        groups.get(a).reduce((s, l) => s + l.W * l.D, 0)
      );
    });
    const PAD = 0.5,
      CAP = 1.35,
      GAP = 1.8;
    const bays = order.map((id) => {
      const ls = groups.get(id).sort((a, b) => b.D * b.W - a.D * a.W);
      const packed = packBay(ls, meta(id).side ? 12 : 14);
      const title = meta(id).title ?? id;
      return {
        ...meta(id),
        id,
        packed,
        w: Math.max(packed.w + 2 * PAD, title.length * 0.27 + 0.8),
        d: packed.d + 2 * PAD + CAP,
      };
    });
    if (rig)
      bays.push({
        id: "test rig",
        title: "test rig",
        caption: `${rig} files · in the drawer`,
        side: true,
        drawer: rig,
        packed: { at: [] },
        w: 4.6,
        d: 2.6,
      });
    // The pipeline runs left to right in one row; side bays sit beneath it.
    const rows = [bays.filter((b) => !b.side), bays.filter((b) => b.side)];
    const placedBays = [];
    let rowZ = 0;
    for (const row of rows) {
      let x = 0,
        rowD = 0;
      for (const b of row) {
        placedBays.push({ ...b, x, z: rowZ });
        x += b.w + GAP;
        rowD = Math.max(rowD, b.d);
      }
      if (row.length) rowZ += rowD + GAP;
    }
    const TW = Math.max(9, ...placedBays.map((b) => b.x + b.w));
    const contentD = Math.max(rowZ - GAP, 2);
    const placed = placedBays.flatMap((b) =>
      b.packed.at.map((a) => ({ l: a.l, x: b.x + PAD + a.x, z: b.z + CAP + PAD + a.z })),
    );
    const commands = [];
    for (const f of files)
      for (const c of f.commands)
        if (!commands.some((k) => k.name === c.name)) commands.push({ ...c, file: f });
    const deps = [...new Set(files.flatMap((f) => f.imports))]
      .filter((d) => d.startsWith("@agentick/") && d !== pkgId)
      .sort();
    const entry = files.find((f) => /\/src\/index\.ts$/.test(f.id));
    const exports = (entry ?? { exports: files.flatMap((f) => f.exports) }).exports;

    const BACK = 3,
      FRONT = 2,
      LEFT = 3.6,
      RIGHT = 0.8;
    const trayW = TW + LEFT + RIGHT,
      trayD = contentD + BACK + FRONT;
    const tint = new THREE.Color(PCB).lerp(new THREE.Color(layerColour(pkgId)), 0.18).getStyle();

    const trayTex = canvasTexture(
      renderer,
      trayW,
      trayD,
      (c) => {
        c.fillStyle = "#4f565e";
        c.fillRect(0, 0, trayW, trayD);
        c.fillStyle = "rgba(255,255,255,0.05)";
        for (let y = 0; y < trayD; y += 0.5) c.fillRect(0, y, trayW, 0.02);
        c.fillStyle = "#eae6dc";
        c.font = "700 0.5px Barlow Condensed, sans-serif";
        c.fillText(pkgId.toUpperCase(), LEFT, trayD - 0.7);
        c.font = "0.2px IBM Plex Sans, sans-serif";
        c.fillStyle = "rgba(234,230,220,0.75)";
        c.fillText(fit(c, pkg?.description ?? "", trayW - LEFT - 1), LEFT, trayD - 0.35);
        c.font = "0.17px IBM Plex Mono, monospace";
        c.fillStyle = "#eae6dc";
        commands.forEach((cmd, i) => {
          const cx = LEFT + 0.2 + i * 2.6;
          c.fillText(fit(c, cmd.name, 2.4), cx, 2.55);
          c.fillStyle = "rgba(234,230,220,0.6)";
          c.fillText("B   A", cx + 0.15, 1.95);
          c.fillStyle = "#eae6dc";
        });
        if (!commands.length) {
          c.fillStyle = "rgba(234,230,220,0.5)";
          c.fillText("no declared commands", LEFT + 0.2, 1.4);
        }
        c.fillStyle = "#eae6dc";
        deps.forEach((d, i) =>
          c.fillText(
            fit(c, d.replace("@agentick/", ""), LEFT - 0.9),
            0.85,
            BACK + 0.45 + i * 1.05 + 0.75,
          ),
        );
        c.fillText(`EXPORTS ${exports.length}`, LEFT, BACK + contentD + 1.6);
        for (const b of placedBays) {
          const x0 = LEFT + b.x,
            z0 = BACK + b.z;
          c.fillStyle = b.side ? "rgba(120,140,160,0.14)" : "rgba(255,255,255,0.08)";
          c.fillRect(x0, z0, b.w, b.d);
          c.strokeStyle = b.side ? "rgba(160,180,200,0.4)" : "rgba(255,200,120,0.45)";
          c.lineWidth = 0.03;
          c.setLineDash(b.side ? [0.15, 0.1] : []);
          c.strokeRect(x0, z0, b.w, b.d);
          c.setLineDash([]);
          c.fillStyle = b.side ? "#c7d3de" : "#ffcf8a";
          c.font = "700 0.56px Barlow Condensed, sans-serif";
          c.fillText(fit(c, (b.title ?? b.id).toUpperCase(), b.w - 0.4), x0 + 0.25, z0 + 0.6);
          c.font = "0.24px IBM Plex Sans, sans-serif";
          c.fillStyle = "rgba(234,230,220,0.85)";
          c.fillText(
            fit(c, [b.station, b.caption].filter(Boolean).join(" · "), b.w - 0.4),
            x0 + 0.25,
            z0 + 0.98,
          );
          if (b.glyph === "funnel") {
            c.strokeStyle = "rgba(255,207,138,0.55)";
            c.lineWidth = 0.04;
            const fx = x0 + b.w - 1.6,
              fy = z0 + 0.55;
            for (let k = 0; k < 5; k++) {
              c.beginPath();
              c.moveTo(fx, fy - 0.36 + k * 0.18);
              c.lineTo(fx + 1.1, fy);
              c.stroke();
            }
            c.fillStyle = "#ffcf8a";
            c.font = "0.2px IBM Plex Mono, monospace";
            c.fillText("one tree", fx + 0.55, fy + 0.5);
          }
          if (b.glyph === "caught") {
            c.strokeStyle = "rgba(255,120,100,0.7)";
            c.lineWidth = 0.04;
            const fx = x0 + b.w - 1.3,
              fy = z0 + 0.25;
            c.strokeRect(fx, fy, 1, 0.55);
            c.fillStyle = "rgba(255,160,140,0.9)";
            c.font = "0.17px IBM Plex Mono, monospace";
            c.fillText("caught", fx + 0.18, fy + 0.36);
          }
          if (b.drawer) {
            c.fillStyle = "rgba(20,24,30,0.55)";
            c.fillRect(x0 + 0.3, z0 + 1.3, b.w - 0.6, 0.9);
            c.fillStyle = "#c7d3de";
            c.fillRect(x0 + b.w / 2 - 0.6, z0 + 1.68, 1.2, 0.12);
          }
        }
      },
      4096,
      64,
    );
    add(
      new THREE.BoxGeometry(trayW, 0.3, trayD),
      [
        TRAY,
        TRAY,
        new THREE.MeshStandardMaterial({ map: trayTex, metalness: 0.4, roughness: 0.55 }),
        TRAY,
        TRAY,
        TRAY,
      ],
      0,
      -0.15,
      0,
      { kind: "casing", title: pkgId, sub: pkg?.description ?? "", pkgId },
    );
    for (const [w, d, x2, z2] of [
      [trayW, 0.2, 0, -trayD / 2],
      [trayW, 0.2, 0, trayD / 2],
      [0.2, trayD, -trayW / 2, 0],
      [0.2, trayD, trayW / 2, 0],
    ])
      add(new THREE.BoxGeometry(w, 0.7, d), TRAY, x2, 0.35, z2, null, root);
    const lidMat = new THREE.MeshStandardMaterial({
      color: "#8f99a3",
      metalness: 0.5,
      roughness: 0.45,
      transparent: true,
      opacity: 0.92,
      depthWrite: false,
    });
    const lid = new THREE.Mesh(new THREE.BoxGeometry(trayW, 0.22, trayD), lidMat);
    lid.add(
      new THREE.LineSegments(
        new THREE.EdgesGeometry(lid.geometry),
        new THREE.LineDashedMaterial({ color: "#c5d6e3", dashSize: 0.3, gapSize: 0.2 }),
      ),
    );
    lid.children[0].computeLineDistances();
    const hinge = new THREE.Group();
    hinge.position.set(0, 0.82, -trayD / 2);
    lid.position.z = trayD / 2;
    hinge.add(lid);
    root.add(hinge);

    const corner = new THREE.Vector3(-trayW / 2, 0, -trayD / 2);
    const boards = placed.map(({ l, x: bx, z: bz }) =>
      buildBoard(
        l,
        new THREE.Vector3(corner.x + LEFT + bx + l.W / 2, 0.02, corner.z + BACK + bz + l.D / 2),
        DOUBLES.test(l.file.id) ? "#3b4a5a" : tint,
      ),
    );
    const boardOf = new Map(boards.map((b) => [b.L.file.id, b]));
    // The drawer front is what you click to pull the test rig out.
    for (const b of placedBays.filter((x) => x.drawer))
      add(
        new THREE.BoxGeometry(b.w - 0.6, 0.12, 0.9),
        SOCKET,
        corner.x + LEFT + b.x + b.w / 2,
        0.06,
        corner.z + BACK + b.z + 1.75,
        {
          kind: "drawer",
          title: `test rig · ${b.drawer} files`,
          sub: "click to pull the drawer out",
        },
      );

    // Declared stages run along one copper bus, tapped into each bay in order.
    const flowBays = placedBays.filter((b) => !b.side);
    if (spec.bays?.length && flowBays.length > 1) {
      const COPPER = new THREE.MeshStandardMaterial({
        color: "#c47a3a",
        metalness: 0.8,
        roughness: 0.3,
        emissive: "#5a2a08",
        emissiveIntensity: 0.3,
      });
      const busZ = corner.z + BACK - 0.45,
        x0 = corner.x + LEFT + flowBays[0].x + 0.6,
        x1 = corner.x + LEFT + flowBays.at(-1).x + 0.6;
      add(new THREE.BoxGeometry(x1 - x0, 0.1, 0.22), COPPER, (x0 + x1) / 2, 0.06, busZ, null);
      flowBays.forEach((b, i) => {
        const bx = corner.x + LEFT + b.x + 0.6;
        add(new THREE.BoxGeometry(0.14, 0.08, 0.7), COPPER, bx, 0.05, busZ + 0.35, null);
        if (i < flowBays.length - 1) {
          const nx = corner.x + LEFT + flowBays[i + 1].x + 0.6;
          add(
            new THREE.ConeGeometry(0.2, 0.42, 3),
            COPPER,
            (bx + nx) / 2,
            0.16,
            busZ,
            null,
          ).rotation.z = -Math.PI / 2;
        }
      });
    }

    commands.forEach((cmd, i) => {
      const cx = corner.x + LEFT + 0.2 + i * 2.6 + 0.6,
        cz = corner.z + 1.2;
      const [before, after] = hookName(cmd.name);
      const housing = add(new THREE.BoxGeometry(1.2, 0.45, 0.55), SOCKET, cx, 0.22, cz, {
        kind: "connector",
        title: cmd.name,
        sub: `declared in ${cmd.file.id.split("/").pop()}:${cmd.line}`,
        ref: { file: cmd.file.id, line: cmd.line },
      });
      for (let k = 0; k < 5; k++)
        add(
          new THREE.BoxGeometry(0.08, 0.1, 0.32),
          GOLD,
          -0.4 + k * 0.2,
          0.27,
          0,
          null,
          housing,
          false,
        );
      add(
        new THREE.CylinderGeometry(0.11, 0.11, 0.05, 16),
        GOLD,
        cx - 0.25,
        0.03,
        cz + 0.62,
        {
          kind: "testpoint",
          title: before,
          sub: `hook: runs before ${cmd.name}; an interceptor clips on here`,
          ref: { file: cmd.file.id, line: cmd.line },
        },
        root,
        false,
      );
      add(
        new THREE.CylinderGeometry(0.11, 0.11, 0.05, 16),
        GOLD,
        cx + 0.25,
        0.03,
        cz + 0.62,
        {
          kind: "testpoint",
          title: after,
          sub: `hook: runs after ${cmd.name}`,
          ref: { file: cmd.file.id, line: cmd.line },
        },
        root,
        false,
      );
      const b = boardOf.get(cmd.file.id);
      if (b) {
        const end = b.g.position.clone().add(new THREE.Vector3(0, 0.12, -b.L.D / 2));
        const pts = [
          new THREE.Vector3(cx, 0.06, cz + 0.3),
          new THREE.Vector3(cx, 0.06, (cz + end.z) / 2),
          new THREE.Vector3(end.x, 0.06, (cz + end.z) / 2),
          end,
        ];
        root.add(
          new THREE.Mesh(
            new THREE.TubeGeometry(
              new THREE.CatmullRomCurve3(pts, false, "catmullrom", 0.05),
              40,
              0.035,
              6,
            ),
            GOLD,
          ),
        );
      }
    });

    const ribbons = [];
    deps.forEach((d, i) => {
      const sz = corner.z + BACK + 0.45 + i * 1.05 + 0.35,
        sx = corner.x + 0.55;
      add(new THREE.BoxGeometry(0.5, 0.35, 0.8), SOCKET, sx + 0.1, 0.18, sz, {
        kind: "ribbon",
        title: d,
        sub: "a dependency: click to follow the ribbon",
        target: d,
      });
      const stripes = canvasTexture(
        renderer,
        3,
        0.7,
        (c) => {
          c.fillStyle = "#b9bcc0";
          c.fillRect(0, 0, 3, 0.7);
          c.fillStyle = "#8e3b3b";
          c.fillRect(0, 0, 3, 0.06);
          c.fillStyle = "rgba(0,0,0,0.18)";
          for (let y = 0.1; y < 0.7; y += 0.06) c.fillRect(0, y, 3, 0.012);
        },
        1024,
        120,
      );
      const rb = add(
        new THREE.BoxGeometry(3, 0.03, 0.7),
        new THREE.MeshStandardMaterial({ map: stripes, roughness: 0.8 }),
        sx - 1.6,
        0.05,
        sz,
        { kind: "ribbon", title: d, sub: "a dependency: click to follow the ribbon", target: d },
        root,
        false,
      );
      rb.rotation.z = -0.12;
      ribbons.push(rb);
    });

    const fingers = Math.min(exports.length, 60);
    for (let i = 0; i < fingers; i++)
      add(
        new THREE.BoxGeometry(0.14, 0.03, 0.55),
        GOLD,
        corner.x + LEFT + 0.1 + i * 0.24,
        0.02,
        corner.z + trayD - 1.25,
        {
          kind: "finger",
          title: exports[i].name,
          sub: `${exports[i].kind} · exported`,
          ref: { file: (entry ?? files[0]).id, line: exports[i].line },
        },
        root,
        false,
      );

    // Local imports as traces between boards, shown only for the board in focus.
    const traces = [];
    for (const b of boards)
      for (const to of b.L.file.localImports ?? []) {
        const tb = boardOf.get(to);
        if (!tb || tb === b) continue;
        const a = b.g.position.clone().setY(0.3),
          e = tb.g.position.clone().setY(0.3);
        const mid = a
          .clone()
          .lerp(e, 0.5)
          .setY(1 + a.distanceTo(e) * 0.08);
        const t = new THREE.Mesh(
          new THREE.TubeGeometry(new THREE.QuadraticBezierCurve3(a, mid, e), 24, 0.03, 5),
          new THREE.MeshBasicMaterial({ color: "#9fd0ff", transparent: true, opacity: 0.75 }),
        );
        t.visible = false;
        t.userData.ends = [b, tb];
        traces.push(t);
        root.add(t);
      }

    // A piece's curated internals become a numbered path: stops spread along one trace, each with a leader to its real part.
    const path = [];
    if (internals?.length) {
      const all = new Map();
      for (const b of boards)
        if (!DOUBLES.test(b.L.file.id))
          for (const [k, m] of b.found) if (!all.has(k)) all.set(k, { m, b });
      const hits = internals.map((st, i) => ({ st, i, hit: all.get(st.fn) })).filter((x) => x.hit);
      if (hits.length) {
        const home = hits[0].hit.b,
          W = home.L.W;
        const laneZ = home.g.position.z + home.L.D / 2 + 1.1,
          xa = home.g.position.x - W * 0.45,
          xb = home.g.position.x + W * 0.45;
        const glow = new THREE.MeshStandardMaterial({
          color: "#ffb347",
          emissive: "#ff9a1f",
          emissiveIntensity: 1.1,
        });
        add(
          new THREE.BoxGeometry(xb - xa + 0.5, 0.06, 0.12),
          glow,
          (xa + xb) / 2,
          0.08,
          laneZ,
          null,
          root,
          false,
        );
        hits.forEach(({ st, i, hit }, k) => {
          const x = hits.length === 1 ? (xa + xb) / 2 : xa + ((xb - xa) * k) / (hits.length - 1);
          const stop = new THREE.Vector3(x, 0.45, laneZ);
          const target = hit.m.getWorldPosition(new THREE.Vector3()).setY(0.2);
          const leader = new THREE.Line(
            new THREE.BufferGeometry().setFromPoints([stop, target]),
            new THREE.LineDashedMaterial({ color: "#ffb347", dashSize: 0.12, gapSize: 0.08 }),
          );
          leader.computeLineDistances();
          root.add(leader);
          const badge = canvasTexture(
            renderer,
            4,
            1,
            (c) => {
              c.fillStyle = "#ffb347";
              c.beginPath();
              c.arc(0.5, 0.5, 0.44, 0, Math.PI * 2);
              c.fill();
              c.fillStyle = "#1c1f24";
              c.font = "700 0.6px Barlow Condensed, sans-serif";
              c.textAlign = "center";
              c.fillText(String(i + 1), 0.5, 0.71);
              c.textAlign = "left";
              c.fillStyle = "#ffe2b8";
              c.font = "600 0.36px Barlow Condensed, sans-serif";
              c.fillText(fit(c, st.label.toUpperCase(), 3), 1.05, 0.64);
            },
            512,
            128,
          );
          const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: badge, depthTest: false }));
          s.scale.set(1.6, 0.4, 1);
          s.center.set(0.125, 0.5);
          s.position.copy(stop).setY(0.6);
          s.renderOrder = 10;
          root.add(s);
          path.push({ ...st, i: i + 1, at: stop, info: hit.m.userData.info });
        });
      }
    }

    state = {
      pkgId,
      boards,
      path,
      trayW,
      trayD,
      ribbons,
      commands,
      deps,
      exports,
      traces,
      bays: placedBays,
      hinge,
      lidMat,
      rig: !!opts.rig,
    };
    root.visible = true;
    return state;
  }

  function close() {
    root.traverse((o) => {
      o.geometry?.dispose?.();
      const ms = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of ms)
        if (
          ![GOLD, CHIP, SHIFTER, FLAG, TRAY, SOCKET, ...PART_BY_CC.map((x) => x[1])].includes(m)
        ) {
          m.map?.dispose();
          m.dispose();
        }
    });
    root.clear();
    pickables.length = 0;
    root.visible = false;
    state = null;
  }

  const boxOf = (obj) => new THREE.Box3().setFromObject(obj);
  const setDetail = (on) => {
    for (const b of state?.boards ?? []) {
      b.topMat.map = on ? b.silk : b.card;
      b.topMat.needsUpdate = true;
    }
  };
  const showTraces = (board) => {
    for (const t of state?.traces ?? []) t.visible = !!board && t.userData.ends.includes(board);
  };
  return {
    root,
    pickables,
    open,
    close,
    boxOf,
    showTraces,
    setDetail,
    get state() {
      return state;
    },
  };
}
