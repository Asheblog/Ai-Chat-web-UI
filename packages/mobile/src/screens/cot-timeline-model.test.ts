import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  KeyboardAvoidingView: () => null,
  Linking: { openURL: vi.fn(() => Promise.resolve()) },
  Modal: () => null,
  Platform: { OS: "android", select: <T,>(obj: { ios?: T; default?: T }) => obj.default ?? obj.ios },
  Pressable: () => null,
  ScrollView: () => null,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Switch: () => null,
  Text: () => null,
  View: () => null,
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }),
}));

import type { ToolEvent } from "@aichat/shared/tool-events";

import { CotTimeline, type CotTimelineProps } from "./CotTimeline";
import {
  areAllItemsExpanded,
  buildCotTimelineViewModel,
  createInitialExpandState,
  extractToolDetailView,
  formatDisplayHost,
  formatDurationShort,
  isSafeExternalUrl,
  resolveItemExpanded,
  resolveTimelineLevel,
  resolveToolEventStableKey,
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

  describe("stable React keys (never include updatedAt)", () => {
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

      expect(resolveToolEventStableKey(e1, 0)).toBe("id:evt-stable");
      expect(resolveToolEventStableKey(e2, 0)).toBe("id:evt-stable");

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
      expect(groupTwo?.key).toBeDefined();
      expect(groupThree?.key).toBe(groupTwo?.key);
    });
  });

  describe("expand/collapse state machine (全部展开 / 全部收起 fix)", () => {
    it("defaults to collapsed when completed and outline when streaming", () => {
      const state = createInitialExpandState(false);
      expect(resolveTimelineLevel(state, false, false)).toBe("collapsed");
      expect(resolveTimelineLevel(state, false, true)).toBe("outline");
    });

    it("fires didExpand=true only when opening from collapsed", () => {
      const initial = createInitialExpandState(false);
      const opened = toggleTimelineCollapsed(initial, false, false);
      expect(opened.didExpand).toBe(true);
      expect(resolveTimelineLevel(opened.nextState, false, false)).toBe("outline");

      const closed = toggleTimelineCollapsed(opened.nextState, false, false);
      expect(closed.didExpand).toBe(false);
      expect(resolveTimelineLevel(closed.nextState, false, false)).toBe("collapsed");
    });

    it("toggling one item after 全部展开 does NOT snap other items back to collapsed", () => {
      const keys = ["r:0", "op:tool-1", "op:tool-2"];
      const autoKeys = new Set<string>();
      let state = createInitialExpandState(false);

      // Click 全部展开
      state = toggleAllItemsExpanded(state, keys, autoKeys, false);
      expect(areAllItemsExpanded(state, keys, autoKeys, false)).toBe(true);
      expect(resolveItemExpanded(state, "r:0", false, false)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-1", false, false)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-2", false, false)).toBe(true);

      // Toggle ONLY op:tool-1 to collapse it
      state = toggleSingleItemExpanded(state, "op:tool-1", false, false);
      expect(resolveItemExpanded(state, "op:tool-1", false, false)).toBe(false);
      // Other items MUST stay expanded!
      expect(resolveItemExpanded(state, "r:0", false, false)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-2", false, false)).toBe(true);
      expect(areAllItemsExpanded(state, keys, autoKeys, false)).toBe(false);

      // Click 全部展开 again -> expands all including op:tool-1
      state = toggleAllItemsExpanded(state, keys, autoKeys, false);
      expect(areAllItemsExpanded(state, keys, autoKeys, false)).toBe(true);

      // Click 全部收起 -> collapses all
      state = toggleAllItemsExpanded(state, keys, autoKeys, false);
      expect(areAllItemsExpanded(state, keys, autoKeys, false)).toBe(false);
      expect(resolveItemExpanded(state, "r:0", false, false)).toBe(false);
      expect(resolveItemExpanded(state, "op:tool-1", false, false)).toBe(false);

      // Expand single item -> only that item opens
      state = toggleSingleItemExpanded(state, "op:tool-2", false, false);
      expect(resolveItemExpanded(state, "op:tool-2", false, false)).toBe(true);
      expect(resolveItemExpanded(state, "r:0", false, false)).toBe(false);
    });
  });

  describe("rich tool result extraction & formatting", () => {
    it("extracts web_search hits from event.hits or resultJson.hits with clean hosts", () => {
      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [
          makeToolEvent({
            id: "ws-1",
            tool: "web_search",
            identifier: "web_search",
            hits: [
              {
                title: "Google DeepMind Blog",
                url: "https://www.china.googleblog.com/2026/05/gemini-update.html",
                snippet: "Latest Gemini updates.",
              },
            ],
          }),
        ],
      });
      const step = vm.steps[0];
      expect(step.kind).toBe("tool");
      if (step.kind === "tool") {
        const detail = extractToolDetailView(step.record);
        expect(detail.toolKind).toBe("web_search");
        expect(detail.webSearchHits).toHaveLength(1);
        expect(detail.webSearchHits[0].host).toBe("china.googleblog.com");
      }
    });

    it("extracts read_url title, url, metadata, and excerpt", () => {
      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [
          makeToolEvent({
            id: "ru-1",
            tool: "read_url",
            identifier: "read_url",
            details: {
              title: "Release Notes",
              url: "https://docs.example.com/releases",
              siteName: "Example Docs",
              wordCount: 850,
              excerpt: "Version 2.0 introduces structured CoT timelines.",
            },
          }),
        ],
      });
      const step = vm.steps[0];
      if (step.kind === "tool") {
        const detail = extractToolDetailView(step.record);
        expect(detail.toolKind).toBe("read_url");
        expect(detail.readUrl).toEqual({
          title: "Release Notes",
          url: "https://docs.example.com/releases",
          host: "docs.example.com",
          siteName: "Example Docs",
          wordCount: 850,
          excerpt: "Version 2.0 introduces structured CoT timelines.",
        });
      }
    });

    it("extracts python_runner code from argumentsText fallback, stdout, stderr, and exitCode", () => {
      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [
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
              stderr: "ZeroDivisionError: division by zero",
              exitCode: 1,
              durationMs: 42,
            },
          }),
        ],
      });
      const step = vm.steps[0];
      if (step.kind === "tool") {
        const detail = extractToolDetailView(step.record);
        expect(detail.toolKind).toBe("python_runner");
        expect(detail.errorText).toBe("Execution failed");
        expect(detail.python).toEqual({
          code: "print(1 / 0)",
          input: null,
          stdout: "starting...",
          stderr: "ZeroDivisionError: division by zero",
          exitCode: 1,
          durationMs: 42,
        });
      }
    });

    it("always preserves event.error for generic/MCP tools even when argumentsText and resultText exist", () => {
      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [
          makeToolEvent({
            id: "mcp-1",
            tool: "github_issue_create",
            identifier: "github_issue_create",
            stage: "error",
            status: "error",
            argumentsText: '{"repo":"aichat","title":"Bug"}',
            resultText: '{"status":403}',
            error: "Forbidden: missing write scope",
          }),
        ],
      });
      const step = vm.steps[0];
      if (step.kind === "tool") {
        const detail = extractToolDetailView(step.record);
        expect(detail.toolKind).toBe("generic");
        expect(detail.errorText).toBe("Forbidden: missing write scope");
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
      expect(summarizeReasoningText("## 分析问题\n先确认 OpenAI 的发布时间。", 1)).toBe("分析问题");
      expect(truncateLinesPreview("a\nb\nc\nd", 2, 100)).toEqual({
        preview: "a\nb…",
        isTruncated: true,
      });
    });

    it("exports CotTimeline component with backward-compatible CotTimelineProps contract", () => {
      expect(typeof CotTimeline).toBe("function");
      const sampleProps: CotTimelineProps = {
        reasoningRaw: "think",
        toolEvents: [],
        theme: {} as CotTimelineProps["theme"],
        isStreaming: false,
        defaultExpanded: false,
        reasoningDurationSeconds: 4,
        isLoadingDetail: false,
        onRequestDetail: () => {},
        canStopTools: true,
        onStopTools: () => {},
      };
      expect(sampleProps.reasoningDurationSeconds).toBe(4);
    });
  });
});
