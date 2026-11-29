import { describe, expect, it } from "vitest";

import { formatLatexToUnicode } from "./latex-pretty";

describe("formatLatexToUnicode", () => {
  it("格式化分式、根号、上下标与希腊字母", () => {
    expect(formatLatexToUnicode(String.raw`\frac{a^2 + b^2}{2c}`)).toBe("(a² + b²)/(2c)");
    expect(formatLatexToUnicode(String.raw`\sqrt{x + 1}`)).toBe("√(x + 1)");
    expect(formatLatexToUnicode(String.raw`e^{-x} + \alpha_1 \leq \beta_2`)).toBe(
      "e⁻ˣ + α₁ ≤ β₂",
    );
  });

  it("转换常用数学算子并剥离 \\mathrm / \\text / \\mathcal / \\Big 修饰", () => {
    const out = formatLatexToUnicode(
      String.raw`\sum_{i=1}^{n} \int_0^\infty \Big( \mathrm{Re}(x) \cdot \text{step} \Big) \neq \mathcal{O}(\infty) \to \forall x \in \mathbb{R}, \exists y \geq 0, y \approx x \times 2`,
    );

    expect(out).toContain("∑ᵢ₌₁ⁿ");
    expect(out).toContain("∫₀^∞");
    expect(out).toContain("≠");
    expect(out).toContain("∞");
    expect(out).toContain("→");
    expect(out).toContain("∀");
    expect(out).toContain("∈");
    expect(out).toContain("ℝ");
    expect(out).toContain("∃");
    expect(out).toContain("≥");
    expect(out).toContain("≈");
    expect(out).toContain("×");
    expect(out).not.toContain("\\mathrm");
    expect(out).not.toContain("\\text");
    expect(out).not.toContain("\\mathcal");
    expect(out).not.toContain("\\Big");
  });

  it("格式化 cases 与 align 环境为多行可读排版", () => {
    const cases = formatLatexToUnicode(
      String.raw`\begin{cases} x^2 & x \geq 0 \\ -x & x < 0 \end{cases}`,
    );
    expect(cases).toContain("⎧ x²,  x ≥ 0");
    expect(cases).toContain("⎩ -x,  x < 0");

    const align = formatLatexToUnicode(
      String.raw`\begin{align} E &= mc^2 \\ p &= mv \end{align}`,
    );
    expect(align).toBe("E = mc²\np = mv");
  });

  it("cases 与矩阵按上中下分段显示括号，并保留条件列的含义", () => {
    const cases = formatLatexToUnicode(
      String.raw`\begin{cases} a & 1 \\ b & 2 \\ c & 3 \end{cases}`,
    );
    expect(cases.split("\n")).toEqual(["⎧ a,  1", "⎨ b,  2", "⎩ c,  3"]);

    const matrix = formatLatexToUnicode(
      String.raw`\begin{pmatrix} 1 & 2 \\ 3 & 4 \end{pmatrix}`,
    );
    expect(matrix.split("\n")).toEqual(["⎛ 1  2 ⎞", "⎝ 3  4 ⎠"]);

    const single = formatLatexToUnicode(String.raw`\begin{bmatrix} 1 & 2 \end{bmatrix}`);
    expect(single).toBe("[ 1  2 ]");

    const tall = formatLatexToUnicode(String.raw`\begin{bmatrix} 1 \\ 2 \\ 3 \end{bmatrix}`);
    expect(tall.split("\n")).toEqual(["⎡ 1 ⎤", "⎢ 2 ⎥", "⎣ 3 ⎦"]);

    const det = formatLatexToUnicode(String.raw`\begin{vmatrix} a & b \\ c & d \end{vmatrix}`);
    expect(det.split("\n")).toEqual(["│ a  b │", "│ c  d │"]);

    const plain = formatLatexToUnicode(String.raw`\begin{matrix} a & b \\ c & d \end{matrix}`);
    expect(plain.split("\n")).toEqual(["a  b", "c  d"]);
  });

  it("文本模式保留下划线、百分号等字面字符，多字符重音逐字叠加", () => {
    expect(formatLatexToUnicode(String.raw`\text{user_id} 与 \textbf{snake_case}`)).toBe(
      "user_id 与 snake_case",
    );
    expect(formatLatexToUnicode(String.raw`\text{50\% 完成}`)).toBe("50% 完成");
    expect(formatLatexToUnicode(String.raw`\overline{AB} \vec{v}`)).toBe("A\u0304B\u0304 v\u20d7");
  });

  it("根号次数、组合数与求和上下标保持可读", () => {
    expect(formatLatexToUnicode(String.raw`\sqrt[3]{x + 1}`)).toBe("³√(x + 1)");
    expect(formatLatexToUnicode(String.raw`\binom{n}{k}`)).toBe("C(n, k)");
    expect(formatLatexToUnicode(String.raw`\sum_{i=1}^{n} x_i`)).toBe("∑ᵢ₌₁ⁿ xᵢ");
    expect(formatLatexToUnicode(String.raw`\operatorname*{arg\,max}_x f(x)`)).toBe(
      "arg maxₓ f(x)",
    );
  });
});
