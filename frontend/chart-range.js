// 時間區間連結語法（共用解析）
//
// 正式（canonical）寫法是標準 Markdown 連結，目的地編在 href 的 fragment：
//   [2024-04-24~2025-07-18](#vpa-chart?from=2024-04-24&to=2025-07-18)
// 任何 Markdown 渲染器都會把它畫成可讀的連結文字，在 GitHub／匯出 HTML／
// PDF 裡退化成普通文字也不奇怪。另接受兩種手寫別名，方便在筆記內文裡
// 直接打字而不必每次補上 href：
//   簡潔：[2024-04-24~2025-07-18]、[2024/04/24-2025/07/18]
//   Wiki：[[2024-04-24~2025-07-18]]（Obsidian 雙向連結的外觀）
// 日期接受 YYYY-MM-DD 或 YYYY/MM/DD，分隔符接受 ~（及全形 〜、～）、..、→、至、
// –、—、-（固定寬度的日期後接 - 不會歧義）、以及前後加空白的英文字 to。
// 只有「兩個真實存在、且起日不晚於迄日」的區間才算有效 token；無效的字串
// （如 2025-02-30 或起訖顛倒）一律回傳 null，呼叫端當一般文字處理。

const DATE_SRC = String.raw`(\d{4})([-/])(\d{2})\2(\d{2})`;
const SEP_SRC = String.raw`(?:\s*(?:~|〜|～|\.\.|→|至|–|—|-)\s*|\s+to\s+)`;
const RANGE_SRC = `${DATE_SRC}${SEP_SRC}${DATE_SRC}`;
const RANGE_RE = new RegExp(`^${RANGE_SRC}$`);
const SINGLE_DATE_RE = new RegExp(`^${DATE_SRC}$`);
const MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\((#vpa-chart(?:\?[^)\s]+|\/[^\s)]+))\)/g;
const WIKILINK_RE = /\[\[([^\]\n]+)\]\]/g;
const BARE_RE = /\[([^\]\n]+)\]/g;
const PATH_HREF_RE = /^#vpa-chart\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/;
const INLINE_CODE_RE = /`[^`\n]*`/g;

function isRealDate(year, month, day) {
  if (year < 1900 || year > 2100) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

function dateFromMatch(match, offset) {
  // offset = 群組起點：年份在 offset，月份在 offset + 2，日期在 offset + 3
  const year = Number(match[offset]);
  const month = Number(match[offset + 2]);
  const day = Number(match[offset + 3]);
  if (!isRealDate(year, month, day)) return null;
  return `${match[offset]}-${match[offset + 2]}-${match[offset + 3]}`;
}

export function normalizeChartRangeDate(value) {
  const match = SINGLE_DATE_RE.exec(String(value || "").trim());
  if (!match) return null;
  return dateFromMatch(match, 1);
}

export function isValidChartRangeDate(value) {
  return normalizeChartRangeDate(value) != null;
}

export function parseRangeCore(text) {
  const match = RANGE_RE.exec(String(text || "").trim());
  if (!match) return null;
  const from = dateFromMatch(match, 1);
  const to = dateFromMatch(match, 5);
  if (!from || !to || from > to) return null;
  return { from, to };
}

export function parseChartRangeHref(href) {
  const value = String(href || "").trim();
  if (!value.startsWith("#vpa-chart")) return null;
  const pathMatch = PATH_HREF_RE.exec(value);
  if (pathMatch) {
    const from = normalizeChartRangeDate(pathMatch[1]);
    const to = normalizeChartRangeDate(pathMatch[2]);
    return from && to && from <= to ? { from, to } : null;
  }
  const qIndex = value.indexOf("?");
  if (qIndex < 0) return null;
  const params = new URLSearchParams(value.slice(qIndex + 1));
  const from = normalizeChartRangeDate(params.get("from") || "");
  const to = normalizeChartRangeDate(params.get("to") || "");
  if (!from || !to || from > to) return null;
  return { from, to };
}

function collectCodeSpans(lineText) {
  const spans = [];
  INLINE_CODE_RE.lastIndex = 0;
  let match;
  while ((match = INLINE_CODE_RE.exec(lineText))) {
    spans.push([match.index, match.index + match[0].length]);
  }
  return spans;
}

export function findChartRangeTokens(lineText) {
  const text = String(lineText || "");
  if (!text.includes("[")) return [];
  const found = [];

  MARKDOWN_LINK_RE.lastIndex = 0;
  let match;
  while ((match = MARKDOWN_LINK_RE.exec(text))) {
    const parsed = parseChartRangeHref(match[2]);
    if (!parsed) continue;
    const textStart = match.index + 1;
    const textEnd = textStart + match[1].length;
    found.push({
      ...parsed,
      index: match.index,
      end: match.index + match[0].length,
      textStart,
      textEnd,
      label: match[1],
      kind: "markdown",
    });
  }

  WIKILINK_RE.lastIndex = 0;
  while ((match = WIKILINK_RE.exec(text))) {
    const parsed = parseRangeCore(match[1]);
    if (!parsed) continue;
    found.push({
      ...parsed,
      index: match.index,
      end: match.index + match[0].length,
      textStart: match.index + 2,
      textEnd: match.index + match[0].length - 2,
      label: match[1],
      kind: "wiki",
    });
  }

  BARE_RE.lastIndex = 0;
  while ((match = BARE_RE.exec(text))) {
    const start = match.index;
    const end = start + match[0].length;
    // 圖片 alt、WikiLink 內層與一般／特殊 Markdown 連結的文字段都不在這裡處理
    if (text[start - 1] === "!") continue;
    if (text[start - 1] === "[") continue;
    if (text[end] === "(") continue;
    const parsed = parseRangeCore(match[1]);
    if (!parsed) continue;
    found.push({
      ...parsed,
      index: start,
      end,
      textStart: start + 1,
      textEnd: end - 1,
      label: match[1],
      kind: "bare",
    });
  }

  if (!found.length) return [];
  const codeSpans = collectCodeSpans(text);
  const usable = found.filter(
    (token) =>
      !codeSpans.some(([from, to]) => token.index < to && from < token.end)
  );
  usable.sort((a, b) => a.index - b.index || b.end - a.end);
  const out = [];
  for (const token of usable) {
    const prev = out[out.length - 1];
    if (prev && token.index < prev.end) continue;
    out.push(token);
  }
  return out;
}

export function chartRangeTokenAtOffset(tokens, offset) {
  if (!Array.isArray(tokens)) return null;
  for (const token of tokens) {
    if (offset >= token.index && offset <= token.end) return token;
  }
  return null;
}

// 解析對話框文字輸入或整段文字：接受純區間、[簡潔]、[[Wiki]] 與標準
// Markdown 連結；輸入夾在句子裡時退而取其中第一個有效 token。
export function parseChartRangeText(text) {
  const value = String(text || "").trim();
  if (!value) return null;
  const markdown = value.match(
    /^\[([^\]\n]+)\]\((#vpa-chart(?:\?[^)\s]+|\/[^\s)]+))\)$/
  );
  if (markdown) {
    const parsed = parseChartRangeHref(markdown[2]);
    if (parsed) return { ...parsed, kind: "markdown", label: markdown[1] };
    return null;
  }
  const wiki = value.match(/^\[\[([^\]\n]+)\]\]$/);
  if (wiki) {
    const parsed = parseRangeCore(wiki[1]);
    return parsed ? { ...parsed, kind: "wiki", label: wiki[1] } : null;
  }
  const bare = value.match(/^\[([^\]\n]+)\]$/);
  if (bare) {
    const parsed = parseRangeCore(bare[1]);
    return parsed ? { ...parsed, kind: "bare", label: bare[1] } : null;
  }
  const core = parseRangeCore(value);
  if (core) return { ...core, kind: "core", label: value };
  const tokens = findChartRangeTokens(value);
  return tokens.length ? tokens[0] : null;
}

export function chartRangeHref(from, to) {
  const fromDate = normalizeChartRangeDate(from);
  const toDate = normalizeChartRangeDate(to);
  if (!fromDate || !toDate || fromDate > toDate) return "";
  return `#vpa-chart?from=${fromDate}&to=${toDate}`;
}

export function formatChartRangeCore(from, to) {
  const fromDate = normalizeChartRangeDate(from);
  const toDate = normalizeChartRangeDate(to);
  if (!fromDate || !toDate || fromDate > toDate) return "";
  return `${fromDate}~${toDate}`;
}

// style: "bare"（預設，手寫別名）| "markdown"（正式寫法）| "wiki"
export function formatChartRangeToken(from, to, style = "bare") {
  const core = formatChartRangeCore(from, to);
  if (!core) return "";
  if (style === "markdown") {
    const [fromDate, toDate] = core.split("~");
    return `[${core}](${chartRangeHref(fromDate, toDate)})`;
  }
  if (style === "wiki") return `[[${core}]]`;
  return `[${core}]`;
}

const VpaChartRange = {
  normalizeChartRangeDate,
  isValidChartRangeDate,
  parseRangeCore,
  parseChartRangeHref,
  findChartRangeTokens,
  chartRangeTokenAtOffset,
  parseChartRangeText,
  chartRangeHref,
  formatChartRangeCore,
  formatChartRangeToken,
};

// 主畫面（app.js）是傳統 script，沒有 ES import，用全域取用同一份解析；
// 筆記頁的模組則直接 import 上面的 named exports。兩邊共用同一份邏輯。
globalThis.VpaChartRange = VpaChartRange;
