export type InlineSpan =
  | { type: "text"; text: string }
  | { type: "bold"; text: string; children?: InlineSpan[] }
  | { type: "italic"; text: string; children?: InlineSpan[] }
  | { type: "strike"; text: string; children?: InlineSpan[] }
  | { type: "code"; text: string }
  | { type: "math"; text: string }
  | { type: "link"; text: string; url: string; children?: InlineSpan[] }
  | { type: "image"; alt: string; url: string };

export type MarkdownListItem = {
  spans: InlineSpan[];
  indent: number;
  ordered: boolean;
  marker?: string;
  checked?: boolean;
};

export type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; spans: InlineSpan[] }
  | { type: "paragraph"; spans: InlineSpan[] }
  | { type: "list"; ordered: boolean; items: InlineSpan[][]; listItems?: MarkdownListItem[] }
  | { type: "blockquote"; lines: InlineSpan[][] }
  | { type: "code"; language: string; code: string }
  | { type: "math"; latex: string }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "divider" };

const ALLOWED_SURROUNDING_CHARS =
  "\\s。，、､;；„“‘’“”（）「」『』［］《》【】‹›«»…⋯:：？！～⇒?!-\\/:-@\\[-`{-~\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}";

const BOUNDARY_MATCHER = new RegExp(`[${ALLOWED_SURROUNDING_CHARS}]`, "u");

const MATH_ENVIRONMENTS =
  "equation\\*?|align\\*?|aligned|cases|matrix|pmatrix|bmatrix|vmatrix|gather\\*?";
const BEGIN_ENV_RE = new RegExp(`^\\\\begin\\{(${MATH_ENVIRONMENTS})\\}`);

const ESCAPABLE_INLINE_CHARS = new Set(["$", "*", "_", "~", "[", "]", "\\", "`"]);
const TRAILING_URL_PUNCTUATION = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "]",
  "}",
  "'",
  '"',
  "。",
  "，",
  "、",
  "；",
  "：",
  "？",
  "！",
  "）",
  "】",
  "」",
  "』",
  "》",
]);

function isBoundaryChar(char: string | undefined): boolean {
  if (!char) return true;
  return BOUNDARY_MATCHER.test(char);
}

function isEscaped(value: string, index: number): boolean {
  let slashCount = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (value[i] !== "\\") break;
    slashCount += 1;
  }
  return slashCount % 2 === 1;
}

function findClosingBrace(value: string, start: number): number {
  let depth = 1;
  for (let i = start; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function isCurrencyOrProseDollarContent(content: string): boolean {
  const trimmed = content.trim();
  if (!trimmed) return true;

  // Reject pure currency amounts like $100$, $10,000$, $97.17 USD$
  if (
    /^\d[\d,.]*(?:\s*(?:k|K|m|M|b|B|元|美元|美金|港币|USD|HKD|CNY|RMB|EUR|GBP))?$/.test(trimmed)
  ) {
    return true;
  }

  // Reject prose starting with a digit (e.g. "83、首日收 " or "10 and ") when there is no math syntax
  if (
    /^\d/.test(trimmed) &&
    !/[\\^_=<>+\-*/{}]/.test(trimmed) &&
    (/[A-Za-z]{2,}/.test(trimmed) || /[\u4e00-\u9fff]/.test(trimmed) || /[，、。；：]/.test(trimmed))
  ) {
    return true;
  }

  return false;
}

function tryReadBacktickCode(
  line: string,
  start: number,
): { text: string; end: number } | null {
  if (line[start] !== "`") return null;
  let tickCount = 0;
  while (start + tickCount < line.length && line[start + tickCount] === "`") {
    tickCount += 1;
  }
  const delimiter = "`".repeat(tickCount);
  let search = start + tickCount;
  while (search < line.length) {
    const found = line.indexOf(delimiter, search);
    if (found === -1) return null;
    if (found > 0 && line[found - 1] === "`") {
      search = found + 1;
      continue;
    }
    const after = found + tickCount;
    if (after < line.length && line[after] === "`") {
      let run = after;
      while (run < line.length && line[run] === "`") run += 1;
      search = run;
      continue;
    }
    const raw = line.slice(start + tickCount, found);
    if (!raw || raw.includes("\n")) return null;
    const text =
      raw.length >= 2 && raw.startsWith(" ") && raw.endsWith(" ") && raw.trim().length > 0
        ? raw.slice(1, -1)
        : raw;
    return { text, end: after };
  }
  return null;
}

function tryReadDollarMath(
  line: string,
  start: number,
): { text: string; end: number } | null {
  if (line[start] !== "$" || isEscaped(line, start)) return null;
  const prevChar = start > 0 ? line[start - 1] : undefined;
  if (!isBoundaryChar(prevChar)) return null;

  if (line.startsWith("$$", start)) {
    let search = start + 2;
    while (search < line.length) {
      const close = line.indexOf("$$", search);
      if (close === -1) return null;
      if (isEscaped(line, close)) {
        search = close + 2;
        continue;
      }
      const nextChar = close + 2 < line.length ? line[close + 2] : undefined;
      if (!isBoundaryChar(nextChar)) {
        return null;
      }
      const content = line.slice(start + 2, close).trim();
      if (!content) return null;
      return { text: content, end: close + 2 };
    }
    return null;
  }

  // Single-dollar inline math: must not open before whitespace or another $
  const afterOpen = line[start + 1];
  if (!afterOpen || afterOpen === "$" || /\s/.test(afterOpen) || afterOpen === "\n") {
    return null;
  }

  // Scan up to the VERY FIRST unescaped '$' on the same line so currency pairs like
  // "发行价 $83、首日收 $97.17 ... $120$" never bridge across currency tokens.
  for (let i = start + 1; i < line.length; i += 1) {
    if (line[i] === "\n") return null;
    if (line[i] !== "$" || isEscaped(line, i)) continue;

    // Found first unescaped '$'
    if (line[i + 1] === "$") return null;
    if (/\s/.test(line[i - 1])) return null;
    const nextChar = i + 1 < line.length ? line[i + 1] : undefined;
    if (!isBoundaryChar(nextChar)) return null;

    const content = line.slice(start + 1, i);
    if (!content.trim()) return null;
    if (isCurrencyOrProseDollarContent(content)) return null;

    return { text: content.trim(), end: i + 1 };
  }

  return null;
}

function tryReadBackslashMath(
  line: string,
  start: number,
): { text: string; end: number } | null {
  if (line[start] !== "\\" || isEscaped(line, start)) return null;

  if (line.startsWith("\\(", start)) {
    let search = start + 2;
    while (search < line.length) {
      const close = line.indexOf("\\)", search);
      if (close === -1) return null;
      if (isEscaped(line, close)) {
        search = close + 2;
        continue;
      }
      const content = line.slice(start + 2, close).trim();
      if (!content || content.includes("\n")) return null;
      return { text: content, end: close + 2 };
    }
    return null;
  }

  for (const prefix of ["\\ce{", "\\pu{", "\\boxed{"]) {
    if (!line.startsWith(prefix, start)) continue;
    const prevChar = start > 0 ? line[start - 1] : undefined;
    if (!isBoundaryChar(prevChar)) return null;
    const close = findClosingBrace(line, start + prefix.length);
    if (close === -1) return null;
    const nextChar = close + 1 < line.length ? line[close + 1] : undefined;
    if (!isBoundaryChar(nextChar)) return null;
    const inner = line.slice(start + prefix.length, close).trim();
    if (!inner) return null;
    const text = prefix === "\\boxed{" ? `\\boxed{${inner}}` : inner;
    return { text, end: close + 1 };
  }

  return null;
}

function readBalancedParenUrl(
  line: string,
  parenStart: number,
): { url: string; end: number } | null {
  if (line[parenStart] !== "(") return null;
  let depth = 1;
  let i = parenStart + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\n" || /\s/.test(ch)) return null;
    if (ch === "\\" && i + 1 < line.length) {
      i += 2;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        const url = line.slice(parenStart + 1, i).trim();
        if (!url) return null;
        return { url, end: i + 1 };
      }
    }
    i += 1;
  }
  return null;
}

function findClosingBracket(line: string, start: number): number {
  let depth = 1;
  for (let i = start; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\n") return -1;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

type InlineScanCache = {
  lastBracketClose?: number;
  lastParenClose?: number;
};

function hasUnsafeUrlCharacters(url: string): boolean {
  return /[\s\u0000-\u001f\u007f\\]/.test(url);
}

/** 链接只允许绝对 http(s) 或站内根路径，拒绝协议相对 // 与反斜杠绕过。 */
export function isSafeLinkUrl(url: string): boolean {
  if (!url || hasUnsafeUrlCharacters(url)) return false;
  if (/^https?:\/\//i.test(url)) return true;
  return url.startsWith("/") && !url.startsWith("//");
}

/** 图片在链接规则之外额外允许 data:image/，其余协议一律拒绝。 */
export function isSafeImageUrl(url: string): boolean {
  if (!url || hasUnsafeUrlCharacters(url)) return false;
  if (/^(https?:\/\/|data:image\/)/i.test(url)) return true;
  return url.startsWith("/") && !url.startsWith("//");
}

function tryReadImageOrLink(
  line: string,
  start: number,
  depth: number,
  cache?: InlineScanCache,
): { span: InlineSpan; end: number } | null {
  const isImage = line[start] === "!" && line[start + 1] === "[";
  const bracketOpen = isImage ? start + 1 : line[start] === "[" ? start : -1;
  if (bracketOpen === -1 || isEscaped(line, start)) return null;

  if (cache) {
    if (cache.lastBracketClose === undefined) {
      cache.lastBracketClose = line.lastIndexOf("]");
    }
    // 标签必须在开括号之后才有关闭括号；最后一个 ] 已过去时后续开括号必然失败。
    if (bracketOpen >= cache.lastBracketClose) return null;
  }

  const bracketClose = findClosingBracket(line, bracketOpen + 1);
  if (bracketClose === -1 || line[bracketClose + 1] !== "(") return null;

  const parenStart = bracketClose + 1;
  if (cache) {
    if (cache.lastParenClose === undefined) {
      cache.lastParenClose = line.lastIndexOf(")");
    }
    if (parenStart >= cache.lastParenClose) return null;
  }

  const urlResult = readBalancedParenUrl(line, parenStart);
  if (!urlResult) return null;

  const label = line.slice(bracketOpen + 1, bracketClose);
  const { url, end } = urlResult;

  if (isImage) {
    if (!isSafeImageUrl(url)) return null;
    return { span: { type: "image", alt: label, url }, end };
  }

  if (!label || !isSafeLinkUrl(url)) return null;
  const children = depth < 4 ? parseInlineSpansInternal(label, depth + 1) : undefined;
  const hasNested =
    children !== undefined &&
    (children.length > 1 || (children.length === 1 && children[0].type !== "text"));
  return {
    span: hasNested
      ? { type: "link", text: label, url, children }
      : { type: "link", text: label, url },
    end,
  };
}

function tryReadDelimitedStyle(
  line: string,
  start: number,
  marker: "**" | "~~" | "*",
  type: "bold" | "strike" | "italic",
  depth: number,
): { span: InlineSpan; end: number } | null {
  if (!line.startsWith(marker, start) || isEscaped(line, start)) return null;
  const len = marker.length;

  if (marker === "*") {
    if (line[start + 1] === "*") return null;
    if (start > 0 && line[start - 1] === "*") return null;
    if (!line[start + 1] || /\s/.test(line[start + 1])) return null;
  }

  let search = start + len;
  while (search < line.length) {
    const close = line.indexOf(marker, search);
    if (close === -1) return null;
    if (isEscaped(line, close)) {
      search = close + len;
      continue;
    }

    const inner = line.slice(start + len, close);
    if (!inner || inner.includes("\n")) return null;

    if (marker === "*") {
      if (line[close + 1] === "*") {
        search = close + 2;
        continue;
      }
      if (/\s/.test(line[close - 1])) {
        // 关闭符前不能是空白。继续向后找会把相邻强调合并成跨整段的大斜体
        // （例如「使用 *号 …… *脚注*」），同时让扫描退化为二次复杂度。
        return null;
      }
    }

    // Handle ***bold italic*** cleanly by advancing closing ** to the end of *** run
    if (marker === "**" && line[close + 2] === "*" && line[start + 2] === "*") {
      const adjustedClose = close + 1;
      const adjustedInner = line.slice(start + 2, adjustedClose);
      const children = depth < 4 ? parseInlineSpansInternal(adjustedInner, depth + 1) : undefined;
      const hasNested =
        children !== undefined &&
        (children.length > 1 || (children.length === 1 && children[0].type !== "text"));
      return {
        span: hasNested
          ? { type, text: adjustedInner, children }
          : { type, text: adjustedInner },
        end: adjustedClose + 2,
      };
    }

    const children = depth < 4 ? parseInlineSpansInternal(inner, depth + 1) : undefined;
    const hasNested =
      children !== undefined &&
      (children.length > 1 || (children.length === 1 && children[0].type !== "text"));
    return {
      span: hasNested ? { type, text: inner, children } : { type, text: inner },
      end: close + len,
    };
  }

  return null;
}

function tryReadAutolink(
  line: string,
  start: number,
): { span: InlineSpan; end: number } | null {
  if (!line.startsWith("https://", start) && !line.startsWith("http://", start)) {
    return null;
  }
  const prevChar = start > 0 ? line[start - 1] : undefined;
  if (prevChar && /[A-Za-z0-9_=(]/.test(prevChar)) {
    return null;
  }

  let end = start;
  while (
    end < line.length &&
    !/[\s<>"'`\u3000-\u303f\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\uff00-\uffef]/.test(
      line[end],
    )
  ) {
    end += 1;
  }

  let url = line.slice(start, end);
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === ")") {
      const openCount = (url.match(/\(/g) ?? []).length;
      const closeCount = (url.match(/\)/g) ?? []).length;
      if (closeCount > openCount) {
        url = url.slice(0, -1);
        end -= 1;
        continue;
      }
      break;
    }
    if (TRAILING_URL_PUNCTUATION.has(last)) {
      url = url.slice(0, -1);
      end -= 1;
      continue;
    }
    break;
  }

  if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) {
    return null;
  }

  return { span: { type: "link", text: url, url }, end };
}

function pushTextSpan(spans: InlineSpan[], value: string) {
  if (!value) return;
  const last = spans[spans.length - 1];
  if (last && last.type === "text") {
    last.text += value;
  } else {
    spans.push({ type: "text", text: value });
  }
}

function parseInlineSpansInternal(line: string, depth: number): InlineSpan[] {
  if (!line) return [{ type: "text", text: "" }];

  const spans: InlineSpan[] = [];
  const scanCache: InlineScanCache = {};
  let cursor = 0;

  while (cursor < line.length) {
    const ch = line[cursor];

    if (ch === "`") {
      const code = tryReadBacktickCode(line, cursor);
      if (code) {
        spans.push({ type: "code", text: code.text });
        cursor = code.end;
        continue;
      }
    }

    if (ch === "\\") {
      const math = tryReadBackslashMath(line, cursor);
      if (math) {
        spans.push({ type: "math", text: math.text });
        cursor = math.end;
        continue;
      }
      const next = line[cursor + 1];
      if (next && ESCAPABLE_INLINE_CHARS.has(next)) {
        pushTextSpan(spans, next);
        cursor += 2;
        continue;
      }
    }

    if (ch === "$") {
      const math = tryReadDollarMath(line, cursor);
      if (math) {
        spans.push({ type: "math", text: math.text });
        cursor = math.end;
        continue;
      }
    }

    if (ch === "!" || ch === "[") {
      const mediaOrLink = tryReadImageOrLink(line, cursor, depth, scanCache);
      if (mediaOrLink) {
        spans.push(mediaOrLink.span);
        cursor = mediaOrLink.end;
        continue;
      }
    }

    if (ch === "*" && line[cursor + 1] === "*") {
      const bold = tryReadDelimitedStyle(line, cursor, "**", "bold", depth);
      if (bold) {
        spans.push(bold.span);
        cursor = bold.end;
        continue;
      }
    }

    if (ch === "~" && line[cursor + 1] === "~") {
      const strike = tryReadDelimitedStyle(line, cursor, "~~", "strike", depth);
      if (strike) {
        spans.push(strike.span);
        cursor = strike.end;
        continue;
      }
    }

    if (ch === "*") {
      const italic = tryReadDelimitedStyle(line, cursor, "*", "italic", depth);
      if (italic) {
        spans.push(italic.span);
        cursor = italic.end;
        continue;
      }
    }

    if (ch === "h" && (line.startsWith("https://", cursor) || line.startsWith("http://", cursor))) {
      const autolink = tryReadAutolink(line, cursor);
      if (autolink) {
        spans.push(autolink.span);
        cursor = autolink.end;
        continue;
      }
    }

    pushTextSpan(spans, ch);
    cursor += 1;
  }

  return spans.length > 0 ? spans : [{ type: "text", text: line }];
}

export function parseInlineSpans(line: string): InlineSpan[] {
  return parseInlineSpansInternal(line, 0);
}

export function splitTableRow(rowLine: string): string[] {
  let trimmed = rowLine.trim();
  if (trimmed.startsWith("|")) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith("|") && !isEscaped(trimmed, trimmed.length - 1)) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i];

    // Skip pipes inside inline backtick code spans
    if (ch === "`") {
      const code = tryReadBacktickCode(trimmed, i);
      if (code) {
        current += trimmed.slice(i, code.end);
        i = code.end;
        continue;
      }
    }

    // Escaped pipe \| becomes literal |
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }

    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  cells.push(current.trim());
  return cells;
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = splitTableRow(trimmed);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const current = lines[index].trim();
  if (!current.includes("|")) return false;
  return isTableSeparator(lines[index + 1]);
}

function parseFenceOpen(line: string): { fenceChar: string; fenceLen: number; language: string } | null {
  const match = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1];
  const fenceChar = fence[0];
  const info = match[2] ?? "";
  // CommonMark: info string for backtick fences cannot contain backticks
  if (fenceChar === "`" && info.includes("`")) {
    return null;
  }
  const trimmedInfo = info.trim();
  const braceLanguage = /^\{\s*\.?([A-Za-z][A-Za-z0-9_+#-]*)[^}]*\}/.exec(trimmedInfo);
  const language = braceLanguage
    ? braceLanguage[1]
    : trimmedInfo.split(/[\s{]+/)[0] ?? "";
  return { fenceChar, fenceLen: fence.length, language };
}

function isFenceClose(line: string, fenceChar: string, minLen: number): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith(fenceChar.repeat(minLen))) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
}

function isDividerLine(trimmed: string): boolean {
  return /^(-{3,}|\*{3,}|_{3,})$/.test(trimmed) || /^(-\s){2,}-$/.test(trimmed);
}

type ParsedListLine = {
  indent: number;
  ordered: boolean;
  marker: string;
  checked?: boolean;
  content: string;
};

function parseListLine(line: string): ParsedListLine | null {
  const expanded = line.replace(/\t/g, "  ");
  const match = /^([ ]*)(?:([-*•])|(\d+[.)]))\s+(.*)$/.exec(expanded);
  if (!match) return null;

  const spaces = match[1].length;
  const indent = Math.floor(spaces / 2);
  const ordered = Boolean(match[3]);
  const marker = ordered ? match[3] : "•";
  let rest = match[4];
  let checked: boolean | undefined;

  const taskMatch = /^\[([ xX])\](?:\s+(.*))?$/.exec(rest);
  if (taskMatch) {
    checked = taskMatch[1].toLowerCase() === "x";
    rest = taskMatch[2] ?? "";
  }

  return { indent, ordered, marker, checked, content: rest };
}

function findUnescapedDelimiterOutsideCode(
  line: string,
  delimiter: string,
  fromIndex: number,
): number {
  let i = fromIndex;
  while (i < line.length) {
    if (line[i] === "`") {
      const code = tryReadBacktickCode(line, i);
      if (code) {
        i = code.end;
        continue;
      }
    }
    if (line.startsWith(delimiter, i) && !isEscaped(line, i)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function splitEmbeddedDisplayMath(paragraphText: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let cursor = 0;

  while (cursor < paragraphText.length) {
    // Find earliest display math token outside inline code
    let bestStart = -1;
    let bestEnd = -1;
    let bestLatex = "";

    let i = cursor;
    while (i < paragraphText.length) {
      if (paragraphText[i] === "`") {
        const code = tryReadBacktickCode(paragraphText, i);
        if (code) {
          i = code.end;
          continue;
        }
      }

      if (paragraphText.startsWith("$$", i) && !isEscaped(paragraphText, i)) {
        const prevChar = i > 0 ? paragraphText[i - 1] : undefined;
        if (isBoundaryChar(prevChar)) {
          const close = findUnescapedDelimiterOutsideCode(paragraphText, "$$", i + 2);
          if (close !== -1) {
            const nextChar = close + 2 < paragraphText.length ? paragraphText[close + 2] : undefined;
            const latex = paragraphText.slice(i + 2, close).trim();
            if (isBoundaryChar(nextChar) && latex) {
              bestStart = i;
              bestEnd = close + 2;
              bestLatex = latex;
              break;
            }
          }
        }
      }

      if (paragraphText.startsWith("\\[", i) && !isEscaped(paragraphText, i)) {
        const close = findUnescapedDelimiterOutsideCode(paragraphText, "\\]", i + 2);
        if (close !== -1) {
          const latex = paragraphText.slice(i + 2, close).trim();
          if (latex) {
            bestStart = i;
            bestEnd = close + 2;
            bestLatex = latex;
            break;
          }
        }
      }

      if (paragraphText[i] === "\\" && paragraphText.startsWith("\\begin{", i)) {
        const envMatch = BEGIN_ENV_RE.exec(paragraphText.slice(i));
        if (envMatch) {
          const endTag = `\\end{${envMatch[1]}}`;
          const endIdx = paragraphText.indexOf(endTag, i + envMatch[0].length);
          if (endIdx !== -1) {
            bestStart = i;
            bestEnd = endIdx + endTag.length;
            bestLatex = paragraphText.slice(bestStart, bestEnd).trim();
            break;
          }
        }
      }

      i += 1;
    }

    if (bestStart === -1) {
      break;
    }

    const beforeRaw = paragraphText.slice(cursor, bestStart);
    const before = cursor === 0 ? beforeRaw.replace(/[ \t]+$/g, "") : beforeRaw.trim();
    if (before.trim()) {
      blocks.push({ type: "paragraph", spans: parseInlineSpans(before) });
    }
    blocks.push({ type: "math", latex: bestLatex });
    cursor = bestEnd;
  }

  if (cursor === 0) {
    // 没有内嵌公式时保留段落原有缩进与空白，避免与旧渲染行为退化。
    return [{ type: "paragraph", spans: parseInlineSpans(paragraphText) }];
  }

  const remaining = paragraphText.slice(cursor).trim();
  if (remaining) {
    blocks.push({ type: "paragraph", spans: parseInlineSpans(remaining) });
  }

  return blocks;
}

function isBlockMathStart(trimmed: string): boolean {
  return trimmed.startsWith("$$") || trimmed.startsWith("\\[") || BEGIN_ENV_RE.test(trimmed);
}

export function parseMarkdownBlocks(rawText: string): MarkdownBlock[] {
  const normalized = rawText.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();

    if (!trimmed) {
      index += 1;
      continue;
    }

    // Fenced code block (``` or ~~~, >=3 chars, supports nested fences & unclosed streaming)
    const fence = parseFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !isFenceClose(lines[index], fence.fenceChar, fence.fenceLen)) {
        codeLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ type: "code", language: fence.language, code: codeLines.join("\n") });
      continue;
    }

    // Display math block: $$...$$ or \[...\] (supports same-line trailing prose & multiline)
    const mathEnd = trimmed.startsWith("$$") ? "$$" : trimmed.startsWith("\\[") ? "\\]" : null;
    if (mathEnd) {
      const openingRest = trimmed.slice(2);
      const sameLineClose = findUnescapedDelimiterOutsideCode(openingRest, mathEnd, 0);
      if (sameLineClose !== -1) {
        const latex = openingRest.slice(0, sameLineClose).trim();
        if (latex) {
          blocks.push({ type: "math", latex });
        }
        const trailing = openingRest.slice(sameLineClose + 2).trim();
        if (trailing) {
          lines[index] = trailing;
        } else {
          index += 1;
        }
        continue;
      }

      const mathLines = [openingRest];
      index += 1;
      let trailingAfterClose = "";
      while (index < lines.length) {
        const closePos = findUnescapedDelimiterOutsideCode(lines[index], mathEnd, 0);
        if (closePos !== -1) {
          mathLines.push(lines[index].slice(0, closePos));
          trailingAfterClose = lines[index].slice(closePos + 2).trim();
          break;
        }
        mathLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) {
        if (trailingAfterClose) {
          lines[index] = trailingAfterClose;
        } else {
          index += 1;
        }
      }
      const latex = mathLines.join("\n").trim();
      if (latex) {
        blocks.push({ type: "math", latex });
      }
      continue;
    }

    // LaTeX \begin{align/equation/cases/matrix}...\end{...}
    const envMatch = BEGIN_ENV_RE.exec(trimmed);
    if (envMatch) {
      const envName = envMatch[1];
      const endTag = `\\end{${envName}}`;
      const sameLineEnd = trimmed.indexOf(endTag, envMatch[0].length);
      if (sameLineEnd !== -1) {
        const endExclusive = sameLineEnd + endTag.length;
        const latex = trimmed.slice(0, endExclusive).trim();
        blocks.push({ type: "math", latex });
        const trailing = trimmed.slice(endExclusive).trim();
        if (trailing) {
          lines[index] = trailing;
        } else {
          index += 1;
        }
        continue;
      }

      const envLines = [trimmed];
      index += 1;
      let trailingAfterClose = "";
      while (index < lines.length) {
        const closePos = lines[index].indexOf(endTag);
        if (closePos !== -1) {
          const endExclusive = closePos + endTag.length;
          envLines.push(lines[index].slice(0, endExclusive));
          trailingAfterClose = lines[index].slice(endExclusive).trim();
          break;
        }
        envLines.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) {
        if (trailingAfterClose) {
          lines[index] = trailingAfterClose;
        } else {
          index += 1;
        }
      }
      blocks.push({ type: "math", latex: envLines.join("\n").trim() });
      continue;
    }

    // Horizontal rule
    if (isDividerLine(trimmed)) {
      blocks.push({ type: "divider" });
      index += 1;
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({ type: "heading", level, spans: parseInlineSpans(headingMatch[2]) });
      index += 1;
      continue;
    }

    // Markdown table
    if (isTableStart(lines, index)) {
      const headers = splitTableRow(trimmed);
      index += 2;
      const rows: string[][] = [];
      while (
        index < lines.length &&
        lines[index].trim().includes("|") &&
        !parseFenceOpen(lines[index]) &&
        !isBlockMathStart(lines[index].trim())
      ) {
        rows.push(splitTableRow(lines[index]));
        index += 1;
      }
      blocks.push({ type: "table", headers, rows });
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: InlineSpan[][] = [];
      while (index < lines.length && lines[index].trim().startsWith(">")) {
        const content = lines[index].trim().replace(/^>\s?/, "");
        quoteLines.push(parseInlineSpans(content));
        index += 1;
      }
      blocks.push({ type: "blockquote", lines: quoteLines });
      continue;
    }

    // Unordered / Ordered / Nested / Task list
    const firstList = parseListLine(line);
    if (firstList) {
      const ordered = firstList.ordered;
      const items: InlineSpan[][] = [];
      const listItems: MarkdownListItem[] = [];

      while (index < lines.length) {
        const parsed = parseListLine(lines[index]);
        if (!parsed) break;
        if (parsed.indent === 0 && parsed.ordered !== ordered) break;

        const spans = parseInlineSpans(parsed.content);
        items.push(spans);
        listItems.push({
          spans,
          indent: parsed.indent,
          ordered: parsed.ordered,
          marker: parsed.marker,
          ...(parsed.checked !== undefined ? { checked: parsed.checked } : {}),
        });
        index += 1;
      }

      blocks.push({ type: "list", ordered, items, listItems });
      continue;
    }

    // Paragraph (collect consecutive non-special lines; break cleanly for tables, fences, math, etc.)
    const paraLines: string[] = [line];
    index += 1;
    while (index < lines.length) {
      const nextLine = lines[index];
      const nextTrim = nextLine.trim();
      if (
        !nextTrim ||
        parseFenceOpen(nextLine) !== null ||
        isBlockMathStart(nextTrim) ||
        isDividerLine(nextTrim) ||
        /^(#{1,6})\s+/.test(nextTrim) ||
        isTableStart(lines, index) ||
        nextTrim.startsWith(">") ||
        parseListLine(nextLine) !== null
      ) {
        break;
      }
      paraLines.push(nextLine);
      index += 1;
    }

    const joined = paraLines.join("\n");
    blocks.push(...splitEmbeddedDisplayMath(joined));
  }

  return blocks;
}

export type CodeTokenKind = "plain" | "comment" | "string" | "keyword" | "number";

export type CodeToken = {
  kind: CodeTokenKind;
  text: string;
};

const CODE_KEYWORDS = new Set([
  "abstract",
  "and",
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "delete",
  "do",
  "elif",
  "else",
  "enum",
  "except",
  "export",
  "extends",
  "false",
  "False",
  "finally",
  "fn",
  "for",
  "from",
  "func",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "interface",
  "is",
  "lambda",
  "let",
  "match",
  "mut",
  "new",
  "nil",
  "none",
  "None",
  "not",
  "null",
  "or",
  "package",
  "pass",
  "print",
  "private",
  "pub",
  "public",
  "raise",
  "readonly",
  "return",
  "SELECT",
  "FROM",
  "WHERE",
  "INSERT",
  "UPDATE",
  "DELETE",
  "JOIN",
  "self",
  "static",
  "struct",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "True",
  "try",
  "type",
  "typeof",
  "undefined",
  "use",
  "val",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

// 只有这些语言把 # / -- 当行注释，避免 CSS 颜色、Rust 属性、JS 私有字段被误判。
const HASH_COMMENT_LANGUAGES = new Set([
  "python",
  "py",
  "sh",
  "bash",
  "shell",
  "zsh",
  "ksh",
  "fish",
  "yaml",
  "yml",
  "ruby",
  "rb",
  "perl",
  "pl",
  "r",
  "toml",
  "ini",
  "conf",
  "dotenv",
  "properties",
  "makefile",
  "dockerfile",
  "ps1",
  "powershell",
  "elixir",
  "exs",
  "julia",
  "jl",
  "awk",
  "nix",
]);

const DASH_COMMENT_LANGUAGES = new Set([
  "sql",
  "mysql",
  "postgres",
  "postgresql",
  "sqlite",
  "plsql",
  "tsql",
  "lua",
  "haskell",
  "hs",
  "ada",
  "vhdl",
]);

const CODE_LEXEME_SOURCE = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\x60(?:\\.|[^\x60\\\n])*\x60|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b`;

const CODE_TOKEN_PATTERN_CACHE = new Map<string, RegExp>();

function normalizeCodeLanguage(language: string): string {
  return language.trim().toLowerCase().split(/[\s{]+/)[0] ?? "";
}

function buildCodeTokenPattern(language: string): RegExp {
  const cached = CODE_TOKEN_PATTERN_CACHE.get(language);
  if (cached) return cached;

  const commentParts = [String.raw`\/\*[\s\S]*?\*\/`, String.raw`\/\/[^\n]*`];
  if (HASH_COMMENT_LANGUAGES.has(language)) commentParts.push(String.raw`#[^\n]*`);
  if (DASH_COMMENT_LANGUAGES.has(language)) commentParts.push(String.raw`--[^\n]*`);

  const pattern = new RegExp(`(${commentParts.join("|")}|${CODE_LEXEME_SOURCE})`, "g");
  CODE_TOKEN_PATTERN_CACHE.set(language, pattern);
  return pattern;
}

/**
 * 轻量代码着色：仅区分注释、字符串、数字与关键字。
 * 注释前缀按语言选择，未知语言按 C 系处理，避免把 # / -- 误判为注释。
 */
export function tokenizeCode(code: string, language = ""): CodeToken[] {
  if (!code) return [];
  if (code.length > 15000) {
    return [{ kind: "plain", text: code }];
  }

  const tokens: CodeToken[] = [];
  const pattern = buildCodeTokenPattern(normalizeCodeLanguage(language));

  let cursor = 0;
  for (const match of code.matchAll(pattern)) {
    const tokenText = match[0];
    const start = match.index ?? 0;
    if (start > cursor) {
      tokens.push({ kind: "plain", text: code.slice(cursor, start) });
    }

    let kind: CodeTokenKind = "plain";
    if (
      tokenText.startsWith("//") ||
      tokenText.startsWith("/*") ||
      tokenText.startsWith("#") ||
      tokenText.startsWith("--")
    ) {
      kind = "comment";
    } else if (
      tokenText.startsWith('"') ||
      tokenText.startsWith("'") ||
      tokenText.startsWith("`")
    ) {
      kind = "string";
    } else if (/^\d/.test(tokenText)) {
      kind = "number";
    } else if (CODE_KEYWORDS.has(tokenText)) {
      kind = "keyword";
    }

    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += tokenText;
    } else {
      tokens.push({ kind, text: tokenText });
    }
    cursor = start + tokenText.length;
  }

  if (cursor < code.length) {
    const tail = code.slice(cursor);
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === "plain") {
      prev.text += tail;
    } else {
      tokens.push({ kind: "plain", text: tail });
    }
  }

  return tokens;
}
