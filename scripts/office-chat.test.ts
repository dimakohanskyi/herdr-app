import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

// The Office page's chat logic (parsing, open escalations, appends with retry, config), without a window.
const source = await readFile(new URL("../defaults/mods/office/chat.js", import.meta.url), "utf8");
const chat = new Function(source.replace(/^export /gm, "") + "\nreturn { parseChat, openEscalations, humanLine, appendLine, parseConfig, selectOffice, officeDir, clock, chatRows, dayLabel, escalationState, openEscalationIndex, leadingFeature };")();

test("parseChat keeps objects and counts bad lines", () => {
  const text = [
    '{"id":"a","at":"2026-12-14T10:00:00.000Z","from":"human","kind":"msg","text":"hi"}',
    "not json",
    "[1,2]",
    "",
    '{"id":"b","from":"lead","kind":"msg","text":"hello"}',
  ].join("\n");
  const { lines, skipped } = chat.parseChat(text);
  expect(lines.map((l: { id: string }) => l.id)).toEqual(["a", "b"]);
  expect(skipped).toBe(2);
  expect(chat.parseChat(null)).toEqual({ lines: [], skipped: 0 });
});

test("open escalations: a later ready for the same feature closes it", () => {
  const esc = (feature: string) => ({ from: "runner", kind: "escalation", feature, text: "x" });
  const ready = (feature: string) => ({ from: "runner", kind: "ready", feature, text: "PR #1 ready to merge" });
  expect(chat.openEscalations([esc("a"), esc("b")])).toBe(2);
  expect(chat.openEscalations([esc("a"), ready("a")])).toBe(0);
  expect(chat.openEscalations([ready("a"), esc("a")])).toBe(1);
  expect(chat.openEscalations([esc("a"), ready("b")])).toBe(1);
});

test("humanLine sets feature from a leading @feature", () => {
  const now = new Date("2026-12-14T10:00:00.000Z");
  const m = chat.humanLine("@add-x use read-only", now);
  expect(m).toMatchObject({ from: "human", kind: "msg", feature: "add-x", text: "@add-x use read-only", at: now.toISOString() });
  expect(m.id).toMatch(/^2026-12-14T10:00:00\.000Z-[0-9a-f]{4}$/);
  expect(chat.humanLine("hello", now)).not.toHaveProperty("feature");
  expect(chat.humanLine("@Bad hi", now)).not.toHaveProperty("feature");
});

test("appendLine adds one line and retries when the file changed", async () => {
  let file: string | null = "one\n";
  let fail = 1;
  const seen: Array<string | null> = [];
  const io = {
    read: async () => file,
    write: async (_p: string, text: string, expected: string | null) => {
      seen.push(expected);
      if (fail-- > 0) { file = "one\ntwo\n"; throw new Error("stale"); } // someone else appended meanwhile
      if (expected !== file) throw new Error("stale");
      file = text;
    },
  };
  await chat.appendLine(io, "/x/chat.jsonl", { id: "3" });
  expect(file).toBe('one\ntwo\n{"id":"3"}\n');
  expect(seen).toEqual(["one\n", "one\ntwo\n"]);

  let created: string | null = null;
  await chat.appendLine({ read: async () => null, write: async (_p: string, text: string) => { created = text; } }, "/x/new.jsonl", { id: "1" });
  expect(created).toBe('{"id":"1"}\n');
});

test("appendLine gives up after its tries", async () => {
  const io = { read: async () => "", write: async () => { throw new Error("stale"); } };
  await expect(chat.appendLine(io, "/x", { id: "1" }, 2)).rejects.toThrow("stale");
});

test("config: offices need all four fields; the page matches by space, or by a picked office", () => {
  const text = JSON.stringify({
    offices: [
      { space: "hyper", office: "hyperflow", root: "/r", store: "/s" },
      { space: "other", office: "bad", root: "/r" },
    ],
  });
  const { offices, error } = chat.parseConfig(text);
  expect(offices.map((o: { office: string }) => o.office)).toEqual(["hyperflow"]);
  expect(error).toContain("lack");
  expect(chat.selectOffice(offices, "hyper")).toMatchObject({ office: "hyperflow" });
  expect(chat.selectOffice(offices, "nothing")).toBeNull();
  expect(chat.selectOffice(offices, "nothing", "hyperflow")).toMatchObject({ office: "hyperflow" });
  expect(chat.officeDir(offices[0])).toBe("/s/office/hyperflow");
  expect(chat.parseConfig(null)).toEqual({ offices: [], error: null });
  expect(chat.parseConfig("{").error).toContain("config.json");
});

test("clock: HH:MM, empty when unknown", () => {
  expect(chat.clock("nope")).toBe("");
  expect(chat.clock(new Date(2026, 11, 14, 9, 5).toISOString())).toBe("09:05");
});

const at = (iso: string) => ({ at: iso, from: "lead", kind: "msg", text: "x" });
const esc = (feature: string, at = "2026-12-14T10:00:00.000Z") => ({ at, from: "runner", kind: "escalation", feature, repo: "api", text: "need a decision" });
const ready = (feature: string, at = "2026-12-14T11:00:00.000Z") => ({ at, from: "runner", kind: "ready", feature, text: "PR ready" });
const human = (feature: string | undefined, at = "2026-12-14T10:30:00.000Z") => ({ at, from: "human", kind: "msg", feature, text: "ok" });
const NOW = new Date("2026-12-14T12:00:00");

test("chatRows groups consecutive lines from one sender within 5 minutes", () => {
  const lines = [
    at("2026-12-14T10:00:00"),
    at("2026-12-14T10:02:00"),
    at("2026-12-14T10:06:30"), // 4 min 30 after the previous line: same group
    at("2026-12-14T10:12:00"), // 5 min 30 after: a new group
    { at: "2026-12-14T10:12:10", from: "human", kind: "msg", text: "hi" }, // another sender
    at("2026-12-14T10:12:20"), // lead again: a new group
  ];
  const firsts = chat.chatRows(lines, NOW).filter((r: { kind: string }) => r.kind === "line").map((r: { first: boolean }) => r.first);
  expect(firsts).toEqual([true, false, false, true, true, true]);
});

test("chatRows breaks groups at cards and puts a day row where the day changes", () => {
  const lines = [at("2026-12-13T23:59:00"), at("2026-12-14T00:01:00"), esc("a", "2026-12-14T00:02:00"), esc("b", "2026-12-14T00:02:30")];
  const rows = chat.chatRows(lines, NOW);
  expect(rows.map((r: { kind: string; label?: string; first?: boolean }) => r.kind === "day" ? `day:${r.label}` : `line:${r.first}`))
    .toEqual(["day:Yesterday", "line:true", "day:Today", "line:true", "line:true", "line:true"]);
});

test("dayLabel says Today, Yesterday, else the weekday and date", () => {
  expect(chat.dayLabel("2026-12-14T08:00:00", NOW)).toBe("Today");
  expect(chat.dayLabel("2026-12-13T23:00:00", NOW)).toBe("Yesterday");
  expect(chat.dayLabel("2026-12-10T09:00:00", NOW)).toBe("Thu 10 Dec");
  expect(chat.dayLabel("not a time", NOW)).toBe("");
});

test("escalation states: open, answered by a human reply, resolved by a ready line", () => {
  expect(chat.escalationState([esc("a")], 0)).toBe("open");
  expect(chat.escalationState([esc("a"), human("a")], 0)).toBe("answered");
  expect(chat.escalationState([esc("a"), human(undefined)], 0)).toBe("open");
  expect(chat.escalationState([esc("a"), human("b")], 0)).toBe("open");
  expect(chat.escalationState([esc("a"), human("a"), ready("a")], 0)).toBe("resolved");
  expect(chat.escalationState([human("a"), esc("a")], 1)).toBe("open"); // only later lines count
  expect(chat.escalationState([at("2026-12-14T10:00:00")], 0)).toBeNull();
});

test("openEscalations agrees with the escalation states and the first open index", () => {
  const lines = [esc("a"), esc("b"), human("a"), esc("c"), ready("c"), esc("d")];
  const states = lines.map((_: unknown, i: number) => chat.escalationState(lines, i)).filter((s: string | null) => s !== null);
  expect(states).toEqual(["answered", "open", "resolved", "open"]);
  expect(chat.openEscalations(lines)).toBe(states.filter((s: string) => s === "open").length);
  expect(chat.openEscalationIndex(lines)).toBe(1);
  expect(chat.openEscalationIndex([esc("a"), human("a")])).toBe(-1);
});

test("leadingFeature needs the trailing space that sends a line to a feature", () => {
  expect(chat.leadingFeature("@add-x go")).toBe("add-x");
  expect(chat.leadingFeature("@add-x ")).toBe("add-x");
  expect(chat.leadingFeature("@add-x")).toBeNull();
  expect(chat.leadingFeature("go @add-x ")).toBeNull();
});
