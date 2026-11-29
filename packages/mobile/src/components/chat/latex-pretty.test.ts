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
    expect(cases).toContain("⎧ -x,  x < 0");

    const align = formatLatexToUnicode(
      String.raw`\begin{align} E &= mc^2 \\ p &= mv \end{align}`,
    );
    expect(align).toBe("E = mc²\np = mv");
  });
});
