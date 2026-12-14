// Office: the chat with an office's lead. A window on <store>/office/<office>/chat.jsonl (task 9).
// It runs no LLM. Sending appends one human line and starts `lead.sh <office> --turn` in the
// background; lead.sh picks the line up. Offices come from <appHome>/office/config.json, which
// Herdr never writes (see defaults/AGENTS.md). The pure parts live in chat.js.
import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Textarea, TextareaState, ScrollHandle, TextView } from "gpui-base";
import { appHome, checking, exec, layout, readTextFile, spaces, theme, watchFolder, writeTextFile } from "herdr";
import {
  appendLine, chatRows, clock, escalationState, humanLine, leadingFeature, officeDir, openEscalationIndex,
  openEscalations, parseChat, parseConfig, selectOffice,
} from "./chat.js";

const RELOAD_MS = 5 * 1000;
const TURN_MS = 10 * 60 * 1000; // the most exec allows; lead.sh's own LEAD_TIMEOUT is 15 min
const NEAR_PX = 40; // within this of the end counts as "at the bottom"
const COLUMN_PX = 760;
const IO = {
  read: (path) => readTextFile(path),
  write: (path, text, expected) => writeTextFile(path, text, expected),
};
const SUGGESTIONS = ["What's running right now?", "Start <feature> in <repo>", "Summarize today's decisions"];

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

// A theme color at a fraction of its strength. Theme colors are #rrggbb; anything else is used as is.
function tint(c, a) {
  return /^#[0-9a-fA-F]{6}$/.test(c) ? `${c}${Math.round(a * 255).toString(16).padStart(2, "0")}` : c;
}

// A tag, in a color: the feature a line is about.
function tag(t, text, color) {
  return div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.hover).text_color(color ?? t.accent)
    .text_size(10.5).font_medium().child(String(text));
}

function escTitle(m) {
  return m.feature ? `Needs you · ${m.feature}` : "Needs you";
}

export default class Office extends View {
  init(_props, cx) {
    this.acx = cx;
    this.scroll = ScrollHandle.new();
    this.input = TextareaState.new({ placeholder: "Message the lead" });
    this.input.set_auto_grow(1, 6);
    // Enter sends. Shift-Enter comes through as a submit with shift set: it keeps the kit's newline.
    this.input.on("submit", (e, cx) => { if (!e.shift) this.send(cx); });
    this.input.on("focus", (_e, cx) => { this.focused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.focused = false; cx.notify(); });
    this.input.on("change", (_e, cx) => cx.notify());
    this.config = { offices: [], error: null };
    this.spaceName = null; this.pick = null;
    this.office = null; this.key = "";
    this.chat = { lines: [], skipped: 0 };
    this.thinking = false; this.readError = null; this.error = null;
    this.dismissed = new Set(); this.focused = false;
    this.unseen = 0; this.openAt = -1;
    this.seq = 0; this.token = null; this.watch = null;
    this.pin = true; this.sending = false; this.shown = false;
    if (checking()) return;
    this.reload(cx);
    cx.timer.every(1000, (cx) => {
      const on = shown();
      const turned = on && !this.shown;
      this.shown = on;
      if (turned) this.pin = true; // opening the page starts at the end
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
      // Decided against the layout on screen now, which still has the old lines: a reader at the
      // bottom follows the new ones; a reader who scrolled up keeps their place and counts them.
      // With no lines on screen (an empty chat) there is no place to keep: follow the end.
      const grew = chat.lines.length - this.chat.lines.length;
      if (changed || !this.chat.lines.length || this.nearBottom()) { this.pin = true; this.unseen = 0; }
      else if (grew > 0) this.unseen += grew;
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

  // Reads the last layout: where the list is, against its end.
  nearBottom() {
    const s = this.scroll;
    return s.offset().y + s.viewport_size().height >= s.content_size().height - NEAR_PX;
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

    const status = h_flex().h(22).px(9).gap(6).items_center().rounded(11).bg(t.hover)
      .child(div().size(6).rounded(3).flex_none().bg(this.thinking ? t.accent : t.muted)
        .when(this.thinking, (el) => el.loop("opacity", { from: 0.35, to: 1, period: 900 })))
      .child(div().text_size(11.5).text_color(this.thinking ? t.foreground : t.muted).child(this.thinking ? "thinking…" : "idle"));

    const needYou = div().id("office-open").h(22).px(9).flex().items_center().rounded(11).cursor_pointer()
      .bg(tint(t.blocked, 0.16)).text_color(t.blocked).text_size(11.5).font_semibold()
      .hover((s) => s.opacity(0.8))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { if (this.openAt >= 0) this.scroll.scroll_to_item(this.openAt); })
      .child(`${open} need you`);

    const header = h_flex().h(52).flex_none().px(18).gap(10).items_center().border_b(1).border_color(t.border)
      .child(h_flex().size(28).rounded(8).flex_none().justify_center().items_center().bg(tint(t.accent, 0.14))
        .child(svg("mods/rail/office.svg").size(15).text_color(t.accent)))
      .child(div().font_semibold().text_size(14).text_color(t.foreground).child(o ? o.office : "Office"))
      .when(Boolean(o), (el) => el.child(status))
      .when(open > 0, (el) => el.child(needYou))
      .child(div().flex_1())
      .child(h_flex().gap(2).children(picker));

    return v_flex().id("office").size_full().bg(t.background).text_color(t.foreground).text_size(13)
      .child(header)
      .child(h_flex().flex_1().min_h(0).justify_center().child(this.column(t, o)));
  }

  // The centred column: the messages (or the welcome) and the composer, at most COLUMN_PX wide.
  column(t, o) {
    const notes = [this.readError, this.error].filter((m) => m && !this.dismissed.has(m));
    return v_flex().w_full().max_w(COLUMN_PX).h_full().min_h(0)
      .children(notes.map((m, k) => this.banner(t, m, k)))
      .child(o ? this.chatView(t) : this.emptyState(t));
  }

  banner(t, msg, k) {
    return h_flex().flex_none().mx(20).mt(12).px(12).py(8).gap(10).items_center().rounded(8)
      .bg(tint(t.ansi1, 0.12)).border(1).border_color(tint(t.ansi1, 0.45))
      .child(div().flex_1().min_w(0).text_size(12).text_color(t.ansi1).child(msg))
      .child(div().id(`office-dismiss-${k}`).size(20).flex_none().flex().items_center().justify_center().rounded(4)
        .cursor_pointer().hover((s) => s.bg(t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.dismissed.add(msg); cx.notify(); })
        .child(svg("mods/pane/close.svg").size(10).text_color(t.muted)));
  }

  emptyState(t) {
    const name = currentSpace();
    const example = JSON.stringify({
      offices: [{ space: name ?? "<herdr space name>", office: "hyperflow", root: "/path/to/hyperflow/root", store: "/path/to/hyperflow/store" }],
    }, null, 2);
    return v_flex().id("office-empty").flex_1().min_h(0).p(24).gap(10)
      .child(div().text_color(t.foreground).font_semibold().child(name ? `No office for the space "${name}".` : "No space is selected."))
      .child(div().text_color(t.muted).child(`Offices are read from ${appHome()}/office/config.json. Herdr never writes that file. Add one for this space:`))
      .child(TextView.markdown("office-example", "```json\n" + example + "\n```").selectable(true));
  }

  chatView(t) {
    const { lines } = this.chat;
    const body = lines.length ? this.listView(t) : this.welcome(t);
    return v_flex().flex_1().min_h(0).child(body).child(this.composer(t));
  }

  // The messages, with the day rows, groups, cards, the typing bubble and the "N new" pill.
  listView(t) {
    const { lines, skipped } = this.chat;
    if (this.nearBottom()) this.unseen = 0;
    const kids = [div().h(12)];
    if (skipped > 0) {
      kids.push(h_flex().justify_center().py(6).child(div().text_size(11).text_color(t.dim)
        .child(`${skipped} line${skipped === 1 ? "" : "s"} skipped`)));
    }
    const firstOpen = openEscalationIndex(lines);
    this.openAt = -1;
    for (const row of chatRows(lines)) {
      if (row.kind === "day") { kids.push(this.dayRow(t, row.label)); continue; }
      if (row.index === firstOpen) this.openAt = kids.length;
      kids.push(this.item(t, lines, row.index, row.first));
    }
    if (this.thinking) kids.push(this.typing(t));
    kids.push(div().id("office-end").h(12));
    // A request to scroll is applied after this frame's layout, so it reaches the new last line.
    if (this.pin) { this.pin = false; this.unseen = 0; this.scroll.scroll_to_item(kids.length - 1); }

    const list = v_flex().id("office-list").flex_1().min_h(0).overflow_y_scroll().track_scroll(this.scroll).px(20).children(kids);
    const wrap = v_flex().flex_1().min_h(0).relative().child(list);
    if (this.unseen > 0 && !this.pin) {
      wrap.child(h_flex().absolute().bottom(10).left(0).right(0).justify_center()
        .child(div().id("office-new").h(28).px(12).flex().items_center().rounded(14).bg(t.raised).border(1).border_color(t.border)
          .shadow_sm().text_size(12).font_medium().text_color(t.accent).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { this.pin = true; this.unseen = 0; cx.notify(); })
          .child(`↓ ${this.unseen} new`)));
    }
    return wrap;
  }

  // The empty chat: the office, one line on what its lead does, and three chips that fill the input.
  welcome(t) {
    const o = this.office;
    return v_flex().flex_1().min_h(0).items_center().justify_center().gap(10).px(24)
      .child(h_flex().size(48).rounded(14).flex_none().justify_center().items_center().bg(tint(t.accent, 0.14))
        .child(svg("mods/rail/office.svg").size(22).text_color(t.accent)))
      .child(div().mt(6).text_size(18).font_semibold().text_color(t.foreground).child(o.office))
      .child(div().text_color(t.muted).child("The lead plans the work, starts each feature in its repo and reports back here."))
      .child(h_flex().mt(10).gap(8).children(SUGGESTIONS.map((text, k) =>
        div().id(`office-suggest-${k}`).h(30).px(12).flex().items_center().rounded(15).border(1).border_color(t.border)
          .bg(t.raised).text_size(12).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .on_click((_e, cx) => { this.input.set_value(text); this.input.focus(); cx.notify(); })
          .child(text))))
      .when(this.thinking, (el) => el.child(this.typing(t)));
  }

  dayRow(t, label) {
    return h_flex().pt(18).pb(6).items_center().gap(12)
      .child(div().flex_1().h(1).bg(t.border))
      .child(div().text_size(11).font_medium().text_color(t.dim).child(label))
      .child(div().flex_1().h(1).bg(t.border));
  }

  typing(t) {
    return h_flex().gap(10).items_start().pt(12)
      .child(this.avatar(t))
      .child(h_flex().gap(4).items_center().h(32).px(12).rounded(14).rounded_bl(4).bg(t.raised).border(1).border_color(t.border)
        .children([0, 1, 2].map((k) => div().size(6).rounded(3).bg(t.muted)
          .loop("opacity", { from: 0.25, to: 1, period: 900 + k * 150 }))));
  }

  avatar(t) {
    return div().size(24).rounded(12).flex_none().flex().items_center().justify_center()
      .bg(t.accent).text_color(t.accent_foreground ?? t.background).text_size(11).font_semibold().child("L");
  }

  composer(t) {
    const raw = this.input.value();
    const feature = leadingFeature(raw); // "@feature " keeps its space while typing
    const canSend = Boolean(this.office) && !this.sending && raw.trim().length > 0;
    const send = div().id("office-send").h(26).px(12).flex().items_center().rounded(13).text_size(12).font_medium()
      .bg(canSend ? t.accent : t.hover).text_color(canSend ? (t.accent_foreground ?? t.background) : t.dim)
      .when(canSend, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => this.send(cx)))
      .child("Send");
    const box = v_flex().rounded(14).border(1).border_color(this.focused ? t.accent : t.border).bg(t.raised)
      .px(12).pt(10).pb(8).gap(6)
      .child(Textarea.new(this.input).w_full().min_w(0).text_size(13).text_color(t.foreground))
      .child(h_flex().h(26).items_center().child(div().flex_1()).child(send));
    return v_flex().flex_none().px(20).pt(8).pb(12).gap(6)
      .when(Boolean(feature), (el) => el.child(h_flex().child(tag(t, `@${feature}`))))
      .child(box)
      .child(div().px(4).text_size(10.5).text_color(t.dim).child("Enter to send · Shift+Enter for a new line"));
  }

  // The time, and the feature as a tag, above a line's body.
  meta(t, m) {
    return h_flex().gap(6).items_center().text_size(10.5).text_color(t.dim)
      .when(Boolean(clock(m.at)), (el) => el.child(clock(m.at)))
      .when(Boolean(m.feature), (el) => el.child(tag(t, m.feature)));
  }

  // One chat line. `first` is the first line of its group: the name, avatar and time show only there.
  item(t, lines, i, first) {
    const m = lines[i];
    const text = String(m.text ?? "");
    const top = first ? 12 : 3;
    const md = () => TextView.markdown(`office-md-${i}`, text).selectable(true);

    if (m.from === "human") {
      return h_flex().justify_end().pt(top).child(v_flex().flex_1().max_w(570).items_end().gap(3)
        .when(first, (el) => el.child(this.meta(t, m)))
        .child(div().px(12).py(7).rounded(14).rounded_tr(first ? 14 : 4).rounded_br(4).bg(tint(t.accent, 0.3)).text_color(t.foreground).min_w(0).child(md())));
    }
    if (m.from === "lead") {
      return h_flex().gap(10).items_start().pt(top)
        .child(first ? this.avatar(t) : div().w(24).flex_none())
        .child(v_flex().flex_1().min_w(0).gap(4).items_start()
          .when(first, (el) => el.child(h_flex().gap(8).items_center().text_size(11.5).child(div().font_semibold().text_color(t.foreground).child("Lead"))
            .child(this.meta(t, m))))
          .child(div().px(12).py(8).rounded(14).rounded_tl(first ? 14 : 4).rounded_bl(4).bg(t.raised).border(1).border_color(t.border).min_w(0).max_w(600).child(md())));
    }
    if (m.from === "runner" && m.kind === "escalation") {
      const state = escalationState(lines, i);
      if (state !== "open") {
        return h_flex().pt(top).w_full().child(h_flex().w_full().h(30).px(12).gap(8).items_center().rounded(8).border(1).border_color(t.border)
          .child(div().size(6).rounded(3).flex_none().bg(t.dim))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(escTitle(m)))
          .child(div().text_size(11).text_color(t.dim).child(state === "answered" ? "Answered" : "Resolved")));
      }
      const reply = div().id(`office-reply-${i}`).h(26).px(10).flex().items_center().rounded(6).flex_none()
        .bg(t.accent).text_color(t.accent_foreground ?? t.background).text_size(12).font_medium().cursor_pointer()
        .hover((s) => s.opacity(0.85))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => { this.input.set_value(`@${m.feature} `); this.input.focus(); cx.notify(); })
        .child("Reply");
      const head = h_flex().gap(8).items_center().text_size(11.5)
        .child(div().font_semibold().text_color(t.blocked).child(escTitle(m)))
        .child(div().flex_1())
        .when(Boolean(m.repo), (el) => el.child(div().min_w(0).truncate().text_color(t.muted).child(m.repo)));
      return h_flex().pt(top).w_full().child(h_flex().w_full().items_stretch().rounded(10).border(1).border_color(t.border)
        .bg(t.raised).overflow_hidden()
        .child(div().w(3).flex_none().bg(t.blocked))
        .child(v_flex().flex_1().min_w(0).p(12).gap(8)
          .child(head)
          .child(md())
          .when(Boolean(m.feature), (el) => el.child(h_flex().child(reply)))));
    }
    if (m.from === "runner" && m.kind === "ready") {
      return h_flex().pt(top).w_full().child(h_flex().w_full().items_stretch().rounded(10).border(1).border_color(tint(t.done, 0.55))
        .bg(t.raised).overflow_hidden()
        .child(div().w(3).flex_none().bg(t.done))
        .child(v_flex().flex_1().min_w(0).p(12).gap(4)
          .child(h_flex().gap(8).items_center()
            .child(div().size(8).rounded(4).flex_none().bg(t.done))
            .child(div().font_semibold().text_color(t.done).child("Ready to merge"))
            .child(div().flex_1())
            .when(Boolean(m.feature), (el) => el.child(tag(t, m.feature))))
          .child(div().text_color(t.muted).child(text))));
    }
    // host, and any other line: a small muted row, its time as a prefix; errors in the error color.
    const error = m.kind === "error";
    return h_flex().pt(top).justify_center().child(h_flex().gap(6).items_center().max_w(COLUMN_PX - 40)
      .when(Boolean(clock(m.at)), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(clock(m.at))))
      .when(error, (el) => el.child(svg("mods/toast/alert.svg").size(12).flex_none().text_color(t.ansi1)))
      .child(div().text_size(11.5).text_color(error ? t.ansi1 : t.muted).child(text)));
  }
}
