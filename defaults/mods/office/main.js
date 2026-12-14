// Office: the chat with an office's lead. A window on <store>/office/<office>/chat.jsonl (task 9).
// It runs no LLM. Sending appends one human line and starts `lead.sh <office> --turn` in the
// background; lead.sh picks the line up. Offices come from <appHome>/office/config.json, which
// Herdr never writes (see defaults/AGENTS.md). The pure parts live in chat.js.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Textarea, TextareaState, ScrollHandle, TextView } from "gpui-base";
import { appHome, checking, exec, layout, readTextFile, spaces, theme, watchFolder, writeTextFile } from "herdr";
import {
  appendLine, clock, humanLine, officeDir, openEscalations, parseChat, parseConfig, selectOffice,
} from "./chat.js";

const RELOAD_MS = 5 * 1000;
const TURN_MS = 10 * 60 * 1000; // the most exec allows; lead.sh's own LEAD_TIMEOUT is 15 min
const IO = {
  read: (path) => readTextFile(path),
  write: (path, text, expected) => writeTextFile(path, text, expected),
};

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Shown: the "screens" stack has this page up, or there's no such stack (another layout places it).
function shown() {
  const screens = find(layout(), "screens");
  return !screens || screens.active === "office";
}

function currentSpace() {
  return spaces().find((s) => s.active)?.name ?? null;
}

// A tag, in a color: the feature a line is about.
function tag(t, text, color) {
  return div().flex_none().px(5).h(16).flex().items_center().rounded(4).bg(t.hover).text_color(color ?? t.accent)
    .text_size(10.5).font_medium().child(String(text));
}

export default class Office extends View {
  init(_props, cx) {
    this.acx = cx;
    this.scroll = ScrollHandle.new();
    this.input = TextareaState.new({ placeholder: "Message the lead. Enter sends, Shift-Enter adds a line." });
    this.input.set_auto_grow(1, 6);
    // Enter sends. Shift-Enter comes through as a submit with shift set: it keeps the kit's newline.
    this.input.on("submit", (e, cx) => { if (!e.shift) this.send(cx); });
    this.config = { offices: [], error: null };
    this.spaceName = null; this.pick = null;
    this.office = null; this.key = "";
    this.chat = { lines: [], skipped: 0 };
    this.thinking = false; this.readError = null; this.error = null;
    this.seq = 0; this.token = null; this.watch = null;
    this.pin = true; this.sending = false; this.shown = false;
    if (checking()) return;
    this.reload(cx);
    cx.timer.every(1000, (cx) => {
      const on = shown();
      const turned = on && !this.shown;
      this.shown = on;
      if (on && (turned || this.wanted() !== this.key)) this.reload(cx);
    });
    // Agents and the lead write the files too: re-read every 5 s while the page is up.
    cx.timer.every(RELOAD_MS, (cx) => { if (this.shown) this.reload(cx); });
  }

  close() {
    this.token = null;
    this.watch?.cancel();
    this.watch = null;
    this.input.release();
  }

  // The key of the office that should show now. A space change clears a hand-picked office.
  wanted() {
    const space = currentSpace();
    if (space !== this.spaceName) { this.spaceName = space; this.pick = null; }
    const o = selectOffice(this.config.offices, space, this.pick);
    return o ? officeDir(o) : "";
  }

  // Re-reads config.json, then the office's chat and lock. The newest call wins.
  reload(cx) {
    const seq = ++this.seq;
    cx.spawn(async (cx) => {
      let config = this.config, err = null;
      try { config = parseConfig(await readTextFile(`${appHome()}/office/config.json`)); }
      catch (e) { err = `config.json: ${e.message ?? e}`; }
      if (seq !== this.seq) return;
      this.config = config;
      const space = currentSpace();
      const office = selectOffice(config.offices, space, this.pick);
      const key = office ? officeDir(office) : "";
      const changed = key !== this.key;
      this.key = key; this.office = office;
      if (changed) { this.pin = true; this.watchOffice(cx); }

      let chat = { lines: [], skipped: 0 }, thinking = false;
      if (office) {
        const dir = officeDir(office);
        try {
          const [text, lock] = await Promise.all([readTextFile(`${dir}/chat.jsonl`), exec("test", ["-d", `${dir}/.turn.lock`])]);
          if (seq !== this.seq) return;
          chat = parseChat(text);
          thinking = lock.code === 0;
        } catch (e) { err = `Couldn't read ${dir}: ${e.message ?? e}`; }
      }
      if (seq !== this.seq) return;
      if (this.atBottom()) this.pin = true;
      this.chat = chat; this.thinking = thinking; this.readError = err ?? config.error ?? null;
      cx.notify();
    });
  }

  // Re-reads the office folder when it changes. One watch at a time; a new office cancels the old one.
  watchOffice(cx) {
    this.watch?.cancel();
    this.watch = null;
    const dir = this.office ? officeDir(this.office) : null;
    const token = this.token = {};
    if (!dir) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const w = watchFolder(dir);
        this.watch = w;
        const changed = await w.catch(() => null);
        if (this.token !== token || changed === null) return;
        this.reload(cx);
      }
    });
  }

  atBottom() {
    const s = this.scroll;
    return s.offset().y + s.viewport_size().height >= s.content_size().height - 1;
  }

  // Appends the human line, starts the lead's turn (not awaited), then clears the input.
  send(cx) {
    const text = this.input.value().trim();
    const office = this.office;
    if (!text || !office || this.sending) return;
    const dir = officeDir(office);
    this.sending = true; this.pin = true;
    cx.spawn(async (cx) => {
      try {
        await exec("mkdir", ["-p", dir]);
        await appendLine(IO, `${dir}/chat.jsonl`, humanLine(text));
        if (this.input.value().trim() === text) this.input.set_value("");
        this.error = null;
        this.startTurn(office);
        this.watchOffice(cx); // the folder may be new now
      } catch (e) {
        this.error = `Not sent: ${e.message ?? e}`;
      }
      this.sending = false;
      this.reload(cx);
    });
  }

  startTurn(office) {
    exec("bash", [`${office.root}/sandbox/lead.sh`, office.office, "--turn"], { cwd: office.root, timeout: TURN_MS })
      .then(null, (e) => this.acx.spawn((cx) => { this.error = `Lead turn didn't run: ${e.message ?? e}`; cx.notify(); }))
      .then(() => this.acx.spawn((cx) => this.reload(cx)));
  }

  render(cx) {
    const t = theme();
    if (this.pin) { this.pin = false; this.scroll.scroll_to_bottom(); }
    const o = this.office, offices = this.config.offices;
    const open = o ? openEscalations(this.chat.lines) : 0;

    const picker = offices.length > 1 ? offices.map((p) => {
      const on = o?.office === p.office;
      return div().id(`office-pick-${p.office}`).h(26).px(10).flex().items_center().rounded(6).cursor_pointer().text_size(12)
        .bg(on ? t.selected : t.background).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.pick = p.office; this.reload(cx); })
        .child(p.office);
    }) : [];

    const header = h_flex().h(46).flex_none().pl(16).pr(12).gap(10).items_center().border_b(1).border_color(t.border)
      .child(svg("mods/rail/office.svg").size(15).text_color(t.accent))
      .child(div().font_semibold().text_color(t.foreground).child(o ? o.office : "Office"))
      .when(Boolean(o), (el) => el
        .child(div().text_size(11).text_color(this.thinking ? t.accent : t.muted).child(this.thinking ? "thinking…" : "idle"))
        .when(open > 0, (el) => el.child(div().text_size(11).font_semibold().text_color(t.ansi3).child(`${open} open`))))
      .child(div().flex_1())
      .child(h_flex().gap(2).children(picker));

    const notes = v_flex().flex_none().px(16).py(4).gap(2)
      .children([this.readError, this.error].filter(Boolean).map((e) => div().text_size(12).text_color(t.ansi1).child(e)));

    return v_flex().id("office").size_full().bg(t.background).text_color(t.foreground).text_size(13)
      .child(header)
      .when(Boolean(o), (el) => el.child(this.chatView(t)))
      .when(!o, (el) => el.child(this.emptyState(t)))
      .child(notes);
  }

  emptyState(t) {
    const name = currentSpace();
    const example = JSON.stringify({
      offices: [{ space: name ?? "<herdr space name>", office: "hyperflow", root: "/path/to/hyperflow/root", store: "/path/to/hyperflow/store" }],
    }, null, 2);
    return v_flex().id("office-empty").flex_1().min_h(0).p(24).gap(10)
      .child(div().text_color(t.foreground).child(name ? `No office for the space "${name}".` : "No space is selected."))
      .child(div().text_color(t.muted).child(`Offices are read from ${appHome()}/office/config.json. Herdr never writes that file. Add one for this space:`))
      .child(TextView.markdown("office-example", "```json\n" + example + "\n```").selectable(true));
  }

  chatView(t) {
    const { lines, skipped } = this.chat;
    const list = v_flex().id("office-list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll)
      .px(16).py(12).gap(10)
      .when(skipped > 0, (el) => el.child(div().text_size(11).text_color(t.dim).child(`${skipped} line${skipped === 1 ? "" : "s"} skipped`)))
      .children(lines.map((m, i) => this.item(t, m, i)));
    return v_flex().flex_1().min_h(0).child(list).child(this.inputBar(t));
  }

  inputBar(t) {
    return h_flex().flex_none().p(10).gap(8).items_end().border_t(1).border_color(t.border)
      .child(Textarea.new(this.input).flex_1().min_w(0).text_size(13).text_color(t.foreground))
      .child(div().id("office-send").flex_none().h(30).px(12).flex().items_center().rounded(6).cursor_pointer()
        .bg(t.accent).text_color(t.accent_foreground ?? t.background).hover((s) => s.opacity(0.85))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.send(cx))
        .child("Send"));
  }

  // One chat line. Its time, and its feature as a tag when it has one, sit above the body.
  item(t, m, i) {
    const text = String(m.text ?? "");
    const meta = h_flex().gap(6).items_center().text_size(10.5).text_color(t.dim)
      .child(clock(m.at))
      .when(Boolean(m.feature), (el) => el.child(tag(t, m.feature)));
    const column = (align) => v_flex().id(`office-line-${i}`).max_w(460).gap(3).min_w(0).when(align === "end", (el) => el.items_end());
    const bubble = (bg, border) => div().px(10).py(6).rounded(10).bg(bg).border(1).border_color(border).min_w(0)
      .child(TextView.markdown(`office-md-${i}`, text).selectable(true));

    if (m.from === "human") {
      return h_flex().justify_end().child(column("end").child(meta).child(bubble(t.selected, t.selected)));
    }
    if (m.from === "lead") {
      return h_flex().justify_start().child(column().child(meta).child(bubble(t.raised, t.border)));
    }
    if (m.from === "runner" && m.kind === "escalation") {
      const feature = m.feature;
      const head = h_flex().gap(6).items_center().text_size(11.5).text_color(t.muted)
        .child(div().font_semibold().text_color(t.ansi3).child("Needs you"))
        .when(Boolean(m.repo), (el) => el.child(div().truncate().child(m.repo)));
      const reply = div().id(`office-reply-${i}`).h(24).px(8).flex().items_center().rounded(6).border(1).border_color(t.border)
        .bg(t.background).cursor_pointer().hover((s) => s.bg(t.hover)).text_size(12)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.input.set_value(`@${feature} `); this.input.focus(); cx.notify(); })
        .child("Reply");
      const card = v_flex().gap(6).p(10).rounded(8).border(1).border_color(t.ansi3).bg(t.raised).min_w(0)
        .child(head)
        .child(TextView.markdown(`office-md-${i}`, text).selectable(true))
        .child(h_flex().child(reply));
      return h_flex().justify_start().child(column().child(meta).child(card));
    }
    if (m.from === "runner" && m.kind === "ready") {
      return h_flex().justify_start().child(column().child(meta)
        .child(h_flex().gap(8).items_center().px(10).py(6).rounded(8).border(1).border_color(t.border)
          .child(div().size(6).rounded(3).flex_none().bg(t.done))
          .child(div().text_color(t.muted).child(text))));
    }
    // host, and any other line: a small muted line; errors in the error color.
    const error = m.kind === "error";
    return h_flex().justify_center().child(column().items_center().child(meta)
      .child(div().text_size(11.5).text_color(error ? t.ansi1 : t.muted).child(text)));
  }
}
