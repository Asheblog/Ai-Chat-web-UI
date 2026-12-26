import { describe, expect, it } from "vitest";
import type { ToolEvent } from "@aichat/shared/tool-events";

import {
  areAllItemsExpanded,
  buildCompressedGroupView,
  buildCotTimelineViewModel,
  collectRecordDescendants,
  createInitialExpandState,
  extractToolDetailView,
  formatDisplayHost,
  formatDurationShort,
  formatMessageTime,
  isSafeExternalUrl,
  REASONING_SUMMARY_MAX_LENGTH,
  resolveCompressedRoleLabel,
  resolveItemExpanded,
  resolveTimelineLevel,
  shouldRequestCotDetail,
  summarizeReasoningText,
  toggleAllItemsExpanded,
  toggleSingleItemExpanded,
  toggleTimelineCollapsed,
  truncateLinesPreview,
} from "./cot-timeline-model";

function makeToolEvent(overrides: Partial<ToolEvent> = {}): ToolEvent {
  return {
    id: "evt-1",
    sessionId: 1,
    messageId: 10,
    tool: "web_search",
    identifier: "web_search",
    stage: "result",
    status: "success",
    createdAt: 1700000000000,
    ...overrides,
  };
}

describe("cot-timeline-model", () => {
  describe("buildCotTimelineViewModel & parentCallId nesting", () => {
    it("returns hasContent=false when reasoning and toolEvents are empty", () => {
      const vm = buildCotTimelineViewModel({ reasoningRaw: "   ", toolEvents: [] });
      expect(vm.hasContent).toBe(false);
      expect(vm.steps).toHaveLength(0);
    });

    it("nests parentCallId child sub-steps under their parent instead of flattening 20+ cards", () => {
      const parent = makeToolEvent({
        id: "parent-1",
        callId: "call-parent-1",
        tool: "web_search",
        identifier: "web_search",
        query: "OpenAI 2026 news",
        details: { reasoningOffsetStart: 12 },
      });

      const children: ToolEvent[] = Array.from({ length: 19 }, (_, idx) =>
        makeToolEvent({
          id: `child-${idx + 1}`,
          callId: `call-child-${idx + 1}`,
          tool: idx % 3 === 0 ? "read_url" : "web_search",
          identifier: idx % 3 === 0 ? "read_url" : "web_search",
          query: idx % 3 === 0 ? `https://example.com/${idx}` : `query ${idx}`,
          details: {
            parentCallId: "call-parent-1",
            reasoningOffsetStart: 12,
          },
          hits:
            idx % 3 === 0
              ? undefined
              : [{ title: `Hit ${idx}`, url: `https://example.com/p/${idx}` }],
        }),
      );

      const vm = buildCotTimelineViewModel({
        reasoningRaw: "先分析用户问题，再检索资料并整理最终答复。",
        toolEvents: [parent, ...children],
        reasoningDurationSeconds: 4,
      });

      expect(vm.hasContent).toBe(true);
      const toolSteps = vm.steps.filter((s) => s.kind === "tool");
      expect(toolSteps).toHaveLength(1);
      expect(toolSteps[0].kind === "tool" && toolSteps[0].children).toHaveLength(19);
      expect(vm.steps.filter((s) => s.kind === "reasoning").length).toBe(2);
      expect(vm.summaryView.headline).toContain("思考 4s");
      expect(vm.summaryView.headline).toContain("联网搜索 1 次");
      expect(vm.summaryView.tone).toBe("success");
    });

    it("keeps orphan parentCallId operations as top-level steps rather than dropping them", () => {
      const orphan = makeToolEvent({
        id: "orphan-1",
        callId: "call-orphan",
        tool: "read_url",
        identifier: "read_url",
        details: { parentCallId: "missing-parent", reasoningOffsetStart: 0 },
      });

      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [orphan],
      });

      expect(vm.steps).toHaveLength(1);
      expect(vm.steps[0].kind).toBe("tool");
      if (vm.steps[0].kind === "tool") {
        expect(vm.steps[0].record.relation).toBe("orphan");
      }
      expect(vm.summaryView.tone).toBe("warning");
      expect(vm.summaryView.subline).toContain("归属未知 1 项");
    });

    it("computes active and danger summary tones accurately", () => {
      const activeVm = buildCotTimelineViewModel({
        reasoningRaw: "正在思考中",
        toolEvents: [
          makeToolEvent({
            id: "run-1",
            callId: "c-run",
            stage: "start",
            status: "running",
            query: "latest benchmarks",
          }),
        ],
        isStreaming: true,
      });
      expect(activeVm.summaryView.tone).toBe("active");
      expect(activeVm.summaryView.headline).toContain("执行中…");
      expect(activeVm.summaryView.headline).toContain("latest benchmarks");

      const errorVm = buildCotTimelineViewModel({
        reasoningRaw: "尝试执行脚本",
        toolEvents: [
          makeToolEvent({
            id: "err-1",
            callId: "c-err",
            tool: "python_runner",
            identifier: "python_runner",
            stage: "error",
            status: "error",
            error: "ZeroDivisionError",
          }),
        ],
        isStreaming: false,
      });
      expect(errorVm.summaryView.tone).toBe("danger");
      expect(errorVm.summaryView.failedCount).toBe(1);
    });
  });

  describe("stable keys (never include updatedAt)", () => {
    it("produces identical keys when updatedAt and status change", () => {
      const e1 = makeToolEvent({
        id: "evt-stable",
        callId: "call-stable",
        status: "running",
        stage: "start",
        updatedAt: 1000,
      });
      const e2 = makeToolEvent({
        id: "evt-stable",
        callId: "call-stable",
        status: "success",
        stage: "result",
        updatedAt: 999999,
      });

      const vm1 = buildCotTimelineViewModel({ reasoningRaw: "think", toolEvents: [e1] });
      const vm2 = buildCotTimelineViewModel({ reasoningRaw: "think", toolEvents: [e2] });
      expect(vm1.steps.map((s) => s.key)).toEqual(vm2.steps.map((s) => s.key));
    });

    it("keeps toolGroup key stable when additional parallel searches arrive at the same offset", () => {
      const s1 = makeToolEvent({
        id: "s1",
        callId: "cs1",
        query: "OpenAI",
        details: { reasoningOffsetStart: 5 },
      });
      const s2 = makeToolEvent({
        id: "s2",
        callId: "cs2",
        query: "Anthropic",
        details: { reasoningOffsetStart: 5 },
      });
      const s3 = makeToolEvent({
        id: "s3",
        callId: "cs3",
        query: "Google Gemini",
        details: { reasoningOffsetStart: 5 },
      });

      const vmTwo = buildCotTimelineViewModel({
        reasoningRaw: "thinking...",
        toolEvents: [s1, s2],
      });
      const vmThree = buildCotTimelineViewModel({
        reasoningRaw: "thinking...",
        toolEvents: [s1, s2, s3],
      });

      const groupTwo = vmTwo.steps.find((s) => s.kind === "toolGroup");
      const groupThree = vmThree.steps.find((s) => s.kind === "toolGroup");
      expect(groupTwo?.key).toBe("grp:web_search:5");
      expect(groupThree?.key).toBe(groupTwo?.key);
    });
  });

  describe("expand/collapse state machine", () => {
    it("defaults to collapsed when defaultExpanded=false", () => {
      const state = createInitialExpandState();
      expect(resolveTimelineLevel(state, false)).toBe("collapsed");
    });

    it("resolves defaultExpanded=true to outline, expanding reasoning & in-flight items", () => {
      const vm = buildCotTimelineViewModel({
        reasoningRaw: "先分析问题，再检索资料。",
        toolEvents: [
          makeToolEvent({
            id: "done-tool",
            callId: "call-done",
            status: "success",
            stage: "result",
            details: { reasoningOffsetStart: 5 },
          }),
          makeToolEvent({
            id: "run-tool",
            callId: "call-run",
            tool: "python_runner",
            identifier: "python_runner",
            status: "running",
            stage: "start",
            details: { reasoningOffsetStart: 5 },
          }),
          makeToolEvent({
            id: "grp-read-1",
            callId: "call-gr-1",
            tool: "read_url",
            identifier: "read_url",
            status: "success",
            stage: "result",
            details: { reasoningOffsetStart: 12 },
          }),
          makeToolEvent({
            id: "grp-read-2",
            callId: "call-gr-2",
            tool: "read_url",
            identifier: "read_url",
            status: "success",
            stage: "result",
            details: { reasoningOffsetStart: 12 },
          }),
        ],
        isStreaming: true,
      });

      expect(vm.reasoningKeys).toEqual(new Set(["r:0", "r:5"]));
      const state = createInitialExpandState();
      expect(resolveTimelineLevel(state, true)).toBe("outline");

      expect(
        resolveItemExpanded(state, "r:0", vm.autoExpandKeys.has("r:0"), true, vm.reasoningKeys.has("r:0")),
      ).toBe(true);
      expect(
        resolveItemExpanded(
          state,
          "op:done-tool",
          vm.autoExpandKeys.has("op:done-tool"),
          true,
          vm.reasoningKeys.has("op:done-tool"),
        ),
      ).toBe(false);
      expect(
        resolveItemExpanded(
          state,
          "grp:read_url:12",
          vm.autoExpandKeys.has("grp:read_url:12"),
          true,
          vm.reasoningKeys.has("grp:read_url:12"),
        ),
      ).toBe(false);
      expect(
        resolveItemExpanded(
          state,
          "op:run-tool",
          vm.autoExpandKeys.has("op:run-tool"),
          true,
          vm.reasoningKeys.has("op:run-tool"),
        ),
      ).toBe(true);
    });

    it("reacts immediately to defaultExpanded flips while preserving manual toggle", () => {
      const untouched = createInitialExpandState();
      expect(resolveTimelineLevel(untouched, false)).toBe("collapsed");
      expect(resolveTimelineLevel(untouched, true)).toBe("outline");

      const manuallyOpened = toggleTimelineCollapsed(untouched, false).nextState;
      expect(resolveTimelineLevel(manuallyOpened, false)).toBe("outline");
      expect(resolveTimelineLevel(manuallyOpened, true)).toBe("outline");

      const manuallyClosed = toggleTimelineCollapsed(untouched, true).nextState;
      expect(resolveTimelineLevel(manuallyClosed, true)).toBe("collapsed");
      expect(resolveTimelineLevel(manuallyClosed, false)).toBe("collapsed");
    });

    it("handles toggleAllItemsExpanded and toggleSingleItemExpanded cleanly", () => {
      const keys = ["r:0", "op:tool-1", "op:tool-2"];
      const autoKeys = new Set<string>();
      const reasoningKeys = new Set<string>(["r:0"]);
      let state = createInitialExpandState();

      state = toggleAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys);
      expect(areAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys)).toBe(true);

      state = toggleSingleItemExpanded(state, "op:tool-1", false, false, false);
      expect(resolveItemExpanded(state, "op:tool-1", false, false)).toBe(false);
      expect(resolveItemExpanded(state, "r:0", false, false, true)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-2", false, false)).toBe(true);
      expect(areAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys)).toBe(false);

      state = toggleAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys);
      expect(areAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys)).toBe(true);

      state = toggleAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys);
      expect(areAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys)).toBe(false);
    });

    it("handles shouldRequestCotDetail gating", () => {
      const open = {
        isOpen: true,
        isStreaming: false,
        canRequestDetail: true,
        didRequestOnOpen: false,
      };
      expect(shouldRequestCotDetail(open).shouldRequest).toBe(true);
      expect(shouldRequestCotDetail({ ...open, isStreaming: true }).shouldRequest).toBe(false);
      expect(shouldRequestCotDetail({ ...open, isOpen: false }).shouldRequest).toBe(false);
      expect(
        shouldRequestCotDetail({ ...open, autoRequestDetail: false, manuallyOpened: false })
          .shouldRequest,
      ).toBe(false);
      expect(
        shouldRequestCotDetail({ ...open, autoRequestDetail: false, manuallyOpened: true })
          .shouldRequest,
      ).toBe(true);
    });
  });

  describe("rich tool result extraction & formatting", () => {
    it("extracts web_search, read_url, python_runner, and generic tool details", () => {
      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [
          makeToolEvent({
            id: "ws-1",
            tool: "web_search",
            identifier: "web_search",
            hits: [
              {
                title: "Blog",
                url: "https://www.docs.example.com/post",
                snippet: "Summary",
              },
            ],
            details: { reasoningOffsetStart: 0 },
          }),
          makeToolEvent({
            id: "ru-1",
            tool: "read_url",
            identifier: "read_url",
            details: {
              title: "Release Notes",
              url: "https://docs.example.com/releases",
              siteName: "Example Docs",
              wordCount: 850,
              excerpt: "Version 2.0",
              reasoningOffsetStart: 0,
            },
          }),
          makeToolEvent({
            id: "py-1",
            tool: "python_runner",
            identifier: "python_runner",
            stage: "error",
            status: "error",
            argumentsText: JSON.stringify({ code: "print(1 / 0)" }),
            error: "Execution failed",
            details: {
              stdout: "starting...",
              stderr: "ZeroDivisionError",
              exitCode: 1,
              durationMs: 42,
              reasoningOffsetStart: 0,
            },
          }),
          makeToolEvent({
            id: "mcp-1",
            tool: "github_issue_create",
            identifier: "github_issue_create",
            stage: "error",
            status: "error",
            argumentsText: '{"repo":"aichat"}',
            resultText: '{"status":403}',
            error: "Forbidden",
            details: { reasoningOffsetStart: 0 },
          }),
        ],
      });

      const pyStep = vm.steps.find((s) => s.kind === "tool" && s.record.id === "py-1");
      expect(pyStep?.kind).toBe("tool");
      if (pyStep?.kind === "tool") {
        const detail = extractToolDetailView(pyStep.record);
        expect(detail.toolKind).toBe("python_runner");
        expect(detail.python).toEqual({
          code: "print(1 / 0)",
          input: null,
          stdout: "starting...",
          stderr: "ZeroDivisionError",
          exitCode: 1,
          durationMs: 42,
        });
      }

      const mcpStep = vm.steps.find((s) => s.kind === "tool" && s.record.id === "mcp-1");
      if (mcpStep?.kind === "tool") {
        const detail = extractToolDetailView(mcpStep.record);
        expect(detail.toolKind).toBe("generic");
        expect(detail.errorText).toBe("Forbidden");
        expect(detail.argumentsText).toContain('"repo": "aichat"');
        expect(detail.resultText).toContain('"status": 403');
      }
    });

    it("formats hosts, safe URLs, durations, reasoning titles, and line previews cleanly", () => {
      expect(formatDisplayHost("https://www.github.com/org/repo")).toBe("github.com");
      expect(isSafeExternalUrl("https://example.com")).toBe(true);
      expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
      expect(formatDurationShort(4)).toBe("4s");
      expect(formatDurationShort(75)).toBe("1m 15s");
      expect(summarizeReasoningText("## 分析问题\n好的，**先确认** OpenAI 的发布时间。", 1)).toBe(
        "先确认 OpenAI 的发布时间",
      );
      expect(Array.from(summarizeReasoningText("😀".repeat(40), 1)).length).toBeLessThanOrEqual(
        REASONING_SUMMARY_MAX_LENGTH,
      );
      expect(summarizeReasoningText("```python\ncompute_total(items)\n```", 1)).toBe(
        "compute_total(items)",
      );
      expect(summarizeReasoningText("   ", 3)).toBe("第 3 段推理");
      expect(truncateLinesPreview("a\nb\nc\nd", 2, 100)).toEqual({
        preview: "a\nb…",
        isTruncated: true,
      });
    });

    it("collects multi-level descendants and builds compressed group views", () => {
      const parent = makeToolEvent({
        id: "p1",
        callId: "call-p",
        details: { reasoningOffsetStart: 0 },
      });
      const child = makeToolEvent({
        id: "c1",
        callId: "call-c",
        tool: "read_url",
        identifier: "read_url",
        details: { parentCallId: "call-p" },
      });
      const grandchild = makeToolEvent({
        id: "g1",
        callId: "call-g",
        tool: "read_url",
        identifier: "read_url",
        details: { parentCallId: "call-c" },
      });

      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [parent, child, grandchild],
      });
      expect(collectRecordDescendants("p1", vm.index).map((r) => r.id)).toEqual(["c1", "g1"]);

      const view = buildCompressedGroupView({
        expanded: true,
        metadata: { compressedCount: 6 },
        compressedMessages: [
          { id: 11, role: "user", content: "问题一", createdAt: "2026-01-01T10:00:00.000Z" },
          { id: 12, role: "assistant", content: "回答一", createdAt: "2026-01-01T10:01:00.000Z" },
        ],
      });
      expect(view.initialExpanded).toBe(true);
      expect(view.count).toBe(2);
      expect(view.items.map((item) => item.roleLabel)).toEqual(["用户", "助手"]);
      expect(resolveCompressedRoleLabel("custom")).toBe("custom");
      expect(formatMessageTime("invalid-date")).toBe("");
    });
  });

  describe("reverse_image_search & image search hits", () => {
    it("classifies reverse_image_search as web_search with isImageSearch=true and preserves safe image fields", () => {
      const evt = makeToolEvent({
        id: "rev-1",
        callId: "call-rev-1",
        tool: "reverse_image_search",
        identifier: "reverse_image_search",
        query: "找原图",
        hits: [
          {
            title: "原图页",
            url: "https://example.com/src",
            snippet: "匹配描述",
            imageUrl: "https://ds-temp.example.com/img-2",
            thumbnailUrl: "https://ds-temp.example.com/thumb-1",
            originImageUrl: "https://origin.example.com/img-3",
            imageAlt: "海报图",
          } as any,
          {
            title: "非法图链",
            url: "https://example.com/evil",
            imageUrl: "javascript:alert(1)",
            thumbnailUrl: "data:image/png;base64,abc",
          } as any,
        ],
      });
      const vm = buildCotTimelineViewModel({ reasoningRaw: "", toolEvents: [evt] });
      const record = vm.index.records[0];
      const detail = extractToolDetailView(record);
      expect(detail.toolKind).toBe("web_search");
      expect(detail.isImageSearch).toBe(true);
      expect(detail.webSearchHits).toHaveLength(2);
      expect(detail.webSearchHits[0]).toMatchObject({
        title: "原图页",
        imageUrl: "https://ds-temp.example.com/img-2",
        thumbnailUrl: "https://ds-temp.example.com/thumb-1",
        originImageUrl: "https://origin.example.com/img-3",
        imageAlt: "海报图",
      });
      expect(detail.webSearchHits[1].imageUrl).toBeUndefined();
      expect(detail.webSearchHits[1].thumbnailUrl).toBeUndefined();
    });

    it("marks web_search with scope=image as image search", () => {
      const evt = makeToolEvent({
        id: "ws-img-1",
        callId: "call-ws-img-1",
        details: { scope: "image" },
        hits: [{ title: "图", url: "https://example.com/a", imageUrl: "https://ds-temp.example.com/1" } as any],
      });
      const vm = buildCotTimelineViewModel({ reasoningRaw: "", toolEvents: [evt] });
      const detail = extractToolDetailView(vm.index.records[0]);
      expect(detail.toolKind).toBe("web_search");
      expect(detail.isImageSearch).toBe(true);
      expect(detail.webSearchHits[0].imageUrl).toBe("https://ds-temp.example.com/1");
    });
  });
});
