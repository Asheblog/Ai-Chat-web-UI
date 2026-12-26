// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ToolEvent } from "@aichat/shared/tool-events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CotTimeline } from "./CotTimeline";

afterEach(() => {
  cleanup();
});

const sampleToolEvents: ToolEvent[] = [
  {
    id: "tool-py-1",
    sessionId: 1,
    messageId: 10,
    callId: "call-py-1",
    tool: "python_runner",
    identifier: "python_runner",
    apiName: "python_runner",
    stage: "result",
    status: "success",
    phase: "result",
    summary: "计算完成",
    createdAt: 1700000000000,
    details: {
      reasoningOffsetStart: 12,
      code: "print(2 + 2)",
      stdout: "4",
      exitCode: 0,
      durationMs: 42,
    },
  },
];

describe("CotTimeline", () => {
  it("collapses by default, expands steps, toggles all, and opens detail modal", () => {
    render(
      <CotTimeline
        defaultExpanded={false}
        reasoningDurationSeconds={3}
        reasoningRaw="先分析问题再运行脚本计算。"
        toolEvents={sampleToolEvents}
      />,
    );

    expect(screen.queryByText(/过程步骤/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开过程" }));
    expect(screen.getByText(/过程步骤/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(screen.getByText("print(2 + 2)")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "查看完整详情" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByText("标准输出 (stdout)")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("renders Stop Tools pill while tools are running", () => {
    const onStopTools = vi.fn();
    render(
      <CotTimeline
        canStopTools
        isStreaming
        onStopTools={onStopTools}
        reasoningRaw="正在检索网页"
        toolEvents={[
          {
            id: "tool-search-1",
            sessionId: 1,
            messageId: 10,
            callId: "call-search-1",
            tool: "web_search",
            identifier: "web_search",
            stage: "start",
            status: "running",
            phase: "executing",
            query: "electron desktop csp",
            createdAt: 1700000000000,
          },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "停止继续调用工具" }));
    expect(onStopTools).toHaveBeenCalledTimes(1);
  });

  it("renders reverse_image_search thumbnails with fallback chain, 7-day notice, and expired placeholder", () => {
    const reverseEvents: ToolEvent[] = [
      {
        id: "rev-1",
        sessionId: 1,
        messageId: 11,
        callId: "call-rev-1",
        tool: "reverse_image_search",
        identifier: "reverse_image_search",
        stage: "result",
        status: "success",
        query: "找原图",
        createdAt: 1700000000000,
        hits: [
          {
            title: "原始来源页",
            url: "https://example.com/src",
            snippet: "匹配描述",
            imageUrl: "https://ds-temp.example.com/img-2",
            thumbnailUrl: "https://ds-temp.example.com/thumb-1",
            originImageUrl: "https://origin.example.com/img-3",
            imageAlt: "匹配海报",
          },
        ],
      },
    ];
    render(
      <CotTimeline
        defaultExpanded
        reasoningRaw=""
        toolEvents={reverseEvents}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(screen.getByText(/有效期 7 天/)).toBeInTheDocument();
    const img1 = screen.getByRole<HTMLImageElement>("img", { name: "匹配海报" });
    expect(img1.src).toBe("aichat-media://search-image?url=https%3A%2F%2Fds-temp.example.com%2Fthumb-1");
    fireEvent.error(img1);
    const img2 = screen.getByRole<HTMLImageElement>("img", { name: "匹配海报" });
    expect(img2.src).toBe("aichat-media://search-image?url=https%3A%2F%2Fds-temp.example.com%2Fimg-2");
    fireEvent.error(img2);
    const img3 = screen.getByRole<HTMLImageElement>("img", { name: "匹配海报" });
    expect(img3.src).toBe("aichat-media://search-image?url=https%3A%2F%2Forigin.example.com%2Fimg-3");
    fireEvent.error(img3);
    expect(screen.getByRole("img", { name: /预览已过期或无法加载：匹配海报/ })).toBeInTheDocument();
    expect(screen.getAllByText("原始来源页").length).toBeGreaterThan(0);
  });

  it("shows empty state for zero-hit image search and disables unsafe source links", () => {
    const zeroHitEvent: ToolEvent[] = [
      {
        id: "rev-empty",
        sessionId: 1,
        messageId: 12,
        callId: "call-rev-empty",
        tool: "reverse_image_search",
        identifier: "reverse_image_search",
        stage: "result",
        status: "success",
        createdAt: 1700000000000,
        hits: [],
        details: { hitsCount: 0 },
      },
    ];
    render(<CotTimeline defaultExpanded reasoningRaw="" toolEvents={zeroHitEvent} />);
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(screen.getByText("未找到匹配图片")).toBeInTheDocument();

    cleanup();
    const unsafeEvent: ToolEvent[] = [
      {
        id: "rev-unsafe",
        sessionId: 1,
        messageId: 13,
        callId: "call-rev-unsafe",
        tool: "reverse_image_search",
        identifier: "reverse_image_search",
        stage: "result",
        status: "success",
        createdAt: 1700000000000,
        hits: [
          {
            title: "不安全来源",
            url: "javascript:alert(1)",
            imageUrl: "https://ds-temp.example.com/1",
          },
        ],
      },
    ];
    render(<CotTimeline defaultExpanded reasoningRaw="" toolEvents={unsafeEvent} />);
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    const hitButton = screen.getByText("不安全来源").closest("button");
    expect(hitButton).toBeDisabled();
  });

  it("does not load page thumbnails in ordinary web search", () => {
    render(<CotTimeline defaultExpanded reasoningRaw="" toolEvents={[{
      id: "web", sessionId: 1, messageId: 11, callId: "web", tool: "web_search",
      stage: "result", status: "success", createdAt: 1700000000000,
      hits: [{ title: "网页来源", url: "https://example.com/page", thumbnailUrl: "https://example.com/favicon.png" }],
    }]} />);
    fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(screen.getAllByText("网页来源").length).toBeGreaterThan(0);
    expect(screen.queryByRole("img", { name: "网页来源" })).not.toBeInTheDocument();
  });

  it.each(["running", "error", "history"])("does not show zero hits for %s image search", (state) => {
    const status = state === "history" ? "success" : state === "error" ? "error" : "running";
    render(<CotTimeline defaultExpanded reasoningRaw="" toolEvents={[{
      id: "image", sessionId: 1, messageId: 11, callId: "image", tool: "reverse_image_search",
      stage: status === "running" ? "start" : status === "error" ? "error" : "result",
      status, createdAt: 1700000000000, details: state === "history" ? { hitsCount: 2 } : undefined,
    }]} />);
    if (status !== "running") fireEvent.click(screen.getByRole("button", { name: "全部展开" }));
    expect(screen.queryByText("未找到匹配图片")).not.toBeInTheDocument();
  });
});
