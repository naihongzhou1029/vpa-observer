// Markdown live-preview editor for the investment note page.
//
// Built on CodeMirror 6: the Markdown source stays the single source of truth
// while the lines are decorated (bullet glyphs, headings, inline emphasis and
// embedded images) so typing "- xxx" immediately shows "● xxx". Moving the
// cursor onto a construct reveals its raw Markdown again.

import { EditorState, Compartment, StateEffect, StateField, Transaction } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  WidgetType,
  keymap,
  placeholder,
  drawSelection,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  chartRangeTokenAtOffset,
  findChartRangeTokens,
} from "./chart-range.js?v=20261230aj";
import { nextParagraphOffset } from "./note-caret.js?v=20261230aj";

const HEADING_RE = /^(#{1,6})(?:[ \t]+|$)/;
const BULLET_RE = /^([ \t]*)([-*+])([ \t]+)/;
const TASK_RE = /^([ \t]*)([-*+])([ \t]+)\[([ xX])\]([ \t]+)/;
const ORDERED_RE = /^([ \t]*)(\d{1,9})([.)])([ \t]+)/;
const QUOTE_RE = /^([ \t]*)>[ \t]?/;
const RULE_RE = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const IMAGE_LINE_RE = /^[ \t]*!\[([^\]]*)\]\(([^)\s]+)\)[ \t]*$/;
const INLINE_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
const BR_RE = /<br\s*\/?>/gi;
const INLINE_CODE_RE = /`([^`\n]+)`/g;
const BOLD_RE = /\*\*([^\n]+?)\*\*/g;
const BOLD_ALT_RE = /__([^\n_]+?)__/g;
const ITALIC_RE = /(^|[^*_])[*_]([^*_\n]+?)[*_](?![*_])/g;
const STRIKE_RE = /~~([^~\n]+?)~~/g;
const UNDERLINE_RE = /<u>([^<\n]+?)<\/u>/gi;
const LINK_RE = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;
const LARGE_LINE = 4000;
// 超長行是否可能含有時間區間 token 的快速測試（完整掃描前先測，避免純 Base64 行每次重繪全掃）
const DATE_LIKE_RE = /\d{4}[-/]\d{2}[-/]\d{2}/;

class GlyphWidget extends WidgetType {
  constructor(text, className) {
    super();
    this.text = text;
    this.className = className;
  }

  eq(other) {
    return other.text === this.text && other.className === this.className;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = this.className;
    span.textContent = this.text;
    return span;
  }

  ignoreEvent() {
    return true;
  }
}

class TaskWidget extends WidgetType {
  constructor(checked, bracketPos) {
    super();
    this.checked = checked;
    this.bracketPos = bracketPos;
  }

  eq(other) {
    return other.checked === this.checked && other.bracketPos === this.bracketPos;
  }

  toDOM(view) {
    const box = document.createElement("span");
    box.className = `cm-live-task${this.checked ? " is-checked" : ""}`;
    box.textContent = this.checked ? "☑" : "☐";
    box.title = this.checked ? "標記為未完成" : "標記為完成";
    box.setAttribute("role", "checkbox");
    box.setAttribute("aria-checked", this.checked ? "true" : "false");
    box.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    box.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const pos = this.bracketPos;
      const line = view.state.doc.lineAt(pos);
      view.dispatch({
        changes: {
          from: pos,
          to: Math.min(view.state.doc.length, pos + 3),
          insert: this.checked ? "[ ]" : "[x]",
        },
        // Move the caret past the task text so the checkbox stays rendered
        // instead of switching back to raw Markdown.
        selection: { anchor: line.to },
      });
      view.focus();
    });
    return box;
  }

  ignoreEvent() {
    return true;
  }
}

class RuleWidget extends WidgetType {
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-live-rule";
    return span;
  }

  ignoreEvent() {
    return true;
  }
}

class ImageWidget extends WidgetType {
  constructor(alt, src, from = -1, to = -1, selected = false) {
    super();
    this.alt = alt;
    this.src = src;
    this.from = from;
    this.to = to;
    // selected 進 eq：選取狀態改變才會觸發 updateDOM 更新外框，否則 DOM 被沿用時外框不會跟著變
    this.selected = selected;
  }

  eq(other) {
    return (
      other.alt === this.alt &&
      other.src === this.src &&
      other.from === this.from &&
      other.to === this.to &&
      other.selected === this.selected
    );
  }

  isSelected(view) {
    if (!view || this.from < 0) return false;
    const sel = view.state.selection.main;
    return !sel.empty && sel.from <= this.from && sel.to >= this.to;
  }

  toDOM(view) {
    const wrap = document.createElement("span");
    wrap.className = "cm-live-image";
    if (this.selected || this.isSelected(view)) wrap.classList.add("is-selected");
    const img = document.createElement("img");
    img.src = this.src;
    img.alt = this.alt;
    img.loading = "lazy";
    // 圖片在預覽模式下是單一單位（像 Word／Google Docs 的嵌入圖片）：點擊直接選取整張圖，
    // 不把游標放進圖的原始碼裡。刪除用 Backspace／Delete（原子範圍保證整段刪除）。
    if (view && this.from >= 0) {
      wrap.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
        view.dispatch({
          selection: { anchor: this.from, head: this.to },
        });
        view.focus();
      });
    }
    wrap.append(img);
    if (this.alt) {
      const caption = document.createElement("span");
      caption.className = "cm-live-image-caption";
      caption.textContent = this.alt;
      wrap.append(caption);
    }
    return wrap;
  }

  updateDOM(dom, view) {
    dom.classList.toggle("is-selected", this.selected || this.isSelected(view));
    return true;
  }

  ignoreEvent() {
    return true;
  }
}

function hiddenRange(from, to) {
  return Decoration.replace({}).range(from, to);
}

function markRange(from, to, className) {
  return Decoration.mark({ class: className }).range(from, to);
}

function overlapsBlocked(blocked, from, to) {
  for (const item of blocked) {
    if (from < item[1] && item[0] < to) return true;
  }
  return false;
}

function scanInline(text, base, blocked, out, touched, covers) {
  const pushPair = (from, to, innerFrom, innerTo, className) => {
    if (touched(from, to) || overlapsBlocked(blocked, from, to)) return false;
    out.push(hiddenRange(from, innerFrom), hiddenRange(innerTo, to));
    if (innerTo > innerFrom) out.push(markRange(innerFrom, innerTo, className));
    blocked.push([from, to]);
    return true;
  };

  // 時間區間連結（見 chart-range.js）：只有日期組合合法的區間才上色，無效者
  // 維持一般文字。標準 Markdown 形式比照一般連結藏起語法外殼、游標碰到時
  // 露出原始 Markdown；簡潔／Wiki 形式保留方括號原樣只上色（沒有可藏的外殼）。
  const pushChartRangeTokens = () => {
    for (const token of findChartRangeTokens(text)) {
      const from = base + token.index;
      const to = base + token.end;
      if (overlapsBlocked(blocked, from, to)) continue;
      const attrs = {
        title: `${token.from} ~ ${token.to}（雙擊或 Cmd/Ctrl+點擊定位右側線圖）`,
        "data-chart-from": token.from,
        "data-chart-to": token.to,
      };
      if (token.kind === "markdown") {
        if (touched(from, to)) continue;
        const textStart = base + token.textStart;
        const textEnd = base + token.textEnd;
        out.push(
          Decoration.mark({ class: "cm-live-chart-range", attributes: attrs }).range(
            textStart,
            textEnd
          )
        );
        out.push(hiddenRange(from, textStart), hiddenRange(textEnd, to));
      } else {
        out.push(
          Decoration.mark({ class: "cm-live-chart-range", attributes: attrs }).range(from, to)
        );
      }
      blocked.push([from, to]);
    }
  };

  INLINE_IMAGE_RE.lastIndex = 0;
  let match;
  while ((match = INLINE_IMAGE_RE.exec(text))) {
    const from = base + match.index;
    const to = from + match[0].length;
    // 圖片一律渲染成圖、不因游標碰到而露出原始碼（原始碼只是底層儲存形式）；
    // 游標移動／刪除以 atomicRanges 為準整段跳過或整段刪除。
    if (overlapsBlocked(blocked, from, to)) continue;
    out.push(
      Decoration.replace({
        widget: new ImageWidget(match[1] || "", match[2], from, to, covers(from, to)),
      }).range(from, to)
    );
    blocked.push([from, to]);
  }

  // 圖片已處理完；其餘行內標記在超長行（多半是整串 Base64）上略過，避免大量正規表示式掃描。
  // 行內圖片與時間區間連結不受此限制：原樣插在文字後的 Base64 圖會落在文字同行，
  // 該行常同時含有區間 token，須照常渲染成圖並上色，否則 token 失去可點外觀。
  if (text.length > LARGE_LINE) {
    if (DATE_LIKE_RE.test(text)) pushChartRangeTokens();
    return;
  }

  BR_RE.lastIndex = 0;
  while ((match = BR_RE.exec(text))) {
    const from = base + match.index;
    const to = from + match[0].length;
    if (touched(from, to) || overlapsBlocked(blocked, from, to)) continue;
    out.push(Decoration.replace({}).range(from, to));
    blocked.push([from, to]);
  }

  INLINE_CODE_RE.lastIndex = 0;
  while ((match = INLINE_CODE_RE.exec(text))) {
    const from = base + match.index;
    const innerFrom = from + 1;
    const to = from + match[0].length;
    pushPair(from, to, innerFrom, to - 1, "cm-live-code");
  }

  BOLD_RE.lastIndex = 0;
  while ((match = BOLD_RE.exec(text))) {
    const from = base + match.index;
    pushPair(from, from + match[0].length, from + 2, from + match[0].length - 2, "cm-live-strong");
  }

  BOLD_ALT_RE.lastIndex = 0;
  while ((match = BOLD_ALT_RE.exec(text))) {
    const from = base + match.index;
    pushPair(from, from + match[0].length, from + 2, from + match[0].length - 2, "cm-live-strong");
  }

  STRIKE_RE.lastIndex = 0;
  while ((match = STRIKE_RE.exec(text))) {
    const from = base + match.index;
    pushPair(from, from + match[0].length, from + 2, from + match[0].length - 2, "cm-live-strike");
  }

  ITALIC_RE.lastIndex = 0;
  while ((match = ITALIC_RE.exec(text))) {
    const lead = match[1] ? match[1].length : 0;
    const from = base + match.index + lead;
    const to = from + match[0].length - lead;
    pushPair(from, to, from + 1, to - 1, "cm-live-em");
  }

  // 底線以 HTML <u> 寫入（Markdown 無原生底線語法）：預覽模式只顯示加底線的文字，
  // 游標碰到時比照粗體露出原始標籤。內文先被粗體／斜體佔用也沒關係：只檢查
  // 兩端標籤本身不與已佔用範圍重疊，內文與其他標記可並存（粗體加底線）。
  UNDERLINE_RE.lastIndex = 0;
  while ((match = UNDERLINE_RE.exec(text))) {
    const from = base + match.index;
    const to = from + match[0].length;
    if (touched(from, to)) continue;
    if (overlapsBlocked(blocked, from, from + 3) || overlapsBlocked(blocked, to - 4, to)) continue;
    out.push(hiddenRange(from, from + 3), hiddenRange(to - 4, to));
    out.push(markRange(from + 3, to - 4, "cm-live-underline"));
    blocked.push([from, from + 3], [to - 4, to]);
  }

  pushChartRangeTokens();

  LINK_RE.lastIndex = 0;
  while ((match = LINK_RE.exec(text))) {
    const from = base + match.index;
    const to = from + match[0].length;
    if (touched(from, to) || overlapsBlocked(blocked, from, to)) continue;
    const textStart = from + 1;
    const textEnd = textStart + match[1].length;
    out.push(markRange(textStart, textEnd, "cm-live-link"));
    if (!overlapsBlocked(blocked, from, textStart)) out.push(hiddenRange(from, textStart));
    if (!overlapsBlocked(blocked, textEnd, to)) out.push(hiddenRange(textEnd, to));
    blocked.push([from, to]);
  }
}

function buildDecorations(state) {
  const decorations = [];
  const doc = state.doc;
  const ranges = state.selection.ranges;
  const focused = state.field(noteFocusField);
  const touched = (from, to) => focused && rangeTouches(ranges, from, to);
  // 選取範圍完整涵蓋某段時才算該段被選中（圖片外框用，與 touched 露出原始碼的判斷分開）
  const covers = (from, to) =>
    ranges.some((range) => !range.empty && range.from <= from && range.to >= to);
  let inFence = false;

  for (let n = 1; n <= doc.lines; n += 1) {
    const line = doc.line(n);
    const text = line.text;

    if (FENCE_RE.test(text)) {
      decorations.push(Decoration.line({ class: "cm-live-fence" }).range(line.from));
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      decorations.push(Decoration.line({ class: "cm-live-codeblock" }).range(line.from));
      continue;
    }
    if (!text.trim()) continue;

    let handled = false;
    const blocked = [];

    const task = TASK_RE.exec(text);
    if (task) {
      decorations.push(Decoration.line({ class: "cm-live-li" }).range(line.from));
      const markerStart = line.from + task[1].length;
      const contentStart = line.from + task[0].length;
      if (!touched(markerStart, contentStart)) {
        decorations.push(
          Decoration.replace({
            widget: new TaskWidget(
              task[4].toLowerCase() === "x",
              line.from + task[1].length + 1 + task[3].length
            ),
          }).range(markerStart, contentStart)
        );
      }
      blocked.push([markerStart, contentStart]);
      handled = true;
    } else {
      const bullet = BULLET_RE.exec(text);
      if (bullet) {
        decorations.push(Decoration.line({ class: "cm-live-li" }).range(line.from));
        const markerFrom = line.from + bullet[1].length;
        const markerTo = markerFrom + 1;
        if (!touched(markerFrom, markerTo)) {
          decorations.push(
            Decoration.replace({
              widget: new GlyphWidget("●", "cm-live-bullet"),
            }).range(markerFrom, markerTo)
          );
        }
        blocked.push([markerFrom, line.from + bullet[0].length]);
        handled = true;
      }
    }

    if (!handled) {
      const ordered = ORDERED_RE.exec(text);
      if (ordered) {
        decorations.push(Decoration.line({ class: "cm-live-li" }).range(line.from));
        const markerFrom = line.from + ordered[1].length;
        const markerTo = line.from + ordered[0].length;
        if (!touched(markerFrom, markerTo)) {
          decorations.push(markRange(markerFrom, markerTo, "cm-live-oli"));
        }
        blocked.push([markerFrom, markerTo]);
      }
    }

    if (!handled) {
      const heading = HEADING_RE.exec(text);
      if (heading) {
        const level = heading[1].length;
        decorations.push(Decoration.line({ class: `cm-live-h${level}` }).range(line.from));
        const markerTo = line.from + heading[0].length;
        if (!touched(line.from, markerTo)) {
          decorations.push(hiddenRange(line.from, markerTo));
        }
        blocked.push([line.from, markerTo]);
      }
    }

    if (!handled) {
      const quote = QUOTE_RE.exec(text);
      if (quote) {
        decorations.push(Decoration.line({ class: "cm-live-quote" }).range(line.from));
        const markerFrom = line.from + quote[1].length;
        const markerTo = line.from + quote[0].length;
        if (!touched(markerFrom, markerTo)) {
          decorations.push(hiddenRange(markerFrom, markerTo));
        }
        blocked.push([markerFrom, markerTo]);
      }
    }

    if (RULE_RE.test(text) && !touched(line.from, line.to)) {
      decorations.push(
        Decoration.replace({ widget: new RuleWidget() }).range(line.from, line.to)
      );
      continue;
    }

    const imageLine = IMAGE_LINE_RE.exec(text);
    if (imageLine) {
      decorations.push(
        Decoration.replace({
          widget: new ImageWidget(
            imageLine[1] || "",
            imageLine[2],
            line.from,
            line.to,
            covers(line.from, line.to)
          ),
        }).range(line.from, line.to)
      );
      continue;
    }

    scanInline(text, line.from, blocked, decorations, touched, covers);
  }

  return Decoration.set(decorations, true);
}

function rangeTouches(ranges, from, to) {
  for (const range of ranges) {
    // A collapsed cursor sitting on either boundary also counts, so moving the
    // caret onto "- " or "**" reveals the raw Markdown again.
    if (range.from <= to && from <= range.to) return true;
  }
  return false;
}

function selectionsDiffer(before, after) {
  if (before.ranges.length !== after.ranges.length) return true;
  for (let i = 0; i < before.ranges.length; i += 1) {
    if (
      before.ranges[i].from !== after.ranges[i].from ||
      before.ranges[i].to !== after.ranges[i].to
    ) {
      return true;
    }
  }
  return false;
}

const focusEffect = StateEffect.define();

// Keep raw Markdown hidden while the editor is not focused, so loading a note
// does not expose a trailing "<br>" or a closing "**" that happens to sit on
// the initial caret at the end of the document.
const noteFocusField = StateField.define({
  create: () => false,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(focusEffect)) return effect.value;
    }
    return value;
  },
});

const focusWatcher = EditorView.domEventHandlers({
  focus: (_event, view) => {
    view.dispatch({ effects: focusEffect.of(true) });
    return false;
  },
  blur: (_event, view) => {
    view.dispatch({ effects: focusEffect.of(false) });
    return false;
  },
});

// A StateField (not a ViewPlugin) keeps the replace decorations in sync with
// the transaction that produced them. Plugin-provided replaced ranges are
// mapped through IME composition and can drift onto a line break, which moves
// the caret or the bullet widget to the wrong place.
const livePreviewField = StateField.define({
  create: (state) => buildDecorations(state),
  update(decorations, tr) {
    const focusChanged = tr.effects.some((effect) => effect.is(focusEffect));
    if (
      tr.docChanged ||
      focusChanged ||
      selectionsDiffer(tr.startState.selection, tr.newSelection)
    ) {
      return buildDecorations(tr.state);
    }
    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// 圖片的 replace 範圍同時註冊為 atomicRanges：游標移動整段跳過、Backspace／Delete 整段刪掉，
// 方向鍵或 Shift 擴展選取碰到圖片時也以整張圖為單位。其餘裝飾（粗體、標題標記、列表符號等）
// 不註冊，維持原本逐字編輯與「游標碰到即露出原始碼」的行為。
const imageAtomicRanges = EditorView.atomicRanges.of((view) => {
  const deco = view.state.field(livePreviewField, false);
  if (!deco) return Decoration.none;
  const ranges = [];
  const iter = deco.iter();
  while (iter.value) {
    const spec = iter.value.spec;
    if (spec && spec.widget instanceof ImageWidget) {
      ranges.push(iter.value.range(iter.from, iter.to));
    }
    iter.next();
  }
  return ranges.length ? Decoration.set(ranges, true) : Decoration.none;
});

const noteTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "var(--bg-main)",
      color: "var(--text-primary)",
    },
    ".cm-scroller": {
      fontFamily:
        '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang TC", "Noto Sans TC", sans-serif',
      fontSize: "16px",
      lineHeight: "1.75",
      overflow: "auto",
    },
    ".cm-content": {
      padding: "16px clamp(20px, 4vw, 48px) 140px",
      caretColor: "#38bdf8",
      maxWidth: "1040px",
      margin: "0 auto",
      minHeight: "100%",
    },
    "&.cm-focused": { outline: "none" },
    ".cm-line": { padding: "0 2px" },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "#38bdf8",
      borderLeftWidth: "2px",
    },
    "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(56, 189, 248, 0.24)",
    },
    ".cm-placeholder": { color: "#4b5563", fontStyle: "normal" },
    ".cm-panels": { backgroundColor: "var(--bg-panel)", color: "var(--text-primary)" },
  },
  { dark: true }
);

function continueList(view, isEnter) {  if (!isEnter) return false;
  const { state } = view;
  const range = state.selection.main;
  if (!range.empty) return false;
  const line = state.doc.lineAt(range.head);
  if (range.head < line.to) return false;
  const before = state.sliceDoc(line.from, range.head);

  const task = /^([ \t]*)([-*+])([ \t]+)\[([ xX])\]([ \t]+)$/.exec(before);
  if (task) {
    view.dispatch({
      changes: { from: line.from, to: range.head },
      selection: { anchor: line.from },
    });
    return true;
  }

  const bullet = /^([ \t]*)([-*+])([ \t]+)$/.exec(before);
  if (bullet) {
    view.dispatch({
      changes: { from: line.from, to: range.head },
      selection: { anchor: line.from },
    });
    return true;
  }

  const ordered = /^([ \t]*)(\d{1,9})([.)])([ \t]+)$/.exec(before);
  if (ordered) {
    view.dispatch({
      changes: { from: line.from, to: range.head },
      selection: { anchor: line.from },
    });
    return true;
  }

  const nextTask = /^([ \t]*)([-*+])[ \t]+\[[ xX]\][ \t]+/.exec(before);
  if (nextTask) {
    const insert = `\n${nextTask[1]}${nextTask[2]} [ ] `;
    view.dispatch({
      changes: { from: range.from, to: range.to, insert },
      selection: { anchor: range.from + insert.length },
    });
    return true;
  }

  const nextBullet = /^([ \t]*)([-*+])[ \t]+/.exec(before);
  if (nextBullet) {
    const insert = `\n${nextBullet[1]}${nextBullet[2]} `;
    view.dispatch({
      changes: { from: range.from, to: range.to, insert },
      selection: { anchor: range.from + insert.length },
    });
    return true;
  }

  const nextOrdered = /^([ \t]*)(\d{1,9})([.)])[ \t]+/.exec(before);
  if (nextOrdered) {
    const indent = nextOrdered[1];
    const number = Number(nextOrdered[2]) + 1;
    const insert = `\n${indent}${number}${nextOrdered[3]} `;
    view.dispatch({
      changes: { from: range.from, to: range.to, insert },
      selection: { anchor: range.from + insert.length },
    });
    return true;
  }

  return false;
}

export function createNoteEditor({ parent, value = "", onChange, onChartRangeJump } = {}) {
  const modeCompartment = new Compartment();
  const liveExtension = [livePreviewField, imageAtomicRanges, EditorView.lineWrapping];

  // 點擊位置（或游標）落在的時間區間 token：以該行原文重新解析，觸發與
  // 上色用同一份規則，程式碼區塊內的字串不會被誤判成可點擊的區間。
  function lineInFence(doc, lineNumber) {
    let inFence = false;
    for (let n = 1; n < lineNumber; n += 1) {
      if (FENCE_RE.test(doc.line(n).text)) inFence = !inFence;
    }
    return inFence;
  }

  function chartRangeAt(doc, pos) {
    if (pos == null || pos < 0 || pos > doc.length) return null;
    const line = doc.lineAt(pos);
    if (lineInFence(doc, line.number) || FENCE_RE.test(line.text)) return null;
    const token = chartRangeTokenAtOffset(
      findChartRangeTokens(line.text),
      pos - line.from
    );
    if (!token) return null;
    return {
      ...token,
      docFrom: line.from + token.index,
      docTo: line.from + token.end,
    };
  }

  function chartRangeAtPoint(view, event) {
    let pos = null;
    try {
      pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    } catch (_) {
      pos = null;
    }
    return chartRangeAt(view.state.doc, pos);
  }

  // 雙擊定位右側線圖（雙擊在編輯器裡原本是選字，區間 token 上改為跳圖）；
  // Cmd/Ctrl+點擊比照連結慣例，單擊即可跳。兩種模式（預覽／原文）都生效，
  // 因為 handler 註冊在 modeCompartment 之外、不隨模式切換移除。
  const chartRangeJumpHandlers = EditorView.domEventHandlers({
    dblclick(event, view) {
      if (typeof onChartRangeJump !== "function") return false;
      const token = chartRangeAtPoint(view, event);
      if (!token) return false;
      event.preventDefault();
      onChartRangeJump({ from: token.from, to: token.to, label: token.label, kind: token.kind });
      return true;
    },
    mousedown(event, view) {
      if (typeof onChartRangeJump !== "function") return false;
      if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
      const token = chartRangeAtPoint(view, event);
      if (!token) return false;
      event.preventDefault();
      onChartRangeJump({ from: token.from, to: token.to, label: token.label, kind: token.kind });
      return true;
    },
  });

  // 選取文字後按 [、]、*、_ 直接把選取範圍包起來（括號／斜體／底線），
  // 不必先刪掉選取再手打兩次符號；沒有選取時回 false 照常打字。
  function wrapSelectedInline(target, before, after) {
    const range = target.state.selection.main;
    if (range.empty) return false;
    return wrapInline(target, before, after, "文字");
  }

  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: value,
      selection: { anchor: (value || "").length },
      extensions: [
        history(),
        drawSelection(),
        noteFocusField,
        focusWatcher,
        chartRangeJumpHandlers,
        EditorState.allowMultipleSelections.of(true),
        keymap.of([
          {
            key: "Enter",
            run: (target) => continueList(target, true),
            shift: () => false,
          },
          { key: "Mod-b", run: (target) => wrapInline(target, "**", "**", "粗體") },
          { key: "Mod-i", run: (target) => wrapInline(target, "*", "*", "斜體") },
          { key: "Mod-u", run: (target) => wrapInline(target, "<u>", "</u>", "底線文字") },
          { key: "Mod-k", run: (target) => openLinkPrompt(target) },
          { key: "[", run: (target) => wrapSelectedInline(target, "[", "]") },
          { key: "]", run: (target) => wrapSelectedInline(target, "[", "]") },
          { key: "*", run: (target) => wrapSelectedInline(target, "*", "*") },
          { key: "_", run: (target) => wrapSelectedInline(target, "<u>", "</u>") },
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        placeholder("在這裡開始記錄…（Markdown：輸入 - 或 1. 會即時渲染）"),
        noteTheme,
        modeCompartment.of(liveExtension),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && typeof onChange === "function") {
            onChange(update.state.doc.toString());
          }
        }),
        EditorView.contentAttributes.of({
          spellcheck: "false",
          autocapitalize: "off",
          autocorrect: "off",
        }),
      ],
    }),
  });

  let mode = "live";

  function insertBlock(text) {
    const current = view.state;
    const range = current.selection.main;
    // Insert after the selection instead of replacing it: an accidental
    // select-all followed by the capture button must not wipe the note.
    const pos = range.to;
    let payload = text;
    const before = current.sliceDoc(Math.max(0, pos - 2), pos);
    const after = current.sliceDoc(pos, Math.min(current.doc.length, pos + 2));
    if (pos > 0 && !before.endsWith("\n\n")) payload = `\n\n${payload}`;
    if (!after.startsWith("\n\n")) payload = `${payload}\n\n`;
    const anchor = pos + payload.length;
    const blockStart = pos + (payload.startsWith("\n\n") ? 2 : 0);
    view.dispatch({
      changes: { from: pos, to: pos, insert: payload },
      selection: { anchor },
      // Show the inserted block (usually the chart snapshot) from its top
      // instead of parking the caret below it and clipping the image.
      effects: EditorView.scrollIntoView(blockStart, { y: "start" }),
    });
    view.focus();
  }

  // 原樣插入（線圖「使用」）：不補任何換行，要不要分段由使用者自己決定；
  // 游標移到插入點之後的下一段，而不是停在圖的正後方。
  function insertVerbatim(text) {
    const current = view.state;
    const pos = current.selection.main.to;
    const doc = current.doc.toString();
    const caret = nextParagraphOffset(
      doc.slice(0, pos) + text + doc.slice(pos),
      pos + text.length
    );
    view.dispatch({
      changes: { from: pos, to: pos, insert: text },
      selection: { anchor: caret },
      // 圖通常很高：讓圖的頂端對齊可視區頂端，游標所在的下一段就在圖下方
      effects: EditorView.scrollIntoView(pos, { y: "start" }),
    });
    view.focus();
  }

  return {
    view,
    getValue: () => view.state.doc.toString(),
    setValue(text) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text || "" },
        annotations: Transaction.addToHistory.of(false),
      });
    },
    insert: (text) => insertBlock(text),
    insertVerbatim: (text) => insertVerbatim(text),
    focus() {
      view.focus();
    },
    moveToEnd(scroll = true) {
      const end = view.state.doc.length;
      view.dispatch({
        selection: { anchor: end },
        scrollIntoView: scroll,
      });
    },
    getChartRangeAtCursor() {
      const token = chartRangeAt(view.state.doc, view.state.selection.main.head);
      return token
        ? { from: token.from, to: token.to, index: token.docFrom, end: token.docTo, kind: token.kind, label: token.label }
        : null;
    },
    // 插入時間區間 token；游標正落在既有 token 裡時整段替換，避免重複出現兩個定位。
    insertChartRange(text) {
      const current = view.state;
      const range = current.selection.main;
      const atCursor = chartRangeAt(current.doc, range.head);
      const from = atCursor ? atCursor.docFrom : range.from;
      const to = atCursor ? atCursor.docTo : range.to;
      view.dispatch({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      });
      view.focus();
    },
    getMode: () => mode,
    setMode(next, focusEditor = true) {
      mode = next === "source" ? "source" : "live";
      view.dispatch({
        effects: modeCompartment.reconfigure(
          mode === "live" ? liveExtension : EditorView.lineWrapping
        ),
      });
      if (focusEditor) view.focus();
    },
    wrap: (before, after, sample) => wrapInline(view, before, after, sample),
    block: (kind) => applyBlock(view, kind),
    link: () => openLinkPrompt(view),
  };
}

export function wrapInline(view, before, after, sample = "文字") {
  const { state } = view;
  const range = state.selection.main;
  const selected = state.sliceDoc(range.from, range.to);
  const text = selected || sample;
  const insert = `${before}${text}${after}`;
  const anchor = range.from + before.length + text.length + after.length;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: { anchor },
  });
  view.focus();
  return true;
}

function stripBlockPrefix(lineText) {
  return lineText.replace(
    /^([ \t]*)(?:#{1,6}[ \t]+|[-*+][ \t]+\[[ xX]\][ \t]+|[-*+][ \t]+|\d{1,9}[.)][ \t]+|>[ \t]?)/,
    "$1"
  );
}

function applyBlock(view, kind) {
  const { state } = view;
  const range = state.selection.main;
  const first = state.doc.lineAt(range.from);
  const last = state.doc.lineAt(range.to);
  const changes = [];
  let number = 1;

  for (let n = first.number; n <= last.number; n += 1) {
    const line = state.doc.line(n);
    const stripped = stripBlockPrefix(line.text);
    const indentMatch = /^[ \t]*/.exec(stripped);
    const indent = indentMatch ? indentMatch[0] : "";
    if (!stripped.trim()) continue;

    let replacement = stripped;
    if (kind === "h1") replacement = `# ${stripped.trimStart()}`;
    else if (kind === "h2") replacement = `## ${stripped.trimStart()}`;
    else if (kind === "h3") replacement = `### ${stripped.trimStart()}`;
    else if (kind === "ul") replacement = `${indent}- ${stripped.trimStart()}`;
    else if (kind === "ol") replacement = `${indent}${number}. ${stripped.trimStart()}`;
    else if (kind === "task") replacement = `${indent}- [ ] ${stripped.trimStart()}`;
    else if (kind === "quote") replacement = `${indent}> ${stripped.trimStart()}`;
    else if (kind === "plain") replacement = `${indent}${stripped.trimStart()}`;
    number += 1;

    const isSame =
      kind === "h1"
        ? /^# /.test(line.text)
        : kind === "h2"
        ? /^## /.test(line.text)
        : kind === "h3"
        ? /^### /.test(line.text)
        : kind === "ul"
        ? /^[ \t]*- /.test(line.text)
        : kind === "ol"
        ? /^[ \t]*\d+[.)] /.test(line.text)
        : kind === "task"
        ? /^[ \t]*- \[[ xX]\] /.test(line.text)
        : kind === "quote"
        ? /^[ \t]*> /.test(line.text)
        : false;

    const desired = isSame ? `${indent}${stripped.trimStart()}` : replacement;
    if (desired !== line.text) {
      changes.push({ from: line.from, to: line.to, insert: desired });
    }
  }

  if (kind === "hr") {
    const insert = `${range.from === 0 ? "" : "\n\n"}---\n\n`;
    view.dispatch({
      changes: { from: range.from, to: range.to, insert },
      selection: { anchor: range.from + insert.length },
    });
    view.focus();
    return;
  }

  if (changes.length) {
    view.dispatch({ changes });
  }
  view.focus();
}

function openLinkPrompt(view) {
  const url = window.prompt("連結網址", "https://");
  if (!url) return false;
  const { state } = view;
  const range = state.selection.main;
  const text = state.sliceDoc(range.from, range.to) || "連結文字";
  const insert = `[${text}](${url.trim()})`;
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: { anchor: range.from + insert.length },
  });
  view.focus();
  return true;
}
