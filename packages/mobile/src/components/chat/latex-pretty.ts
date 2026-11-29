const GREEK_AND_SYMBOLS: Record<string, string> = {
  // Lowercase Greek
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  varpi: "ϖ",
  rho: "ρ",
  varrho: "ϱ",
  sigma: "σ",
  varsigma: "ς",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",

  // Uppercase Greek
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",

  // Operators & Big Operators
  sum: "∑",
  prod: "∏",
  coprod: "∐",
  int: "∫",
  iint: "∬",
  iiint: "∭",
  oint: "∮",
  partial: "∂",
  nabla: "∇",
  infty: "∞",
  pm: "±",
  mp: "∓",
  times: "×",
  div: "÷",
  cdot: "·",
  cdots: "⋯",
  ldots: "…",
  dots: "…",
  vdots: "⋮",
  ddots: "⋱",
  circ: "∘",
  bullet: "•",
  star: "★",
  ast: "∗",
  oplus: "⊕",
  otimes: "⊗",
  dagger: "†",
  ddagger: "‡",
  prime: "′",

  // Relations
  leq: "≤",
  le: "≤",
  geq: "≥",
  ge: "≥",
  neq: "≠",
  ne: "≠",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  simeq: "≃",
  cong: "≅",
  propto: "∝",
  ll: "≪",
  gg: "≫",
  prec: "≺",
  succ: "≻",
  perp: "⊥",
  parallel: "∥",
  mid: "|",

  // Arrows
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  gets: "←",
  leftrightarrow: "↔",
  longrightarrow: "⟶",
  longleftarrow: "⟵",
  Rightarrow: "⇒",
  implies: "⇒",
  Leftarrow: "⇐",
  Leftrightarrow: "⇔",
  iff: "⇔",
  mapsto: "↦",
  uparrow: "↑",
  downarrow: "↓",

  // Sets & Logic
  in: "∈",
  notin: "∉",
  ni: "∋",
  subset: "⊂",
  subseteq: "⊆",
  supset: "⊃",
  supseteq: "⊇",
  cup: "∪",
  cap: "∩",
  bigcup: "⋃",
  bigcap: "⋂",
  setminus: "∖",
  emptyset: "∅",
  varnothing: "∅",
  forall: "∀",
  exists: "∃",
  nexists: "∄",
  neg: "¬",
  lnot: "¬",
  land: "∧",
  wedge: "∧",
  lor: "∨",
  vee: "∨",
  therefore: "∴",
  because: "∵",
  top: "⊤",
  bot: "⊥",

  // Geometry & Delimiters
  angle: "∠",
  triangle: "△",
  square: "□",
  degree: "°",
  langle: "⟨",
  rangle: "⟩",
  lceil: "⌈",
  rceil: "⌉",
  lfloor: "⌊",
  rfloor: "⌋",
  lvert: "|",
  rvert: "|",
  lVert: "‖",
  rVert: "‖",
  ell: "ℓ",
  hbar: "ℏ",
  Re: "ℜ",
  Im: "ℑ",
  aleph: "ℵ",
};

const BLACKBOARD_BOLD: Record<string, string> = {
  R: "ℝ",
  N: "ℕ",
  Z: "ℤ",
  Q: "ℚ",
  C: "ℂ",
  E: "𝔼",
  P: "ℙ",
  H: "ℍ",
};

const SUPERSCRIPT_MAP: Record<string, string> = {
  "0": "⁰",
  "1": "¹",
  "2": "²",
  "3": "³",
  "4": "⁴",
  "5": "⁵",
  "6": "⁶",
  "7": "⁷",
  "8": "⁸",
  "9": "⁹",
  "+": "⁺",
  "-": "⁻",
  "=": "⁼",
  "(": "⁽",
  ")": "⁾",
  a: "ᵃ",
  b: "ᵇ",
  c: "ᶜ",
  d: "ᵈ",
  e: "ᵉ",
  f: "ᶠ",
  g: "ᵍ",
  h: "ʰ",
  i: "ⁱ",
  j: "ʲ",
  k: "ᵏ",
  l: "ˡ",
  m: "ᵐ",
  n: "ⁿ",
  o: "ᵒ",
  p: "ᵖ",
  r: "ʳ",
  s: "ˢ",
  t: "ᵗ",
  u: "ᵘ",
  v: "ᵛ",
  w: "ʷ",
  x: "ˣ",
  y: "ʸ",
  z: "ᶻ",
  T: "ᵀ",
  "*": "⁎",
  "′": "′",
};

const SUBSCRIPT_MAP: Record<string, string> = {
  "0": "₀",
  "1": "₁",
  "2": "₂",
  "3": "₃",
  "4": "₄",
  "5": "₅",
  "6": "₆",
  "7": "₇",
  "8": "₈",
  "9": "₉",
  "+": "₊",
  "-": "₋",
  "=": "₌",
  "(": "₍",
  ")": "₎",
  a: "ₐ",
  e: "ₑ",
  h: "ₕ",
  i: "ᵢ",
  j: "ⱼ",
  k: "ₖ",
  l: "ₗ",
  m: "ₘ",
  n: "ₙ",
  o: "ₒ",
  p: "ₚ",
  r: "ᵣ",
  s: "ₛ",
  t: "ₜ",
  u: "ᵤ",
  v: "ᵥ",
  x: "ₓ",
};

const UNWRAP_COMMANDS = new Set([
  "mathrm",
  "mathcal",
  "mathbf",
  "mathit",
  "mathsf",
  "mathtt",
  "mathscr",
  "mathfrak",
  "boldsymbol",
  "bm",
  "pmb",
  "substack",
  "displaystyle",
  "textstyle",
  "scriptstyle",
  "scriptscriptstyle",
]);

const STRIP_MODIFIERS = new Set([
  "left",
  "right",
  "big",
  "Big",
  "bigg",
  "Bigg",
  "bigl",
  "bigr",
  "Bigl",
  "Bigr",
  "biggl",
  "biggr",
  "Biggl",
  "Biggr",
  "bigm",
  "Bigm",
  "middle",
  "displaystyle",
  "textstyle",
  "scriptstyle",
  "scriptscriptstyle",
  "limits",
  "nolimits",
  "nonumber",
  "notag",
]);

const NAMED_FUNCTIONS = new Set([
  "sin",
  "cos",
  "tan",
  "cot",
  "sec",
  "csc",
  "arcsin",
  "arccos",
  "arctan",
  "sinh",
  "cosh",
  "tanh",
  "coth",
  "log",
  "ln",
  "lg",
  "exp",
  "lim",
  "limsup",
  "liminf",
  "sup",
  "inf",
  "max",
  "min",
  "argmax",
  "argmin",
  "arg",
  "det",
  "dim",
  "ker",
  "deg",
  "gcd",
  "lcm",
  "Pr",
  "mod",
  "bmod",
  "pmod",
]);

const ACCENT_COMBINING: Record<string, string> = {
  hat: "\u0302",
  widehat: "\u0302",
  bar: "\u0304",
  overline: "\u0304",
  vec: "\u20d7",
  tilde: "\u0303",
  widetilde: "\u0303",
  dot: "\u0307",
  ddot: "\u0308",
};

function skipSpaces(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) {
    i += 1;
  }
  return i;
}

function readBraced(src: string, idx: number): { content: string; nextIndex: number } | null {
  const start = skipSpaces(src, idx);
  if (start >= src.length || src[start] !== "{") {
    return null;
  }
  let depth = 1;
  let i = start + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    i += 1;
  }
  if (depth === 0) {
    return { content: src.slice(start + 1, i - 1), nextIndex: i };
  }
  return { content: src.slice(start + 1), nextIndex: src.length };
}

function readBracketed(src: string, idx: number): { content: string; nextIndex: number } | null {
  const start = skipSpaces(src, idx);
  if (start >= src.length || src[start] !== "[") {
    return null;
  }
  let depth = 1;
  let i = start + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") depth -= 1;
    i += 1;
  }
  if (depth === 0) {
    return { content: src.slice(start + 1, i - 1), nextIndex: i };
  }
  return { content: src.slice(start + 1), nextIndex: src.length };
}

function readArgument(src: string, idx: number): { content: string; nextIndex: number } {
  const braced = readBraced(src, idx);
  if (braced) return braced;
  const start = skipSpaces(src, idx);
  if (start >= src.length) {
    return { content: "", nextIndex: start };
  }
  if (src[start] === "\\") {
    const match = /^\\[A-Za-z]+/.exec(src.slice(start));
    if (match) {
      return { content: match[0], nextIndex: start + match[0].length };
    }
    return { content: src.slice(start, start + 2), nextIndex: start + 2 };
  }
  return { content: src[start], nextIndex: start + 1 };
}

function toUnicodeScript(value: string, map: Record<string, string>): string | null {
  const compact = value.replace(/\s+/g, "");
  if (!compact) return "";
  let out = "";
  for (const ch of compact) {
    const mapped = map[ch];
    if (!mapped) return null;
    out += mapped;
  }
  return out;
}

const SCRIPT_CHARS_RE =
  /[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵀ⁎′₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ]/g;

function needsFractionParens(term: string, isDenominator = false): boolean {
  const trimmed = term.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("(") && trimmed.endsWith(")")) return false;
  if (/[\s+\-=<>*/]/.test(trimmed)) return true;
  if (isDenominator) {
    const base = trimmed.replace(SCRIPT_CHARS_RE, "");
    if (base.length > 1 && !/^\d+$/.test(base)) {
      return true;
    }
  }
  return false;
}

function formatFraction(numRaw: string, denRaw: string, depth: number): string {
  const num = convertLatex(numRaw, depth + 1).trim();
  const den = convertLatex(denRaw, depth + 1).trim();
  if (!num && !den) return "";
  const left = needsFractionParens(num, false) ? `(${num})` : num;
  const right = needsFractionParens(den, true) ? `(${den})` : den;
  return `${left}/${right}`;
}

type EnvironmentFrame = {
  left: [string, string, string];
  right: [string, string, string];
  single?: [string, string];
};

// 上/中/下三段括号字形；只对多行环境使用中段，单行保持普通圆括号等写法。
const ENVIRONMENT_FRAMES: Record<string, EnvironmentFrame> = {
  cases: { left: ["⎧", "⎨", "⎩"], right: ["", "", ""] },
  pmatrix: {
    left: ["⎛", "⎜", "⎝"],
    right: ["⎞", "⎟", "⎠"],
    single: ["(", ")"],
  },
  bmatrix: {
    left: ["⎡", "⎢", "⎣"],
    right: ["⎤", "⎥", "⎦"],
    single: ["[", "]"],
  },
  vmatrix: {
    left: ["│", "│", "│"],
    right: ["│", "│", "│"],
    single: ["|", "|"],
  },
};

function frameEnvironmentRows(rows: string[], frame: EnvironmentFrame): string {
  if (rows.length === 0) return "";
  if (rows.length === 1) {
    const [left, right] = frame.single ?? [frame.left[0], frame.right[0]];
    const body = `${left} ${rows[0]}`;
    return right ? `${body} ${right}` : body;
  }
  return rows
    .map((row, index) => {
      const slot = index === 0 ? 0 : index === rows.length - 1 ? 2 : 1;
      const body = `${frame.left[slot]} ${row}`;
      return frame.right[slot] ? `${body} ${frame.right[slot]}` : body;
    })
    .join("\n");
}

function formatEnvironment(envName: string, bodyRaw: string, depth: number): string {
  const normalizedName = envName.replace(/\*$/, "");
  const rows = bodyRaw
    .split(/\\\\(?:\[[^\]]*\])?/)
    .map((row) => row.trim())
    .filter((row) => row.length > 0);

  const formattedRows = rows.map((row) => {
    const cols = row.split("&").map((col) => convertLatex(col, depth + 1).trim());
    if (normalizedName === "cases") {
      if (cols.length >= 2) {
        return `${cols[0]},  ${cols.slice(1).join("  ")}`;
      }
      return cols.join("  ");
    }
    if (normalizedName === "align" || normalizedName === "aligned" || normalizedName === "gather") {
      return cols.join(" ").replace(/\s+([=<>≤≥≠≈])\s*/g, " $1 ");
    }
    return cols.join("  ");
  });

  const frame = ENVIRONMENT_FRAMES[normalizedName];
  if (frame) {
    return frameEnvironmentRows(formattedRows, frame);
  }
  return formattedRows.join("\n");
}

const TEXT_MODE_COMMANDS = new Set([
  "text",
  "textrm",
  "textsf",
  "texttt",
  "textit",
  "textbf",
  "mbox",
  "operatorname",
]);

const TEXT_MODE_ESCAPES: Record<string, string> = {
  "\\": " ",
  "{": "{",
  "}": "}",
  "%": "%",
  "&": "&",
  "$": "$",
  "#": "#",
  "_": "_",
  "~": "~",
  ",": " ",
  ":": " ",
  ";": " ",
  "!": "",
  " ": " ",
};

/** 文本模式参数按字面保留，避免把 \text{user_id} 里的下划线转成下标。 */
function convertTextMode(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i += 1) {
    const char = input[i];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = input[i + 1];
    if (!next) break;
    if (next in TEXT_MODE_ESCAPES) {
      out += TEXT_MODE_ESCAPES[next];
      i += 1;
      continue;
    }
    const cmd = /^[A-Za-z]+/.exec(input.slice(i + 1))?.[0];
    if (cmd) {
      out += cmd;
      i += cmd.length;
      continue;
    }
    out += next;
    i += 1;
  }
  return out;
}

function convertLatex(input: string, depth = 0): string {
  if (!input || depth > 12) return input;

  let out = "";
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    // Environment \begin{...}...\end{...}
    if (ch === "\\" && input.startsWith("\\begin{", i)) {
      const beginMatch = /^\\begin\{([A-Za-z0-9*]+)\}/.exec(input.slice(i));
      if (beginMatch) {
        const envName = beginMatch[1];
        const bodyStart = i + beginMatch[0].length;
        const endTag = `\\end{${envName}}`;
        const endIdx = input.indexOf(endTag, bodyStart);
        if (endIdx !== -1) {
          const body = input.slice(bodyStart, endIdx);
          if (out && !out.endsWith("\n")) out += "\n";
          out += formatEnvironment(envName, body, depth + 1);
          i = endIdx + endTag.length;
          continue;
        }
        // Unclosed environment (streaming)
        const body = input.slice(bodyStart);
        if (out && !out.endsWith("\n")) out += "\n";
        out += formatEnvironment(envName, body, depth + 1);
        break;
      }
    }

    // LaTeX line break \\
    if (ch === "\\" && input[i + 1] === "\\") {
      const optMatch = /^\\\\(?:\[[^\]]*\])?/.exec(input.slice(i));
      out += "\n";
      i += optMatch ? optMatch[0].length : 2;
      continue;
    }

    // Superscript ^
    if (ch === "^") {
      const arg = readArgument(input, i + 1);
      const converted = convertLatex(arg.content, depth + 1).trim();
      const sup = toUnicodeScript(converted, SUPERSCRIPT_MAP);
      if (sup !== null) {
        out += sup;
      } else if (converted.length <= 1) {
        out += `^${converted}`;
      } else {
        out += `^(${converted})`;
      }
      i = arg.nextIndex;
      continue;
    }

    // Subscript _
    if (ch === "_") {
      const arg = readArgument(input, i + 1);
      const converted = convertLatex(arg.content, depth + 1).trim();
      const sub = toUnicodeScript(converted, SUBSCRIPT_MAP);
      if (sub !== null) {
        out += sub;
      } else if (converted.length <= 1) {
        out += `_${converted}`;
      } else {
        out += `_(${converted})`;
      }
      i = arg.nextIndex;
      continue;
    }

    // Escaped single symbol or spacing
    if (ch === "\\") {
      const next = input[i + 1];
      if (!next) {
        i += 1;
        continue;
      }

      if (next === "{" || next === "}" || next === "%" || next === "&" || next === "$" || next === "#" || next === "_") {
        out += next;
        i += 2;
        continue;
      }
      if (next === "|") {
        out += "‖";
        i += 2;
        continue;
      }
      if (next === "," || next === ":" || next === ";" || next === " ") {
        out += " ";
        i += 2;
        continue;
      }
      if (next === "!") {
        i += 2;
        continue;
      }

      const cmdMatch = /^\\([A-Za-z]+)/.exec(input.slice(i));
      if (cmdMatch) {
        const cmd = cmdMatch[1];
        const afterCmd = i + cmdMatch[0].length;

        if (cmd === "quad") {
          out += "  ";
          i = afterCmd;
          continue;
        }
        if (cmd === "qquad") {
          out += "    ";
          i = afterCmd;
          continue;
        }

        if (TEXT_MODE_COMMANDS.has(cmd)) {
          // \operatorname*{...} 的星号只是排版限定，不是参数内容。
          const argStart = input[afterCmd] === "*" ? afterCmd + 1 : afterCmd;
          const braced = readBraced(input, argStart);
          if (braced) {
            out += convertTextMode(braced.content);
            i = braced.nextIndex;
            continue;
          }
          i = argStart;
          continue;
        }

        if (STRIP_MODIFIERS.has(cmd)) {
          // Handle `\left.` / `\right.` invisible delimiter
          const nextNonSpace = skipSpaces(input, afterCmd);
          if ((cmd === "left" || cmd === "right") && input[nextNonSpace] === ".") {
            i = nextNonSpace + 1;
            continue;
          }
          i = afterCmd;
          continue;
        }

        if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac" || cmd === "cfrac") {
          const num = readArgument(input, afterCmd);
          const den = readArgument(input, num.nextIndex);
          out += formatFraction(num.content, den.content, depth + 1);
          i = den.nextIndex;
          continue;
        }

        if (cmd === "binom" || cmd === "tbinom" || cmd === "dbinom") {
          const nArg = readArgument(input, afterCmd);
          const kArg = readArgument(input, nArg.nextIndex);
          const nVal = convertLatex(nArg.content, depth + 1).trim();
          const kVal = convertLatex(kArg.content, depth + 1).trim();
          out += `C(${nVal}, ${kVal})`;
          i = kArg.nextIndex;
          continue;
        }

        if (cmd === "sqrt") {
          const opt = readBracketed(input, afterCmd);
          const rad = readArgument(input, opt ? opt.nextIndex : afterCmd);
          const inner = convertLatex(rad.content, depth + 1).trim();
          let prefix = "√";
          if (opt) {
            const rootDegree = convertLatex(opt.content, depth + 1).trim();
            const supDeg = toUnicodeScript(rootDegree, SUPERSCRIPT_MAP);
            prefix = `${supDeg ?? rootDegree}√`;
          }
          const needsParens = inner.length > 1 && !(inner.startsWith("(") && inner.endsWith(")"));
          out += needsParens ? `${prefix}(${inner})` : `${prefix}${inner}`;
          i = rad.nextIndex;
          continue;
        }

        if (cmd === "mathbb") {
          const arg = readArgument(input, afterCmd);
          const inner = convertLatex(arg.content, depth + 1).trim();
          out += BLACKBOARD_BOLD[inner] ?? inner;
          i = arg.nextIndex;
          continue;
        }

        if (cmd === "boxed") {
          const arg = readArgument(input, afterCmd);
          const inner = convertLatex(arg.content, depth + 1).trim();
          out += `[ ${inner} ]`;
          i = arg.nextIndex;
          continue;
        }

        if (cmd === "not") {
          const nextNonSpace = skipSpaces(input, afterCmd);
          if (input.startsWith("\\in", nextNonSpace)) {
            out += "∉";
            i = nextNonSpace + 3;
            continue;
          }
          if (input[nextNonSpace] === "=") {
            out += "≠";
            i = nextNonSpace + 1;
            continue;
          }
        }

        if (ACCENT_COMBINING[cmd]) {
          const arg = readArgument(input, afterCmd);
          const inner = convertLatex(arg.content, depth + 1).trim();
          const combining = ACCENT_COMBINING[cmd];
          out += Array.from(inner)
            .map((char) => (char === " " ? char : `${char}${combining}`))
            .join("");
          i = arg.nextIndex;
          continue;
        }

        if (UNWRAP_COMMANDS.has(cmd)) {
          const braced = readBraced(input, afterCmd);
          if (braced) {
            out += convertLatex(braced.content, depth + 1);
            i = braced.nextIndex;
            continue;
          }
          i = afterCmd;
          continue;
        }

        if (cmd === "ce" || cmd === "pu") {
          const braced = readBraced(input, afterCmd);
          if (braced) {
            out += convertLatex(braced.content, depth + 1);
            i = braced.nextIndex;
            continue;
          }
        }

        if (GREEK_AND_SYMBOLS[cmd]) {
          const symbol = GREEK_AND_SYMBOLS[cmd];
          const needsTrailingSpace =
            /[A-Za-z0-9]/.test(input[afterCmd] ?? "") && /[A-Za-zΑ-Ωα-ω]/.test(symbol);
          out += needsTrailingSpace ? `${symbol} ` : symbol;
          i = afterCmd;
          continue;
        }

        if (NAMED_FUNCTIONS.has(cmd)) {
          out += cmd;
          i = afterCmd;
          continue;
        }

        // Fallback: drop backslash for unknown styling/commands with braced group or keep symbol name
        out += cmd;
        i = afterCmd;
        continue;
      }

      out += next;
      i += 2;
      continue;
    }

    // Bare braces grouping
    if (ch === "{") {
      const braced = readBraced(input, i);
      if (braced) {
        out += convertLatex(braced.content, depth + 1);
        i = braced.nextIndex;
        continue;
      }
    }
    if (ch === "}") {
      i += 1;
      continue;
    }

    // Alignment tab outside explicit env
    if (ch === "&") {
      out += "  ";
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * 将 LaTeX 公式源码格式化为移动端可读的 Unicode 数学排版文本。
 */
export function formatLatexToUnicode(latex: string): string {
  const trimmed = latex.trim();
  if (!trimmed) return "";

  const converted = convertLatex(trimmed);
  return converted
    .split("\n")
    .map((line) => line.replace(/[ \t]{3,}/g, "  ").trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && idx < arr.length - 1))
    .join("\n")
    .trim();
}
