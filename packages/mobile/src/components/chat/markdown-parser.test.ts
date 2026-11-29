import { describe, expect, it } from "vitest";

import {
  isSafeImageUrl,
  isSafeLinkUrl,
  parseInlineSpans,
  parseMarkdownBlocks,
  splitTableRow,
  tokenizeCode,
} from "./markdown-parser";

describe("移动端 Rich Markdown 解析器", () => {
  it("解析标题、代码块、表格、引用与列表", () => {
    const sample = [
      "# 主标题",
      "",
      "> 引用第一行",
      "> 引用第二行",
      "",
      "- 列表项 A **加粗**",
      "- 列表项 B `inline`",
      "",
      "```ts",
      "const x = 1;",
      "```",
      "",
      "| 列1 | 列2 |",
      "| --- | --- |",
      "| 值1 | 值2 |",
    ].join("\n");

    const blocks = parseMarkdownBlocks(sample);

    expect(blocks.map((b) => b.type)).toEqual([
      "heading",
      "blockquote",
      "list",
      "code",
      "table",
    ]);
    expect(blocks[0]).toMatchObject({ type: "heading", level: 1 });
    expect(blocks[3]).toEqual({
      type: "code",
      language: "ts",
      code: "const x = 1;",
    });
    expect(blocks[4]).toEqual({
      type: "table",
      headers: ["列1", "列2"],
      rows: [["值1", "值2"]],
    });
  });

  it("保留可复制代码里的 LaTeX 分隔符，只在正文中识别公式", () => {
    const inline = String.raw`\(a + b\)`;
    const display = String.raw`\[c = d\]`;
    const code = [inline, display].join("\n");
    const prose = "代码：`" + inline + "`；公式：" + inline;
    const blocks = parseMarkdownBlocks(["```sh", code, "```", prose, display].join("\n"));

    expect(blocks).toEqual([
      { type: "code", language: "sh", code },
      {
        type: "paragraph",
        spans: [
          { type: "text", text: "代码：" },
          { type: "code", text: inline },
          { type: "text", text: "；公式：" },
          { type: "math", text: "a + b" },
        ],
      },
      { type: "math", latex: "c = d" },
    ]);
  });

  it("解析行内及块级 LaTeX 公式和外链", () => {
    const blocks = parseMarkdownBlocks("$$\nE = mc^2\n$$");
    expect(blocks).toEqual([{ type: "math", latex: "E = mc^2" }]);

    const spans = parseInlineSpans("请看 $a^2 + b^2 = c^2$ 以及 [官网](https://example.com)");
    expect(spans).toContainEqual({ type: "math", text: "a^2 + b^2 = c^2" });
    expect(spans).toContainEqual({
      type: "link",
      text: "官网",
      url: "https://example.com",
    });
  });

  it("绝不把货币金额 $83 / $97.17 或 $10 and $20 误判为行内公式", () => {
    const cases = [
      "发行价 $83、首日收 $97.17",
      "It costs $10 and $20 respectively.",
      "US$10 and HK$20",
      "售价 $83、首日收 $97.17，目标价 $120$",
      "区间为 $ 100$ 或 $100 $",
      "总计 $10,000$ 美元",
      String.raw`转义金额 \$100 和 \$200`,
    ];

    for (const sample of cases) {
      const spans = parseInlineSpans(sample);
      expect(spans.some((s) => s.type === "math"), `不应识别为公式: ${sample}`).toBe(false);
    }

    const escaped = parseInlineSpans(String.raw`价格 \$100`);
    expect(escaped).toEqual([{ type: "text", text: "价格 $100" }]);
  });

  it("支持同行 $$...$$ 后接正文、内嵌 $$...$$ 与 \\begin{align/cases/matrix} 环境", () => {
    const sameLine = parseMarkdownBlocks("$$E = mc^2$$ 其中 $E$ 是能量");
    expect(sameLine).toEqual([
      { type: "math", latex: "E = mc^2" },
      {
        type: "paragraph",
        spans: [
          { type: "text", text: "其中 " },
          { type: "math", text: "E" },
          { type: "text", text: " 是能量" },
        ],
      },
    ]);

    const embedded = parseMarkdownBlocks("公式如下：$$a^2 + b^2 = c^2$$，完毕。");
    expect(embedded).toEqual([
      { type: "paragraph", spans: [{ type: "text", text: "公式如下：" }] },
      { type: "math", latex: "a^2 + b^2 = c^2" },
      { type: "paragraph", spans: [{ type: "text", text: "，完毕。" }] },
    ]);

    const envs = parseMarkdownBlocks(
      [
        "\\begin{align}",
        "a &= b + c \\\\",
        "d &= e",
        "\\end{align}",
        "",
        "\\begin{cases} x & x > 0 \\\\ -x & x \\leq 0 \\end{cases}",
      ].join("\n"),
    );
    expect(envs).toEqual([
      { type: "math", latex: "\\begin{align}\na &= b + c \\\\\nd &= e\n\\end{align}" },
      {
        type: "math",
        latex: "\\begin{cases} x & x > 0 \\\\ -x & x \\leq 0 \\end{cases}",
      },
    ]);
  });

  it("表格支持反引号内管道符、转义 \\| 且无需空行即可中断段落", () => {
    expect(splitTableRow("| `a | b` | c \\| d | **Gemini** |")).toEqual([
      "`a | b`",
      "c | d",
      "**Gemini**",
    ]);

    const md = [
      "下面是对比表：",
      "| 模型 | 语法示例 | 链接 |",
      "| :--- | --- | ---: |",
      "| **Gemini** | `a | b` | [Google](https://ai.google.dev) |",
    ].join("\n");

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.type)).toEqual(["paragraph", "table"]);
    expect(blocks[1]).toEqual({
      type: "table",
      headers: ["模型", "语法示例", "链接"],
      rows: [["**Gemini**", "`a | b`", "[Google](https://ai.google.dev)"]],
    });
  });

  it("支持 ~~~ 围栏、4+ 反引号嵌套围栏、语言标签提取与未闭合流式代码块", () => {
    const nested = [
      '````markdown title="readme.md"',
      "```ts",
      "const x = 1;",
      "```",
      "````",
      "",
      "~~~python {1,3}",
      "print('hi')",
      "~~~",
      "",
      "```rust",
      "fn main() {",
    ].join("\n");

    const blocks = parseMarkdownBlocks(nested);
    expect(blocks).toEqual([
      { type: "code", language: "markdown", code: "```ts\nconst x = 1;\n```" },
      { type: "code", language: "python", code: "print('hi')" },
      { type: "code", language: "rust", code: "fn main() {" },
    ]);
  });

  it("支持嵌套列表、任务列表、删除线、递归行内语法、行内图片与裸链接自动识别", () => {
    const listMd = [
      "- 一级任务",
      "  - [ ] 待办事项 ~~旧方案~~",
      "  - [x] 已完成 **[文档](https://example.com/docs)**",
      "    1. 嵌套序号",
    ].join("\n");

    const blocks = parseMarkdownBlocks(listMd);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("list");
    if (blocks[0].type === "list") {
      expect(blocks[0].listItems).toHaveLength(4);
      expect(blocks[0].listItems?.[1]).toMatchObject({ indent: 1, checked: false });
      expect(blocks[0].listItems?.[2]).toMatchObject({ indent: 1, checked: true });
      expect(blocks[0].listItems?.[3]).toMatchObject({ indent: 2, ordered: true, marker: "1." });
    }

    const spans = parseInlineSpans(
      "访问 https://en.wikipedia.org/wiki/Markdown_(lang)。以及 ![logo](https://example.com/logo.png) 和 **[官网](https://example.com)**",
    );
    expect(spans).toContainEqual({
      type: "link",
      text: "https://en.wikipedia.org/wiki/Markdown_(lang)",
      url: "https://en.wikipedia.org/wiki/Markdown_(lang)",
    });
    expect(spans).toContainEqual({
      type: "image",
      alt: "logo",
      url: "https://example.com/logo.png",
    });
    expect(spans).toContainEqual({
      type: "bold",
      text: "[官网](https://example.com)",
      children: [{ type: "link", text: "官网", url: "https://example.com" }],
    });
  });

  it("金额与公式相邻时只解析真正的公式，不吞掉货币", () => {
    const currencyCases = [
      "从 $100 到 $200",
      "Between $5 and $10.",
      "花费 $1,234.56（含税），另付 $99",
      "成本$5与$6",
      "总价 $10,000$ 美元",
      "价格为 $120$ 元",
    ];
    for (const sample of currencyCases) {
      const spans = parseInlineSpans(sample);
      expect(spans.some((span) => span.type === "math"), `不应识别为公式: ${sample}`).toBe(false);
    }

    expect(parseInlineSpans("价格为 $100，但公式 $E=mc^2$ 与 $100 \\times 2$ 成立")).toEqual([
      { type: "text", text: "价格为 $100，但公式 " },
      { type: "math", text: "E=mc^2" },
      { type: "text", text: " 与 " },
      { type: "math", text: "100 \\times 2" },
      { type: "text", text: " 成立" },
    ]);

    const cjk = parseInlineSpans("成本为$x$、增长率为$y$");
    expect(cjk.filter((span) => span.type === "math")).toEqual([
      { type: "math", text: "x" },
      { type: "math", text: "y" },
    ]);
  });

  it("表格按最大列数补齐缺列并保留多出的单元格", () => {
    const md = [
      "| 模型 | 价格 | 公式 |",
      "| --- | ---: | :--- |",
      "| **A** | $100 | $x^2$ |",
      "| B |",
      "| C | $1 | $y$ | 额外 |",
    ].join("\n");

    expect(parseMarkdownBlocks(md)).toEqual([
      {
        type: "table",
        headers: ["模型", "价格", "公式"],
        rows: [["**A**", "$100", "$x^2$"], ["B"], ["C", "$1", "$y$", "额外"]],
      },
    ]);
  });

  it("流式代码围栏：未闭合保留全文，闭合行只含围栏字符，缩进围栏仍按代码块解析", () => {
    expect(parseMarkdownBlocks("```ts\nconst a = 1;\n``` extra")).toEqual([
      { type: "code", language: "ts", code: "const a = 1;\n``` extra" },
    ]);

    expect(parseMarkdownBlocks("    ```ts\n    const a = 1;")).toEqual([
      { type: "code", language: "ts", code: "    const a = 1;" },
    ]);

    expect(parseMarkdownBlocks("    四个空格缩进的普通文本")).toEqual([
      {
        type: "paragraph",
        spans: [{ type: "text", text: "    四个空格缩进的普通文本" }],
      },
    ]);

    expect(parseMarkdownBlocks("```\n未闭合")).toEqual([
      { type: "code", language: "", code: "未闭合" },
    ]);
  });

  it("链接与图片只接受 http(s)、站内根路径与 data:image，拒绝协议相对和脚本协议", () => {
    expect(parseInlineSpans("[官网](https://example.com/a_(b))")).toContainEqual({
      type: "link",
      text: "官网",
      url: "https://example.com/a_(b)",
    });
    expect(parseInlineSpans("[文档](/docs/start)")).toContainEqual({
      type: "link",
      text: "文档",
      url: "/docs/start",
    });
    expect(parseInlineSpans("[坏链](//evil.example/x)")).toEqual([
      { type: "text", text: "[坏链](//evil.example/x)" },
    ]);
    expect(parseInlineSpans("[坏链](javascript:alert(1))")).toEqual([
      { type: "text", text: "[坏链](javascript:alert(1))" },
    ]);
    expect(parseInlineSpans("![图](data:image/png;base64,AAAA)")).toContainEqual({
      type: "image",
      alt: "图",
      url: "data:image/png;base64,AAAA",
    });
    expect(parseInlineSpans("![图](javascript:alert(1))")).toEqual([
      { type: "text", text: "![图](javascript:alert(1))" },
    ]);

    expect(isSafeLinkUrl("https://example.com")).toBe(true);
    expect(isSafeLinkUrl("//example.com")).toBe(false);
    expect(isSafeLinkUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeLinkUrl("https://example.com/a b")).toBe(false);
    expect(isSafeLinkUrl("https:\\example.com")).toBe(false);
    expect(isSafeImageUrl("data:image/svg+xml,<svg/>")).toBe(true);
    expect(isSafeImageUrl("file:///etc/passwd")).toBe(false);
  });

  it("斜体不跨过空白星号合并整段，长串不闭合标记保持线性解析", () => {
    expect(parseInlineSpans("使用 *号 表示强调，另见 *脚注*")).toEqual([
      { type: "text", text: "使用 *号 表示强调，另见 " },
      { type: "italic", text: "脚注" },
    ]);

    const heavy = "*a ".repeat(4000) + "结束";
    const startedAt = Date.now();
    const blocks = parseMarkdownBlocks(heavy);
    expect(Date.now() - startedAt).toBeLessThan(2000);
    expect(blocks).toHaveLength(1);
  });

  it("代码着色按语言识别注释，避免把 CSS 颜色、Rust 属性、JS 私有字段当注释", () => {
    const ts = tokenizeCode("const n = 42; // 注释\nthis.#id = 'x';", "ts");
    expect(ts).toContainEqual({ kind: "keyword", text: "const" });
    expect(ts).toContainEqual({ kind: "number", text: "42" });
    expect(ts).toContainEqual({ kind: "comment", text: "// 注释" });
    expect(ts).toContainEqual({ kind: "string", text: "'x'" });
    expect(ts.some((token) => token.kind === "comment" && token.text.includes("#"))).toBe(false);

    expect(tokenizeCode("# 注释\nx = 1", "python")).toContainEqual({
      kind: "comment",
      text: "# 注释",
    });
    expect(
      tokenizeCode("SELECT 1 -- note", "sql").some(
        (token) => token.kind === "comment" && token.text.startsWith("--"),
      ),
    ).toBe(true);
    expect(
      tokenizeCode("a { color: #fff; }", "css").some((token) => token.kind === "comment"),
    ).toBe(false);
    expect(
      tokenizeCode("let a = 1--2;", "ts").some((token) => token.kind === "comment"),
    ).toBe(false);
    expect(tokenizeCode("# 保留", "").some((token) => token.kind === "comment")).toBe(false);

    const long = "x".repeat(16000);
    expect(tokenizeCode(long, "ts")).toEqual([{ kind: "plain", text: long }]);
  });
});
