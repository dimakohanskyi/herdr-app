// Office chat: the parts that touch no window and no herdr API, so scripts/office-chat.test.ts can
// load this file on its own (no imports here). Files: <store>/office/<office>/chat.jsonl, one JSON
// object per line, append-only (see task 9 in hyperflow: "The files").

/** Reads the chat text. Returns the lines that parse as objects; `skipped` counts the rest. */
export function parseChat(text) {
  const lines = [];
  let skipped = 0;
  for (const raw of (text ?? "").split("\n")) {
    if (!raw.trim()) continue;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) { lines.push(obj); continue; }
    } catch { /* not JSON: skipped below */ }
    skipped++;
  }
  return { lines, skipped };
}

/** Escalations with no later ready line for the same feature. */
export function openEscalations(lines) {
  let open = 0;
  lines.forEach((l, i) => {
    if (l.from !== "runner" || l.kind !== "escalation") return;
    if (!lines.slice(i + 1).some((r) => r.kind === "ready" && r.feature === l.feature)) open++;
  });
  return open;
}

/** ISO time + 4 random hex, sortable. */
export function newId(now = new Date()) {
  const hex = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
  return `${now.toISOString()}-${hex}`;
}

/** A human line. A leading "@<feature> " also sets `feature`; the text is kept as typed. */
export function humanLine(text, now = new Date()) {
  const m = /^@([a-z0-9][a-z0-9-]{0,62}) /.exec(text);
  return { id: newId(now), at: now.toISOString(), from: "human", kind: "msg", ...(m ? { feature: m[1] } : {}), text };
}

/**
 * Appends one JSON line by read, append in memory, write-with-expected. `io` = { read(path) ->
 * text | null, write(path, text, expected) }. A write that loses a race (the file changed since the
 * read) is retried, up to `tries` times.
 */
export async function appendLine(io, path, obj, tries = 3) {
  const line = JSON.stringify(obj);
  for (let i = 1; ; i++) {
    const before = await io.read(path);
    const head = before == null || before === "" || before.endsWith("\n") ? (before ?? "") : `${before}\n`;
    try {
      await io.write(path, `${head}${line}\n`, before);
      return;
    } catch (e) {
      if (i >= tries) throw e;
    }
  }
}

/** Parses config.json text. Entries missing a field are dropped; `error` says why the file is unusable. */
export function parseConfig(text) {
  if (text == null) return { offices: [], error: null };
  let cfg;
  try { cfg = JSON.parse(text); } catch (e) { return { offices: [], error: `config.json: ${e.message ?? e}` }; }
  const list = Array.isArray(cfg?.offices) ? cfg.offices : [];
  const offices = list.filter((o) => ["space", "office", "root", "store"].every((k) => typeof o?.[k] === "string" && o[k]));
  return { offices, error: list.length === offices.length ? null : "config.json: some offices lack space, office, root or store" };
}

/** The office to show: the one picked by hand, else the one for the current space, else none. */
export function selectOffice(offices, spaceName, picked = null) {
  return offices.find((o) => o.office === picked) ?? offices.find((o) => o.space === spaceName) ?? null;
}

export function officeDir(office) {
  return `${office.store}/office/${office.office}`;
}

/** A chat line's time as HH:MM (local), "" when unknown. */
export function clock(at) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
