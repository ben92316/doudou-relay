// 斷句（PROTOCOL.md §7）：供 LLM 串流 → 分句 TTS。

const CJK_TERM = new Set(["。", "！", "？"]);
const EN_TERM = new Set([".", "!", "?"]);
const TRAIL = new Set(["。", "！", "？", "!", "?", "」", "』", "）", ")", '"', "'", "”", "’"]);
const ABBR = new Set(["mr.", "mrs.", "ms.", "dr.", "st.", "jr.", "sr.", "vs.", "etc.", "e.g.", "i.e.", "u.s.", "u.k.", "a.m.", "p.m."]);
const HAS_CONTENT = /[\p{L}\p{N}]/u;

function isSpace(c: string | undefined): boolean {
  return c === undefined || /\s/.test(c);
}

/** 中日韓文字與全形標點：英文句尾後直接接這些字也算斷句（"Hello!你好" → "Hello!" / "你好"）。 */
const CJK_START = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;

/** 判斷 text[i] 是否為句尾；回傳句子結束（不含）位置，否則 -1。 */
function boundaryAt(chars: string[], i: number): number {
  const c = chars[i]!;
  if (c === "\n") return i; // 換行：不含換行本身
  if (CJK_TERM.has(c)) {
    let j = i + 1;
    while (j < chars.length && TRAIL.has(chars[j]!)) j++;
    return j;
  }
  if (EN_TERM.has(c)) {
    let j = i + 1;
    while (j < chars.length && TRAIL.has(chars[j]!)) j++;
    if (!isSpace(chars[j]) && !CJK_START.test(chars[j]!)) return -1;
    if (c === ".") {
      const prev = chars[i - 1];
      if (prev && /[0-9]/.test(prev) && /[0-9]/.test(chars[i + 1] ?? "")) return -1;
      // 取句點前的「字」（到上一個空白）
      let k = i - 1;
      while (k >= 0 && !isSpace(chars[k])) k--;
      const word = chars.slice(k + 1, i + 1).join("").toLowerCase();
      if (ABBR.has(word)) return -1;
    }
    return j;
  }
  return -1;
}

function push(out: string[], s: string) {
  const t = s.trim();
  if (t && HAS_CONTENT.test(t)) out.push(t);
}

/** 一次性斷句。 */
export function splitSentences(text: string): string[] {
  const s = new SentenceSplitter();
  const out = s.push(text);
  out.push(...s.end());
  return out;
}

/**
 * 串流斷句器：push() 收到 LLM text_delta，回傳已確定的完整句子；end() 回傳剩餘。
 * 英文句點須等到下一個字元出現才能判斷，因此保留尾端未決字元。
 */
export class SentenceSplitter {
  private buf = "";

  push(delta: string): string[] {
    this.buf += delta;
    const out: string[] = [];
    const chars = Array.from(this.buf);
    let start = 0;
    for (let i = 0; i < chars.length; i++) {
      const c = chars[i]!;
      if (!(c === "\n" || CJK_TERM.has(c) || EN_TERM.has(c))) continue;
      // 終止符後若緊接尾隨字元尚未到齊，需等待下一段（避免把 」 切到下一句）
      let j = i + 1;
      while (j < chars.length && TRAIL.has(chars[j]!)) j++;
      if (j >= chars.length && c !== "\n") break; // 尚無法決定
      const end = boundaryAt(chars, i);
      if (end < 0) continue;
      push(out, chars.slice(start, end).join(""));
      start = c === "\n" ? end + 1 : end;
      i = start - 1;
    }
    this.buf = chars.slice(start).join("");
    return out;
  }

  end(): string[] {
    const out: string[] = [];
    const chars = Array.from(this.buf);
    let start = 0;
    for (let i = 0; i < chars.length; i++) {
      const end = boundaryAt(chars, i);
      if (end < 0) continue;
      push(out, chars.slice(start, end).join(""));
      start = chars[i] === "\n" ? end + 1 : end;
      i = start - 1;
    }
    push(out, chars.slice(start).join(""));
    this.buf = "";
    return out;
  }
}
