// The spec sheet: a recording's numbers, computed from its records and nothing else.
// The same function runs in the page and in node, so a generation's sheet is reproducible from its tape.

export const RESUME = "app:command:resume-session";
const RANDOM_ID = /[0-9A-HJKMNP-TV-Z]{26}$/;

/** Split a recording into processes: a resumed session starts a new one. */
export function processes(rows) {
  const cuts = rows
    .map((r, i) => (r.name === RESUME && r.phase === "requested" ? i : -1))
    .filter((i) => i >= 0);
  return [0, ...cuts].map((from, k) => ({ from, to: (cuts[k] ?? rows.length) - 1 }));
}

/**
 * Broken things the tape can prove.
 *   dangling: an operation requested in a process that ended before its terminal.
 *   reused:   an op id that appears in more than one process (identity collides across a crash).
 */
export function failures(rows) {
  const procs = processes(rows);
  const dangling = [],
    reused = [];
  const seenIn = new Map();
  procs.forEach((p, k) => {
    const open = new Map();
    for (let i = p.from; i <= p.to; i++) {
      const r = rows[i];
      if (!r.op || r.track !== "journal") continue;
      if (r.phase === "terminal") open.delete(r.op);
      else if (!open.has(r.op)) open.set(r.op, i);
      const first = seenIn.get(r.op);
      if (first && first.process !== k && !reused.some((u) => u.op === r.op))
        reused.push({ op: r.op, from: first.index, at: i });
      if (!first) seenIn.set(r.op, { process: k, index: i });
    }
    if (k < procs.length - 1)
      for (const [op, i] of open) dangling.push({ op, at: i, cut: procs[k + 1].from });
  });
  return { dangling, reused };
}

const schemeOf = (op) =>
  RANDOM_ID.test(op) ? "random" : /exec:|tick/.test(op) ? "structural" : "semantic";

export function sheet(rows) {
  const by = (pred) => rows.filter(pred);
  const journal = by((r) => r.track === "journal"),
    timeline = by((r) => r.track === "timeline"),
    bus = by((r) => r.track === "bus");
  const ops = new Set(journal.map((r) => r.op).filter(Boolean));
  const ticks = new Set(
    rows.filter((r) => r.exec && r.tick != null).map((r) => `${r.exec}#${r.tick}`),
  );
  const entries = timeline.filter((r) => r.kind !== "turn_boundary").length || 1;
  const surfaces = new Set(journal.map((r) => r.surface));
  const commands = new Set(journal.map((r) => r.name));
  const channels = new Set(bus.filter((r) => /:channel:/.test(r.name ?? "")).map((r) => r.name));
  // A crossing is a parent op handing work to an op on another surface. A channel event with no op is a hand-off
  // nothing declared: it is counted on its own, as a defect.
  const surfaceOf = new Map(journal.filter((r) => r.op).map((r) => [r.op, r.surface]));
  const crossings = new Set(
    journal
      .filter(
        (r) => r.parentOp && surfaceOf.has(r.parentOp) && surfaceOf.get(r.parentOp) !== r.surface,
      )
      .map((r) => `${surfaceOf.get(r.parentOp)}>${r.surface}`),
  );
  const undeclared = bus.filter((r) => !r.op).length;
  const schemes = {};
  for (const op of ops) schemes[schemeOf(op)] = (schemes[schemeOf(op)] ?? 0) + 1;
  const bytes = (rs) => rs.reduce((n, r) => n + (r.bytes ?? 0), 0);
  const { dangling, reused } = failures(rows);
  const boundaries = timeline.filter((r) => r.kind === "turn_boundary");
  const last = boundaries.at(-1);
  const verdict = !last
    ? "hangs"
    : /failed/i.test(last.text ?? "")
      ? "fails"
      : processes(rows).length > 1
        ? "recovers"
        : "completes";
  return {
    records: rows.length,
    durable: journal.length + timeline.length,
    ephemeral: bus.length,
    entries,
    ticks: ticks.size,
    ops: ops.size,
    opsPerTick: +(ops.size / Math.max(1, ticks.size)).toFixed(1),
    durablePerEntry: +((journal.length + timeline.length) / entries).toFixed(1),
    writeAmplification: +(bytes(journal) / Math.max(1, bytes(timeline))).toFixed(1),
    surfaces: surfaces.size,
    commands: commands.size,
    channels: channels.size,
    crossings: crossings.size,
    undeclared,
    durableStores: 2 + (rows.some((r) => r.name === RESUME) ? 1 : 0),
    schemes,
    processes: processes(rows).length,
    dangling: dangling.length,
    reused: reused.length,
    verdict,
    bySurface: [...surfaces]
      .map((s) => ({
        surface: s,
        ops: new Set(journal.filter((r) => r.surface === s).map((r) => r.op)).size,
        records: rows.filter((r) => r.surface === s).length,
      }))
      .sort((a, b) => b.ops - a.ops),
  };
}

/**
 * Proposed designs, estimated by transforming a real recording. Each is labelled an estimate until a recording of the
 * real change replaces it.
 */
export const PROPOSALS = {
  "model-spans": {
    title: "model chain as spans",
    note: "resolve, project, provider-request and normalize become spans inside generate_stream: on the bus, not the journal.",
    apply: (rows) =>
      rows.map((r) =>
        r.track === "journal" &&
        /^model:command:(resolve|project|provider-request|normalize)$/.test(r.name)
          ? { ...r, track: "bus", durable: false }
          : r,
      ),
  },
  "timeline-projection": {
    title: "timeline as a projection",
    note: "the timeline is derived from the journal's append receipts, so its entries are not written twice.",
    apply: (rows) =>
      rows.filter((r) => !(r.track === "journal" && r.name === "timeline:command:append")),
  },
  "keyed-attempts": {
    title: "key + attempt identity",
    note: "every op id carries an attempt; a resumed process never collides with, or replays, the one before it.",
    apply: (rows) => {
      const cuts = processes(rows);
      return rows.map((r, i) => {
        const k = cuts.findIndex((p) => i >= p.from && i <= p.to);
        return r.op && k > 0
          ? { ...r, op: `${r.op}@${k}`, parentOp: r.parentOp ? `${r.parentOp}@${k}` : r.parentOp }
          : r;
      });
    },
  },
};
