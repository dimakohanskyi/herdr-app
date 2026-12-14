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

/** ISO time + 4 random hex, sortable. */
export function newId(now = new Date()) {
  const hex = Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0");
  return `${now.toISOString()}-${hex}`;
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

/** The feature a leading "@<feature> " names, or null. */
export function leadingFeature(text) {
  const m = /^@([a-z0-9][a-z0-9-]{0,62}) /.exec(text ?? "");
  return m ? m[1] : null;
}

/** A human line. A leading "@<feature> " also sets `feature`; the text is kept as typed. */
export function humanLine(text, now = new Date()) {
  const feature = leadingFeature(text);
  return { id: newId(now), at: now.toISOString(), from: "human", kind: "msg", ...(feature ? { feature } : {}), text };
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** "Today", "Yesterday", else "Mon 14 Dec" (local time). "" when the time is unknown. */
export function dayLabel(at, now = new Date()) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  if (sameDay(d, now)) return "Today";
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(d, yesterday)) return "Yesterday";
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

const GROUP_MS = 5 * 60 * 1000;

/** Cards (escalations and ready lines) stand alone: they never join a group. */
export function isCard(m) {
  return m.from === "runner" && (m.kind === "escalation" || m.kind === "ready");
}

/**
 * The rows of the chat in order: { kind: "day", label } where the day changes, else
 * { kind: "line", index, first }. `first` is true on the first line of a group: a new sender,
 * a card, a gap over 5 minutes, or a new day.
 */
export function chatRows(lines, now = new Date()) {
  const rows = [];
  let prev = null, prevDay = "";
  lines.forEach((m, index) => {
    const d = new Date(m.at);
    const key = Number.isNaN(d.getTime()) ? "" : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    const label = dayLabel(m.at, now);
    let newDay = false;
    if (key && key !== prevDay) { newDay = true; rows.push({ kind: "day", label }); }
    if (key) prevDay = key;
    const joins = prev && !newDay && !isCard(prev) && !isCard(m) && prev.from === m.from
      && Math.abs(d - new Date(prev.at)) <= GROUP_MS;
    rows.push({ kind: "line", index, first: !joins });
    prev = m;
  });
  return rows;
}

/**
 * The state of the escalation at `i`: "resolved" (a later ready line for its feature), "answered"
 * (a later human line with its feature), else "open". null when line `i` is not an escalation.
 */
export function escalationState(lines, i) {
  const e = lines[i];
  if (!e || e.from !== "runner" || e.kind !== "escalation") return null;
  const f = e.feature;
  const later = lines.slice(i + 1);
  if (f && later.some((r) => r.kind === "ready" && r.feature === f)) return "resolved";
  if (f && later.some((r) => r.from === "human" && r.feature === f)) return "answered";
  return "open";
}

/** Index of the first open escalation, or -1. */
export function openEscalationIndex(lines) {
  return lines.findIndex((_, i) => escalationState(lines, i) === "open");
}

/** How many escalations are open: the header count, the same as the cards shown open. */
export function openEscalations(lines) {
  return lines.filter((_, i) => escalationState(lines, i) === "open").length;
}
