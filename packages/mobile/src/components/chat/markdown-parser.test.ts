import { describe, expect, it } from "vitest";

import { parseInlineSpans, parseMarkdownBlocks, splitTableRow } from "./markdown-parser";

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
});
