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
  buildCompressedGroupView,
  buildCotTimelineViewModel,
  collectRecordDescendants,
  createInitialExpandState,
  extractToolDetailView,
  formatDisplayHost,
  formatDurationShort,
  formatMessageTime,
  isSafeExternalUrl,
  resolveCompressedRoleLabel,
  resolveItemExpanded,
  resolveTimelineLevel,
  shouldRequestCotDetail,
  summarizeReasoningText,
  toggleAllItemsExpanded,
  toggleSingleItemExpanded,
  toggleTimelineCollapsed,
  truncateLinesPreview,
  REASONING_SUMMARY_MAX_LENGTH,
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
    it("defaults to a single summary when the mobile preference is off", () => {
      const state = createInitialExpandState();
      expect(resolveTimelineLevel(state, false)).toBe("collapsed");
    });

    it("resolves defaultExpanded=true to outline for both streaming and completed, expanding reasoning only", () => {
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
      expect(state).toEqual({ timelineLevel: null, allItemsDefault: null, itemExpanded: {} });
      expect(resolveTimelineLevel(state, true)).toBe("outline");

      // Reasoning expands by default when defaultExpanded=true; completed tool & toolGroup stay compact; in_flight autoExpands
      expect(
        resolveItemExpanded(state, "r:0", vm.autoExpandKeys.has("r:0"), true, vm.reasoningKeys.has("r:0")),
      ).toBe(true);
      expect(
        resolveItemExpanded(state, "r:5", vm.autoExpandKeys.has("r:5"), true, vm.reasoningKeys.has("r:5")),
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

    it("reacts immediately to defaultExpanded flips on un-toggled state while preserving manual choice", () => {
      const untouched = createInitialExpandState();
      expect(resolveTimelineLevel(untouched, false)).toBe("collapsed");
      expect(resolveTimelineLevel(untouched, true)).toBe("outline");

      // User manually opens while defaultExpanded=false -> stays open even if setting stays false
      const manuallyOpened = toggleTimelineCollapsed(untouched, false).nextState;
      expect(resolveTimelineLevel(manuallyOpened, false)).toBe("outline");
      expect(resolveTimelineLevel(manuallyOpened, true)).toBe("outline");

      // User manually closes while defaultExpanded=true -> stays collapsed even while setting is true
      const manuallyClosed = toggleTimelineCollapsed(untouched, true).nextState;
      expect(resolveTimelineLevel(manuallyClosed, true)).toBe("collapsed");
      expect(resolveTimelineLevel(manuallyClosed, false)).toBe("collapsed");
    });

    it("handles toggleAllItemsExpanded and toggleSingleItemExpanded with defaultExpanded=true and mixed steps", () => {
      const keys = ["r:0", "op:tool-1"];
      const autoKeys = new Set<string>();
      const reasoningKeys = new Set<string>(["r:0"]);
      let state = createInitialExpandState();

      // Initially r:0 is expanded via defaultExpanded+isReasoning, op:tool-1 is compact
      expect(resolveItemExpanded(state, "r:0", false, true, true)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-1", false, true)).toBe(false);
      expect(areAllItemsExpanded(state, keys, autoKeys, true, reasoningKeys)).toBe(false);

      // If only reasoning exists, areAllItemsExpanded is already true -> button offers 全部收起
      expect(areAllItemsExpanded(state, ["r:0"], autoKeys, true, reasoningKeys)).toBe(true);

      // Click 全部展开 on mixed steps -> expands all
      state = toggleAllItemsExpanded(state, keys, autoKeys, true, reasoningKeys);
      expect(areAllItemsExpanded(state, keys, autoKeys, true, reasoningKeys)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-1", false, true)).toBe(true);

      // Click 全部收起 -> collapses all (including reasoning)
      state = toggleAllItemsExpanded(state, keys, autoKeys, true, reasoningKeys);
      expect(areAllItemsExpanded(state, keys, autoKeys, true, reasoningKeys)).toBe(false);
      expect(resolveItemExpanded(state, "r:0", false, true, true)).toBe(false);
      expect(resolveItemExpanded(state, "op:tool-1", false, true)).toBe(false);

      // Single-step toggle on reasoning re-expands only r:0
      state = toggleSingleItemExpanded(state, "r:0", false, true, true);
      expect(resolveItemExpanded(state, "r:0", false, true, true)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-1", false, true)).toBe(false);
    });

    it("requests details only for visible, non-streaming timelines with a request available", () => {
      const open = { isOpen: true, isStreaming: false, canRequestDetail: true, didRequestOnOpen: false };
      const whenUnavailable = shouldRequestCotDetail({ ...open, canRequestDetail: false });
      expect(whenUnavailable.shouldRequest).toBe(false);
      expect(whenUnavailable.nextDidRequestOnOpen).toBe(false);
      const afterFailure = shouldRequestCotDetail({ ...open, canRequestDetail: false, didRequestOnOpen: true });
      expect(shouldRequestCotDetail({ ...open, didRequestOnOpen: afterFailure.nextDidRequestOnOpen }).shouldRequest).toBe(true);
      expect(shouldRequestCotDetail(open).shouldRequest).toBe(true);
      expect(shouldRequestCotDetail({ ...open, isStreaming: true }).shouldRequest).toBe(false);
      expect(shouldRequestCotDetail({ ...open, isOpen: false }).shouldRequest).toBe(false);
    });

    it("does not hydrate an automatically opened live reply, but allows a manual open", () => {
      const open = {
        isOpen: true,
        isStreaming: false,
        canRequestDetail: true,
        didRequestOnOpen: false,
        autoRequestDetail: false,
        manuallyOpened: false,
      };
      expect(shouldRequestCotDetail(open).shouldRequest).toBe(false);
      expect(shouldRequestCotDetail({ ...open, manuallyOpened: true }).shouldRequest).toBe(true);
    });

    it("keeps step controls separate from the manual timeline open state", () => {
      const keys = ["r:0"];
      const initial = createInitialExpandState();
      const collapsedItems = toggleAllItemsExpanded(initial, keys, new Set(), true, new Set(keys));
      expect(collapsedItems.timelineLevel).toBeNull();
      expect(collapsedItems.allItemsDefault).toBe(false);
    });

    it("fires didExpand=true only when opening from collapsed", () => {
      const initial = createInitialExpandState();
      const opened = toggleTimelineCollapsed(initial, false);
      expect(opened.didExpand).toBe(true);
      expect(resolveTimelineLevel(opened.nextState, false)).toBe("outline");

      const closed = toggleTimelineCollapsed(opened.nextState, false);
      expect(closed.didExpand).toBe(false);
      expect(resolveTimelineLevel(closed.nextState, false)).toBe("collapsed");
    });

    it("toggling one item after 全部展开 does NOT snap other items back to collapsed", () => {
      const keys = ["r:0", "op:tool-1", "op:tool-2"];
      const autoKeys = new Set<string>();
      const reasoningKeys = new Set<string>(["r:0"]);
      let state = createInitialExpandState();

      // Click 全部展开
      state = toggleAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys);
      expect(areAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys)).toBe(true);
      expect(resolveItemExpanded(state, "r:0", false, false, true)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-1", false, false)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-2", false, false)).toBe(true);

      // Toggle ONLY op:tool-1 to collapse it
      state = toggleSingleItemExpanded(state, "op:tool-1", false, false, false);
      expect(resolveItemExpanded(state, "op:tool-1", false, false)).toBe(false);
      // Other items MUST stay expanded!
      expect(resolveItemExpanded(state, "r:0", false, false, true)).toBe(true);
      expect(resolveItemExpanded(state, "op:tool-2", false, false)).toBe(true);
      expect(areAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys)).toBe(false);

      // Click 全部展开 again -> expands all including op:tool-1
      state = toggleAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys);
      expect(areAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys)).toBe(true);

      // Click 全部收起 -> collapses all
      state = toggleAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys);
      expect(areAllItemsExpanded(state, keys, autoKeys, false, reasoningKeys)).toBe(false);
      expect(resolveItemExpanded(state, "r:0", false, false, true)).toBe(false);
      expect(resolveItemExpanded(state, "op:tool-1", false, false)).toBe(false);

      // Expand single item -> only that item opens
      state = toggleSingleItemExpanded(state, "op:tool-2", false, false, false);
      expect(resolveItemExpanded(state, "op:tool-2", false, false)).toBe(true);
      expect(resolveItemExpanded(state, "r:0", false, false, true)).toBe(false);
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
      // 与 Web 的 reasoning-summary 同规则：剥掉标题/强调标记，跳过过短的段意行。
      expect(summarizeReasoningText("## 分析问题\n先确认 OpenAI 的发布时间。", 1)).toBe(
        "先确认 OpenAI 的发布时间",
      );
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

  describe("过程时间线身份与嵌套（record.id / parentCallId）", () => {
    it("同偏移新增更早的搜索时分组 key 不变，用户已展开的卡片不会被打断", () => {
      const atOffset = (id: string, createdAt: number) =>
        makeToolEvent({
          id,
          callId: `call-${id}`,
          createdAt,
          query: `${id} query`,
          details: { reasoningOffsetStart: 5 },
        });

      const before = buildCotTimelineViewModel({
        reasoningRaw: "thinking...",
        toolEvents: [atOffset("s1", 1000), atOffset("s2", 2000)],
      });
      const after = buildCotTimelineViewModel({
        reasoningRaw: "thinking...",
        toolEvents: [atOffset("s0", 500), atOffset("s1", 1000), atOffset("s2", 2000)],
      });

      const beforeGroup = before.steps.find((step) => step.kind === "toolGroup");
      const afterGroup = after.steps.find((step) => step.kind === "toolGroup");
      expect(beforeGroup?.key).toBe("grp:web_search:5");
      expect(afterGroup?.key).toBe(beforeGroup?.key);

      // 场景确实换了分组首条记录，旧实现（key 含首条 record.id）会在这里换 key。
      if (beforeGroup?.kind === "toolGroup" && afterGroup?.kind === "toolGroup") {
        expect(beforeGroup.items[0].record.id).toBe("s1");
        expect(afterGroup.items[0].record.id).toBe("s0");
      }
    });

    it("详情入口按 record.id 取全部后代，多级嵌套不丢孙步骤且 key 唯一", () => {
      const parent = makeToolEvent({
        id: "p1",
        callId: "call-p",
        tool: "web_search",
        identifier: "web_search",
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

      expect(vm.steps).toHaveLength(1);
      const step = vm.steps[0];
      expect(step.kind).toBe("tool");
      if (step.kind !== "tool") return;

      expect(step.record.id).toBe("p1");
      // 卡片内联与详情弹窗共用同一份后代集合（深度优先，保序）。
      expect(step.children.map((record) => record.id)).toEqual(["c1", "g1"]);
      expect(collectRecordDescendants("c1", vm.index).map((record) => record.id)).toEqual(["g1"]);
      expect(collectRecordDescendants("g1", vm.index)).toHaveLength(0);

      const keys = [step.key, ...step.children.map((record) => record.id)];
      expect(new Set(keys).size).toBe(keys.length);
    });

    it("同一 callId 的两条独立记录不会因为事件缺失而共用 key", () => {
      const withId = makeToolEvent({ id: "real-id", callId: "shared-call", details: { reasoningOffsetStart: 0 } });
      const anonymous = makeToolEvent({ id: undefined, callId: "shared-call", createdAt: 1700000000001 });
      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [withId, anonymous],
      });

      const stepKeys = vm.steps.map((step) => step.key);
      expect(new Set(stepKeys).size).toBe(stepKeys.length);
      // 身份只来自台账 id：匿名副本按 call:<callId> 派生，仍与真实 id 不同。
      const ids = vm.index.records.map((record) => record.id);
      expect(new Set(ids).size).toBe(ids.length);
    });
  });

  describe("过程摘要口径（父调用 / 子任务）", () => {
    it("顶栏只报父调用，子任务与命中单独成行，不再并排两个搜索次数", () => {
      const parent = makeToolEvent({
        id: "p1",
        callId: "call-p",
        query: "OpenAI 2026",
        details: { reasoningOffsetStart: 6 },
      });
      const children = [1, 2].map((n) =>
        makeToolEvent({
          id: `c${n}`,
          callId: `call-c${n}`,
          query: `sub ${n}`,
          details: { parentCallId: "call-p", reasoningOffsetStart: 6 },
          hits: [{ title: `Hit ${n}`, url: `https://example.com/${n}` }],
        }),
      );

      const { summaryView } = buildCotTimelineViewModel({
        reasoningRaw: "先检索再回答。",
        toolEvents: [parent, ...children],
        reasoningDurationSeconds: 3,
      });

      expect(summaryView.headline).toContain("思考 3s");
      expect(summaryView.headline).toContain("联网搜索 1 次");
      expect(summaryView.subline).toContain("子任务 2 次");
      expect(summaryView.subline).not.toContain("搜索 3 次");

      // 无障碍名称只数渲染出来的步骤：纯工具消息是 1 步，不是 3 条事件。
      const toolsOnly = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [parent, ...children],
      });
      expect(toolsOnly.steps).toHaveLength(1);
      expect(toolsOnly.summaryView.ariaLabel).toContain("联网搜索 1 次");
      expect(toolsOnly.summaryView.ariaLabel).toContain("过程 1 步");
      expect(toolsOnly.summaryView.ariaLabel).toContain("子任务 2 次");
    });

    it("只有耗时、没有推理文本时仍保留一行思考摘要，不渲染空过程", () => {
      const vm = buildCotTimelineViewModel({
        reasoningRaw: "",
        toolEvents: [],
        reasoningDurationSeconds: 4,
      });
      expect(vm.hasContent).toBe(true);
      expect(vm.steps).toHaveLength(0);
      expect(vm.summaryView.headline).toBe("思考 4s");
      expect(vm.summaryView.ariaLabel).toContain("思考 4s");

      expect(buildCotTimelineViewModel({ reasoningRaw: "", toolEvents: [] }).hasContent).toBe(false);
    });
  });

  describe("推理段标题（≤30 个 Unicode 码点）", () => {
    const codepointLength = (value: string) => Array.from(value).length;

    it("长段落按码点收进预算，含省略号不超过 30", () => {
      const title = summarizeReasoningText("这是一个非常长的推理句子".repeat(6), 1);
      expect(codepointLength(title)).toBeLessThanOrEqual(REASONING_SUMMARY_MAX_LENGTH);
      expect(REASONING_SUMMARY_MAX_LENGTH).toBe(30);
      expect(title.endsWith("…")).toBe(true);
    });

    it("emoji 按码点计数，不会被 UTF-16 单元算成两倍", () => {
      const title = summarizeReasoningText("😀".repeat(40), 1);
      expect(codepointLength(title)).toBeLessThanOrEqual(REASONING_SUMMARY_MAX_LENGTH);
      expect(title.endsWith("…")).toBe(true);
    });

    it("剥掉 Markdown 标记与句首应答词", () => {
      expect(summarizeReasoningText("好的，**先查一下**官方文档的更新时间。", 1)).toBe(
        "先查一下官方文档的更新时间",
      );
    });

    it("没有可用正文时退回首个代码行，再没有才用位置占位", () => {
      expect(summarizeReasoningText("```python\ncompute_total(items)\n```", 1)).toBe(
        "compute_total(items)",
      );
      expect(summarizeReasoningText("   ", 3)).toBe("第 3 段推理");
    });
  });

  describe("上下文压缩组语义（compressedGroup）", () => {
    it("用后端 persisted 的 expanded 做初始展开态，并按真实条目计数", () => {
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
      expect(view.items.map((item) => item.content)).toEqual(["问题一", "回答一"]);
      expect(new Set(view.items.map((item) => item.key)).size).toBe(2);
    });

    it("缺失条目时退回 metadata.compressedCount，未投影 expanded 时保持收起", () => {
      const view = buildCompressedGroupView({ metadata: { compressedCount: "6" } });
      expect(view.count).toBe(6);
      expect(view.initialExpanded).toBe(false);
      expect(view.items).toHaveLength(0);
    });

    it("角色标签回落为「消息」，不把未知角色原样塞进 UI", () => {
      expect(resolveCompressedRoleLabel("user")).toBe("用户");
      expect(resolveCompressedRoleLabel("assistant")).toBe("助手");
      expect(resolveCompressedRoleLabel("system")).toBe("系统");
      expect(resolveCompressedRoleLabel("  ")).toBe("消息");
      expect(resolveCompressedRoleLabel("tool")).toBe("tool");
    });

    it("消息时间标签当天只给时分，非法时间给空串", () => {
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      expect(formatMessageTime(now.toISOString())).toBe(
        `${pad(now.getHours())}:${pad(now.getMinutes())}`,
      );
      expect(formatMessageTime("not-a-date")).toBe("");
      expect(formatMessageTime(null)).toBe("");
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
