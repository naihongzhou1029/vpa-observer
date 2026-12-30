// 插入內容後的游標定位：即時預覽編輯器與純文字備援共用，純字串運算、不依賴 CodeMirror，
// 因此備援模式在編輯器模組載入失敗時也能使用。

// pos 為插入內容結束的位置（插入後的文字 text 中），回傳游標應落在的位置：
// 跳過 pos 所在行的剩餘文字與其後的空白行，停在第一個有文字的行首；
// 其後都是空行時停在緊接著的那一行（空行）行首；pos 已在最後一行時留在 pos。
export function nextParagraphOffset(text, pos) {
  const lineEnd = text.indexOf("\n", pos);
  if (lineEnd < 0) return pos;
  const lineStart = lineEnd + 1;
  let cursor = lineStart;
  while (cursor <= text.length) {
    let end = text.indexOf("\n", cursor);
    if (end < 0) end = text.length;
    if (text.slice(cursor, end).trim()) return cursor;
    if (end === text.length) break;
    cursor = end + 1;
  }
  return lineStart;
}
