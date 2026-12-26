import { describe, expect, it } from "vitest";

import type { ChatMessage } from "../../shared/types";
import {
  appendAssistantContent,
  appendAssistantGeneratedImages,
  appendAssistantReasoning,
  appendAssistantToolCall,
  buildComposerSkillsPayload,
  buildWorkspaceFileManifest,
  canHydrateMessageDetail,
  deriveSessionTitle,
  findReplyTargetUserId,
  formatQuotedReplyContent,
  isDefaultSessionTitle,
  mergePagedOlderMessages,
  mergeRefreshedMessages,
  mergeRefreshedWindow,
  normalizeMessage,
  resetFailedCotDetailRequests,
  resolveSessionReasoningEffort,
  resolveSkillBindingVersion,
  resolveWebSearchScope,
} from "./chat-message-utils";

const baseMessage: ChatMessage = {
  id: "assistant-1",
  sessionId: 1,
  role: "assistant",
  content: "",
  clientMessageId: null,
  createdAt: "2026-08-05T00:00:00.000Z",
};

describe("chat-message-utils", () => {
  it("ignores reasoning chunks tagged as tool progress", () => {
    const messages = [baseMessage];
    const next = appendAssistantReasoning(messages, "assistant-1", "should-not-append", {
      kind: "tool",
    });

    expect(next[0].reasoning).toBeUndefined();
  });

  it("appends content and reasoning deltas onto target assistant message", () => {
    const withReasoning = appendAssistantReasoning([baseMessage], "assistant-1", "思考中");
    const withContent = appendAssistantContent(withReasoning, "assistant-1", "最终答复");
    expect(withContent[0].reasoning).toBe("思考中");
    expect(withContent[0].content).toBe("最终答复");
    expect(withContent[0].streamStatus).toBe("streaming");
  });

  it("merges tool_call chunks into assistant toolEvents", () => {
    const withReasoning = appendAssistantReasoning([baseMessage], "assistant-1", "thinking");
    const next = appendAssistantToolCall(
      withReasoning,
      "assistant-1",
      {
        type: "tool_call",
        callId: "call-1",
        identifier: "web_search",
        stage: "start",
        status: "running",
        query: "weather",
      },
      1,
    );

    expect(next[0].toolEvents).toHaveLength(1);
    expect(next[0].toolEvents?.[0]).toMatchObject({
      callId: "call-1",
      tool: "web_search",
      query: "weather",
      details: { reasoningOffsetStart: 8 },
    });

    const merged = appendAssistantToolCall(
      next,
      "assistant-1",
      {
        type: "tool_call",
        callId: "call-1",
        identifier: "web_search",
        stage: "result",
        status: "success",
        summary: "3 hits",
      },
      1,
    );

    expect(merged[0].toolEvents).toHaveLength(1);
    expect(merged[0].toolEvents?.[0]).toMatchObject({
      callId: "call-1",
      stage: "result",
      status: "success",
      summary: "3 hits",
      details: {
        reasoningOffsetStart: 8,
        reasoningOffsetEnd: 8,
      },
    });
  });

  it("normalizes history toolEvents and streamReasoning from API payloads", () => {
    const normalized = normalizeMessage({
      ...baseMessage,
      streamReasoning: "流式思考缓存",
      toolEvents: [
        {
          id: "call-b",
          sessionId: 1,
          messageId: "assistant-1",
          tool: "web_search",
          stage: "start",
          status: "running",
          createdAt: 200,
          details: { reasoningOffsetStart: 0 },
        },
        {
          id: "call-a",
          sessionId: 1,
          messageId: "assistant-1",
          tool: "read_url",
          stage: "result",
          status: "success",
          createdAt: 100,
          details: { reasoningOffsetStart: 0 },
        },
      ],
    });

    expect(normalized.reasoning).toBe("流式思考缓存");
    expect(normalized.toolEvents?.map((event) => event.id)).toEqual(["call-a", "call-b"]);
  });

  it("appends AI generated images onto assistant message", () => {
    const updated = appendAssistantGeneratedImages([baseMessage], "assistant-1", [
      { url: "/api/artifacts/1.png", revisedPrompt: "Ink & Mist mountain" },
    ]);

    expect(updated[0].generatedImages).toEqual([
      { url: "/api/artifacts/1.png", revisedPrompt: "Ink & Mist mountain" },
    ]);
  });

  it("重新生成时定位最近一条已保存的用户消息", () => {
    const messages: ChatMessage[] = [
      { ...baseMessage, id: 11, role: "user", content: "第一问" },
      { ...baseMessage, id: 12, role: "assistant", content: "第一答" },
      { ...baseMessage, id: "group:1", role: "compressedGroup", content: "压缩历史" },
      { ...baseMessage, id: 13, role: "user", content: "第二问" },
      { ...baseMessage, id: 14, role: "assistant", content: "第二答" },
    ];

    expect(findReplyTargetUserId(messages, 14)).toBe(13);
    expect(findReplyTargetUserId(messages, 12)).toBe(11);
    expect(findReplyTargetUserId(messages, "local-assistant-1")).toBeNull();
    expect(
      findReplyTargetUserId([{ ...baseMessage, id: 21, role: "assistant", content: "孤立回复" }], 21),
    ).toBeNull();
  });

  it("优先使用服务端 parentMessageId，避免压缩历史后定位错提问", () => {
    const messages: ChatMessage[] = [
      { ...baseMessage, id: 11, role: "user", content: "更早的提问" },
      { ...baseMessage, id: 12, role: "assistant", content: "更早的回答" },
      { ...baseMessage, id: "group:1", role: "compressedGroup", content: "压缩历史" },
      { ...baseMessage, id: 14, role: "assistant", content: "压缩后的回答" },
    ];

    expect(findReplyTargetUserId(messages, 14)).toBeNull();
    expect(findReplyTargetUserId(messages, 14, 13)).toBe(13);
    expect(findReplyTargetUserId(messages, 12, 0)).toBe(11);
    expect(findReplyTargetUserId(messages, 12, Number.NaN)).toBe(11);
  });

  it("自动标题推导与默认标题判定与 Web 对齐", () => {
    expect(isDefaultSessionTitle("New Chat")).toBe(true);
    expect(isDefaultSessionTitle("新的对话")).toBe(true);
    expect(isDefaultSessionTitle("")).toBe(true);
    expect(isDefaultSessionTitle("定制标题")).toBe(false);

    expect(
      deriveSessionTitle("# 请帮我总结\n```ts\nconst a = 1\n```\n这段代码的作用是什么？"),
    ).toBe("请帮我总结 这段代码的作用是什么？");
    expect(deriveSessionTitle("a".repeat(45))).toHaveLength(30);
  });

  it("引用回复格式化成 Markdown 引用块而不是占用 replyToMessageId", () => {
    const formatted = formatQuotedReplyContent(
      { content: "第一行回答\n第二行回答" },
      "请展开说说第一行",
    );
    expect(formatted).toBe("> 引用：\n> 第一行回答\n> 第二行回答\n\n请展开说说第一行");
  });

  it("刷新列表时保留内存中的 stableKey、reasoning 与完整 toolEvents 详情", () => {
    const inMemory: ChatMessage[] = [
      {
        ...baseMessage,
        id: 42,
        stableKey: "local-assistant-1",
        streamedLocally: true,
        clientMessageId: "assistant-client-42",
        reasoning: "完整思考链",
        reasoningDurationSeconds: 12,
        toolEvents: [
          {
            id: "call-1",
            callId: "call-1",
            sessionId: 1,
            messageId: 42,
            tool: "web_search",
            stage: "result",
            status: "success",
            createdAt: 100,
            hits: [{ title: "Hit 1", url: "https://example.com" }],
            details: { reasoningOffsetStart: 3, code: "print(1)", stdout: "1" },
          },
        ],
      },
    ];
    const fromServer: ChatMessage[] = [
      {
        ...baseMessage,
        id: 42,
        clientMessageId: "assistant-client-42",
        content: "最终回答",
        reasoning: null,
        toolEvents: [
          {
            id: "call-1",
            callId: "call-1",
            sessionId: 1,
            messageId: 42,
            tool: "web_search",
            stage: "result",
            status: "success",
            createdAt: 100,
            summary: "1 hit",
          },
        ],
      },
    ];

    const merged = mergeRefreshedMessages(inMemory, fromServer);
    expect(merged).toHaveLength(1);
    expect(merged[0].stableKey).toBe("local-assistant-1");
    expect(merged[0].streamedLocally).toBe(true);
    expect(merged[0].reasoning).toBe("完整思考链");
    expect(merged[0].reasoningDurationSeconds).toBe(12);
    expect(merged[0].toolEvents?.[0].hits).toEqual([{ title: "Hit 1", url: "https://example.com" }]);
    expect(merged[0].toolEvents?.[0].details).toMatchObject({
      reasoningOffsetStart: 3,
      code: "print(1)",
      stdout: "1",
    });
  });

  it("构造 skills 载荷时正确包含 url-reader、python-runner、deep-research、scope 与会话绑定版本", () => {
    expect(
      resolveSkillBindingVersion({
        defaultVersion: { id: 99, version: "1.0.0" },
        sessionBinding: { id: 1, enabled: true, versionId: 77 },
      }),
    ).toBe(77);
    expect(
      resolveSkillBindingVersion({
        defaultVersion: { id: 0, version: "0" },
        sessionBinding: null,
      }),
    ).toBeNull();

    const payload = buildComposerSkillsPayload({
      webSearchEnabled: true,
      canUseWebSearch: true,
      pythonToolEnabled: true,
      canUsePythonTool: true,
      deepResearchEnabled: true,
      hasWorkspaceFiles: false,
      isMetasoEngine: true,
      webSearchScope: "scholar",
      systemSettings: {
        pythonToolEnable: true,
        webSearchAgentEnable: true,
        webSearchHasApiKey: true,
        webSearchEnabledEngines: ["metaso"],
        webSearchHasApiKeyMetaso: true,
        webSearchScope: "webpage",
        webSearchIncludeSummary: true,
        webSearchIncludeRaw: false,
        titleSummaryEnabled: false,
        titleSummaryMaxLength: 20,
        taskTraceEnabled: false,
        taskTraceDefaultOn: false,
        reasoningEnabled: true,
        openaiReasoningEffort: "unset",
      },
      skills: [
        {
          id: 10,
          slug: "custom-skill",
          displayName: "Custom",
          defaultVersion: { id: 99, version: "1.0.0" },
          sessionBinding: { id: 1, enabled: true, versionId: 77 },
        },
      ],
      enabledSkillIds: [10],
    });

    expect(payload).toEqual({
      builtin: ["deep-research", "web-search", "url-reader", "python-runner"],
      enabled: [{ skillId: 10, versionId: 77 }],
      overrides: {
        "web-search": {
          scope: "scholar",
          includeSummary: true,
        },
      },
    });
  });

  it("非 Metaso 显式选择的网页与图片范围都随请求发送，不被服务端默认范围覆盖", () => {
    for (const selectedScope of ["webpage", "image"] as const) {
      const resolved = resolveWebSearchScope({
        storedScope: selectedScope,
        systemScope: "scholar",
        canUseWebSearch: true,
        isMetasoEngine: false,
      });
      const payload = buildComposerSkillsPayload({
        webSearchEnabled: true,
        canUseWebSearch: true,
        pythonToolEnabled: false,
        canUsePythonTool: false,
        deepResearchEnabled: false,
        hasWorkspaceFiles: false,
        isMetasoEngine: false,
        webSearchScope: resolved,
        systemSettings: null,
        skills: [],
        enabledSkillIds: [],
      });
      expect(payload?.overrides?.["web-search"]).toEqual({ scope: selectedScope });
    }
  });

  it("刷新合并按事件 id 对齐：不同 id 共享 callId 不串并详情（ADR-0044）", () => {
    const inMemory: ChatMessage[] = [
      {
        ...baseMessage,
        id: 9,
        role: "assistant",
        content: "",
        toolEvents: [
          {
            id: "event-a",
            callId: "call-shared",
            sessionId: 1,
            messageId: 9,
            tool: "read_url",
            stage: "result",
            status: "success",
            createdAt: 10,
            resultText: "A 的正文",
            details: { reasoningOffsetStart: 1, code: "print('A')", stdout: "A" },
          },
        ],
      },
    ];
    const fromServer: ChatMessage[] = [
      {
        ...baseMessage,
        id: 9,
        content: "最终回答",
        toolEvents: [
          {
            id: "event-b",
            callId: "call-shared",
            sessionId: 1,
            messageId: 9,
            tool: "read_url",
            stage: "result",
            status: "success",
            createdAt: 20,
          },
        ],
      },
    ];

    const merged = mergeRefreshedMessages(inMemory, fromServer);
    expect(merged[0].toolEvents).toHaveLength(1);
    expect(merged[0].toolEvents?.[0].id).toBe("event-b");
    expect(merged[0].toolEvents?.[0].resultText).toBeUndefined();
    expect(merged[0].toolEvents?.[0].details).toBeUndefined();
  });

  it("有效思考强度与联网范围跟随会话/系统默认，不被非空偏好遮住", () => {
    expect(resolveSessionReasoningEffort(null, "high")).toBe("unset");
    expect(resolveSessionReasoningEffort(undefined, "high")).toBe("high");
    expect(resolveSessionReasoningEffort("low", "high")).toBe("low");
    expect(resolveSessionReasoningEffort(undefined, "unset")).toBe("unset");

    expect(
      resolveWebSearchScope({
        storedScope: "",
        systemScope: "scholar",
        canUseWebSearch: true,
        isMetasoEngine: true,
      }),
    ).toBe("scholar");
    expect(
      resolveWebSearchScope({
        storedScope: "webpage",
        systemScope: "scholar",
        canUseWebSearch: true,
        isMetasoEngine: true,
      }),
    ).toBe("webpage");
    expect(
      resolveWebSearchScope({
        storedScope: "",
        systemScope: "scholar",
        canUseWebSearch: true,
        isMetasoEngine: false,
      }),
    ).toBe("webpage");
    expect(
      resolveWebSearchScope({
        storedScope: "",
        systemScope: "",
        canUseWebSearch: true,
        isMetasoEngine: true,
      }),
    ).toBe("webpage");
    // 非 Metaso 引擎（如 DeepSeek / Tavily）允许 webpage 与 image，其它范围回落 webpage
    expect(
      resolveWebSearchScope({
        storedScope: "",
        systemScope: "image",
        canUseWebSearch: true,
        isMetasoEngine: false,
      }),
    ).toBe("image");
    expect(
      resolveWebSearchScope({
        storedScope: "image",
        systemScope: "scholar",
        canUseWebSearch: true,
        isMetasoEngine: false,
      }),
    ).toBe("image");
    const nonMetasoImagePayload = buildComposerSkillsPayload({
      webSearchEnabled: true,
      canUseWebSearch: true,
      pythonToolEnabled: false,
      canUsePythonTool: false,
      deepResearchEnabled: false,
      hasWorkspaceFiles: false,
      isMetasoEngine: false,
      webSearchScope: "image",
      systemSettings: null,
      skills: [],
      enabledSkillIds: [],
    });
    expect(nonMetasoImagePayload?.overrides?.["web-search"]).toEqual({ scope: "image" });
  });

  it("过程详情只 hydrate 一次，刷新仅重开失败项", () => {
    const requests = { 12: "loaded", 13: "loading", 14: "failed" } as const;
    expect(canHydrateMessageDetail(requests, 11)).toBe(true);
    expect(canHydrateMessageDetail(requests, 12)).toBe(false);
    expect(canHydrateMessageDetail(requests, 13)).toBe(false);
    expect(canHydrateMessageDetail(requests, 14)).toBe(false);
    expect(canHydrateMessageDetail(requests, "local-assistant-1")).toBe(false);
    expect(canHydrateMessageDetail(requests, 0)).toBe(false);
    expect(canHydrateMessageDetail(requests, 1.5)).toBe(false);

    expect(resetFailedCotDetailRequests(requests)).toEqual({ 12: "loaded", 13: "loading" });
  });

  it("刷新最新页保留已加载的更早历史，不复活窗口内被删除的回复", () => {
    const at = (minute: number) => `2026-08-05T00:${String(minute).padStart(2, "0")}:00.000Z`;
    const history: ChatMessage[] = [
      { ...baseMessage, id: 1, role: "user", content: "问1", createdAt: at(1) },
      { ...baseMessage, id: 2, role: "assistant", content: "答1", createdAt: at(2) },
      { ...baseMessage, id: 3, role: "user", content: "问2", createdAt: at(3) },
      { ...baseMessage, id: 4, role: "assistant", content: "旧答2", createdAt: at(4) },
    ];
    const refreshed: ChatMessage[] = [
      { ...baseMessage, id: 3, role: "user", content: "问2", createdAt: at(3) },
      { ...baseMessage, id: 5, role: "assistant", content: "新答2", createdAt: at(5) },
    ];

    const kept = mergeRefreshedWindow(history, refreshed, 2, 1);
    expect(kept.messages.map((message) => message.id)).toEqual([1, 2, 3, 5]);
    expect(kept.oldestLoadedPage).toBe(1);

    const latestOnly = mergeRefreshedWindow(history, refreshed, 2, 2);
    expect(latestOnly.messages.map((message) => message.id)).toEqual([3, 5]);
    expect(latestOnly.oldestLoadedPage).toBe(2);
  });

  it("分页加载更早消息并生成工作区文件清单", () => {
    const older: ChatMessage[] = [
      { ...baseMessage, id: 1, role: "user", content: "old" },
      { ...baseMessage, id: 2, role: "assistant", content: "old-ans" },
    ];
    const current: ChatMessage[] = [
      { ...baseMessage, id: 2, stableKey: "k2", role: "assistant", content: "old-ans" },
      { ...baseMessage, id: 3, role: "user", content: "new" },
    ];

    const merged = mergePagedOlderMessages(older, current);
    expect(merged.map((m) => m.id)).toEqual([1, 2, 3]);

    expect(
      buildWorkspaceFileManifest([{ originalName: "sales.csv", workspacePath: "input/sales.csv" }]),
    ).toContain("- sales.csv → /workspace/input/sales.csv");
  });
});
