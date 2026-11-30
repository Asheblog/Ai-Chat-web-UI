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
  });
});
