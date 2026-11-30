import { upsertToolEventFromChunk } from "@aichat/shared/stream-message-reducer";
import type { ToolEvent } from "@aichat/shared/tool-events";
import { describe, expect, it } from "vitest";

import { parseStreamLines } from "../api/chat-stream-parser";
import { getPendingResearchPlan } from "./research-plan-approval";

const event: ToolEvent = {
  id: "event-1",
  callId: "call-1",
  sessionId: 1,
  messageId: 2,
  tool: "research_plan",
  stage: "start",
  status: "pending",
  phase: "pending_approval",
  createdAt: 1,
  details: { approval: { kind: "search_unavailable" } },
};

describe("桌面端研究计划审批 (research-plan-approval)", () => {
  it("联网不可用时无需计划内容，使用实际调用 ID", () => {
    expect(getPendingResearchPlan([event])).toMatchObject({
      callId: "call-1",
      kind: "search_unavailable",
      plan: undefined,
    });
  });

  it("兼容无 callId 的事件，但不将缺少有效计划的普通等待态显示为待审批", () => {
    expect(getPendingResearchPlan([{ ...event, callId: undefined }])?.callId).toBe("event-1");
    expect(
      getPendingResearchPlan([{ ...event, details: { approval: { kind: "plan" } } }]),
    ).toBeNull();
  });

  it("完成事件关闭同次审批，但不会关闭其它调用", () => {
    const terminal: ToolEvent = {
      ...event,
      id: "event-result",
      stage: "result",
      status: "success",
      phase: "result",
      createdAt: 2,
    };
    expect(getPendingResearchPlan([event, terminal])).toBeNull();
    expect(
      getPendingResearchPlan([
        event,
        terminal,
        { ...event, id: "event-2", callId: "call-2", createdAt: 3 },
      ])?.callId,
    ).toBe("call-2");
  });

  it("从服务端 SSE 保留计划、调用 ID 和修订，提交调整后等待新计划", () => {
    const context = { sessionId: 1, messageId: 2, reasoningLength: 0 };
    const plan = {
      title: "采购趋势",
      objective: "比较三年趋势",
      sub_questions: [{ question: "最近一年价格如何变化？", keywords: ["采购价格"] }],
      estimated_tool_rounds: { min: 1, max: 2 },
    };
    const ingest = (events: ToolEvent[], payload: Record<string, unknown>) => {
      const { chunks } = parseStreamLines(
        `data: ${JSON.stringify({ type: "tool_call", tool: "research_plan", ...payload })}\n`,
      );
      return chunks.reduce(
        (items, chunk) => upsertToolEventFromChunk(items, chunk, context),
        events,
      );
    };
    const pending = ingest([], {
      id: "plan-1",
      stage: "start",
      status: "pending",
      phase: "pending_approval",
      details: { approval: { kind: "plan", revision: 0 }, plan },
    });
    expect(getPendingResearchPlan(pending)).toEqual({
      callId: "plan-1",
      kind: "plan",
      revision: 0,
      plan,
    });

    const adjusted = ingest(pending, {
      id: "plan-1",
      stage: "result",
      status: "success",
      phase: "result",
      details: { approval: { kind: "plan", decision: "adjust", revision: 1 }, plan },
    });
    expect(getPendingResearchPlan(adjusted)).toBeNull();

    const revised = ingest(adjusted, {
      id: "plan-2",
      stage: "start",
      status: "pending",
      phase: "pending_approval",
      details: { approval: { kind: "plan", revision: 1 }, plan },
    });
    expect(getPendingResearchPlan(revised)).toMatchObject({ callId: "plan-2", revision: 1 });
  });

  it("已有决定或普通工具等待不显示审批入口", () => {
    expect(
      getPendingResearchPlan([
        { ...event, details: { approval: { kind: "search_unavailable", decision: "continue" } } },
      ]),
    ).toBeNull();
    expect(getPendingResearchPlan([{ ...event, tool: "web_search" }])).toBeNull();
  });
});
