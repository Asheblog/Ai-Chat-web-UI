// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge } from "../../shared/ipc-contract";
import { RichMarkdown } from "./RichMarkdown";

afterEach(() => {
  cleanup();
  delete (window as { aichatDesktop?: DesktopBridge }).aichatDesktop;
});

describe("RichMarkdown", () => {
  it("renders GFM tables, KaTeX math, copyable code blocks, and safe external links", async () => {
    const copyText = vi.fn().mockResolvedValue(undefined);
    const openExternal = vi.fn().mockResolvedValue(true);

    (window as { aichatDesktop?: Partial<DesktopBridge> }).aichatDesktop = {
      native: {
        copyText,
        openExternal,
      } as unknown as DesktopBridge["native"],
    };

    const md = [
      "| Name | Score |",
      "| --- | --- |",
      "| Alice | 98 |",
      "",
      "Inline math $E = mc^2$ and block:",
      "",
      "$$a^2 + b^2 = c^2$$",
      "",
      "```ts",
      "const path = '$PATH';",
      "```",
      "",
      "[Safe Docs](https://example.com/docs)",
      "",
      "[Bad Link](javascript:alert(1))",
    ].join("\n");

    const { container } = render(<RichMarkdown text={md} />);

    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getByText("Alice")).toBeInTheDocument();
    expect(container.querySelector(".katex")).not.toBeNull();
    expect(container.textContent).toContain("$PATH");
    expect(container.textContent).not.toContain("@@LATEX-");

    fireEvent.click(screen.getByRole("button", { name: "复制代码" }));
    await waitFor(() => {
      expect(copyText).toHaveBeenCalledWith("const path = '$PATH';");
    });

    fireEvent.click(screen.getByRole("link", { name: "Safe Docs" }));
    expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");

    expect(screen.queryByRole("link", { name: "Bad Link" })).not.toBeInTheDocument();
    expect(screen.getByText("Bad Link")).toBeInTheDocument();
  }, 15000);

  it("renders mhchem chemistry and physical-unit macros without KaTeX errors", () => {
    const { container } = render(
      <RichMarkdown text={"反应 $\\ce{2H2 + O2 -> 2H2O}$，单位 $\\pu{1.5 kN}$。"} />,
    );

    const html = container.innerHTML;
    expect(container.querySelectorAll(".katex")).toHaveLength(2);
    expect(html).toContain("→");
    expect(html).not.toMatch(/#cc0000|rgb\(204, 0, 0\)/i);
  });

  it("keeps inline code dollar signs literal instead of rendering math", () => {
    const { container } = render(<RichMarkdown text={"使用 `$PATH` 与 $x^2$"} />);

    expect(container.textContent).toContain("$PATH");
    expect(container.querySelectorAll(".katex")).toHaveLength(1);
  });

  it("opens markdown images from the keyboard through a native button", () => {
    const onPreviewImage = vi.fn();
    const resolveMediaUrl = (raw: string) => `aichat-media://asset?url=${encodeURIComponent(raw)}`;

    render(
      <RichMarkdown
        onPreviewImage={onPreviewImage}
        resolveMediaUrl={resolveMediaUrl}
        text={"![示意图](https://example.com/a.png)"}
      />,
    );

    const trigger = screen.getByRole("button", { name: "预览图片：示意图" });
    expect(trigger.tagName).toBe("BUTTON");
    fireEvent.click(trigger);
    expect(onPreviewImage).toHaveBeenCalledWith(
      resolveMediaUrl("https://example.com/a.png"),
    );
  });
});
