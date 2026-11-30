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
});
