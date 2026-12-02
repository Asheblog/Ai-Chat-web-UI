// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DesktopBridge, ProxyStreamEvent } from "../../shared/ipc-contract";
import type { ChatMessage, ChatSession, DesktopPreferences, DesktopSystemSettings } from "../../shared/types";
import { DesktopApiClient } from "../api/desktop-api-client";
import { DEFAULT_DESKTOP_PREFERENCES } from "../domain/preferences";
import { ChatView } from "./ChatView";

afterEach(() => {
  cleanup();
  delete (window as { aichatDesktop?: DesktopBridge }).aichatDesktop;
});

type RecordedRequest = { path: string; method: string; body?: unknown };

const session: ChatSession = {
  id: 10,
  title: "桌面端流式回归",
  createdAt: "2026-11-30T10:00:00.000Z",
  connectionId: 1,
  modelRawId: "gpt-4o",
  modelLabel: "GPT-4o",
  reasoningEnabled: true,
  reasoningEffort: "medium",
  knowledgeBaseIds: null,
  systemPrompt: null,
};

const preferences: DesktopPreferences = {
  ...DEFAULT_DESKTOP_PREFERENCES,
  desktopNotifications: false,
};

const systemSettings: DesktopSystemSettings = {
  pythonToolEnable: true,
  webSearchAgentEnable: true,
  webSearchHasApiKey: true,
  webSearchEnabledEngines: [],
  webSearchHasApiKeyMetaso: false,
  webSearchScope: "webpage",
  webSearchIncludeSummary: false,
  webSearchIncludeRaw: false,
  titleSummaryEnabled: false,
  titleSummaryMaxLength: 20,
  taskTraceEnabled: false,
  taskTraceDefaultOn: false,
  reasoningEnabled: true,
  openaiReasoningEffort: "medium",
};

const START_LINE =
  'data: {"type":"start","messageId":101,"assistantMessageId":201,"assistantClientMessageId":"srv-201"}';

function createChatHarness() {
  const requests: RecordedRequest[] = [];
  const detailRequests: string[] = [];
  const listeners = new Set<(event: ProxyStreamEvent) => void>();
  let activeStreamId: string | null = null;
  let serverMessages: ChatMessage[] = [];

  const request = vi.fn(async (req: { path: string; method?: string; body?: unknown }) => {
    requests.push({ path: req.path, method: req.method ?? "GET", body: req.body });
    if (req.path.startsWith("/api/chat/sessions/10/messages?")) {
      return {
        ok: true,
        status: 200,
        data: {
          messages: serverMessages,
          pagination: { page: 1, limit: 50, total: serverMessages.length, totalPages: 1 },
        },
      };
    }
    if (req.path === "/api/documents/session/10") return { ok: true, status: 200, data: [] };
    if (req.path === "/api/knowledge-bases") return { ok: true, status: 200, data: [] };
    if (req.path.startsWith("/api/skills/session-options")) {
      return { ok: true, status: 200, data: { items: [] } };
    }
    if (req.path === "/api/mcp/sessions/10/tools") return { ok: true, status: 200, data: [] };
    if (req.path === "/api/chat/sessions/10/messages/301/progress") {
      detailRequests.push(req.path);
      return { ok: true, status: 200, data: { message: detailedHistoryMessage } };
    }
    return { ok: true, status: 200, data: { ...session } };
  });

  const streamStart = vi.fn(async (req: { streamId: string }) => {
    activeStreamId = req.streamId;
    return { ok: true as const };
  });
  const streamAbort = vi.fn(async () => undefined);

  const bridge: DesktopBridge = {
    app: {
      getInfo: vi.fn().mockResolvedValue({ version: "1.0.0", platform: "win32", arch: "x64" }),
    },
    window: {
      setTheme: vi.fn().mockResolvedValue(undefined),
      openMoreMenu: vi.fn().mockResolvedValue(undefined),
      onMenuState: vi.fn(() => () => {}),
      onCommand: vi.fn(() => () => {}),
      onFocus: vi.fn(() => () => {}),
    },
    servers: {
      loadState: vi.fn().mockResolvedValue({ profiles: [], activeProfileId: null }),
      saveState: vi.fn().mockResolvedValue(undefined),
      probeHealth: vi.fn().mockResolvedValue({ ok: true, endpoint: "https://chat.example.com" }),
    },
    preferences: {
      load: vi.fn().mockResolvedValue(preferences),
      save: vi.fn().mockResolvedValue(undefined),
    },
    auth: {
      hasToken: vi.fn().mockResolvedValue(true),
      getCredentialStatus: vi.fn().mockResolvedValue({ status: "present", hasRefreshToken: true }),
      ensureFreshSession: vi.fn().mockResolvedValue({ status: "fresh" }),
      clearToken: vi.fn().mockResolvedValue(undefined),
      onUnauthorized: vi.fn(() => () => {}),
    },
    api: {
      request: request as unknown as DesktopBridge["api"]["request"],
      uploadMultipart: vi.fn(async () => ({ ok: true as const, status: 200, data: {} as never })),
      streamStart: streamStart as unknown as DesktopBridge["api"]["streamStart"],
      streamAbort,
      onStreamEvent: (cb) => {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
      resolveMediaUrl: (_profileId, rawUrl, endpoint) =>
        rawUrl.startsWith("/") ? `${endpoint}${rawUrl}` : rawUrl,
    },
    native: {
      openExternal: vi.fn().mockResolvedValue(true),
      copyText: vi.fn().mockResolvedValue(undefined),
      copyImageDataUrl: vi.fn().mockResolvedValue(true),
      copyRemoteImage: vi.fn().mockResolvedValue(true),
      pickImages: vi.fn().mockResolvedValue([]),
      pickDocuments: vi.fn().mockResolvedValue([]),
      saveRemoteFile: vi.fn().mockResolvedValue({ ok: false, cancelled: true }),
      saveDataUrl: vi.fn().mockResolvedValue({ ok: false, cancelled: true }),
      notify: vi.fn().mockResolvedValue(undefined),
    },
  };

  window.aichatDesktop = bridge;

  const apiClient = new DesktopApiClient({
    profileId: "srv-1",
    endpoint: "https://chat.example.com",
    bridge: bridge.api,
  });

  const emitLine = async (line: string) => {
    if (!activeStreamId) throw new Error("stream not started");
    const streamId = activeStreamId;
    await act(async () => {
      for (const listener of Array.from(listeners)) {
        listener({ streamId, type: "line", line });
      }
      await Promise.resolve();
    });
  };

  const endStream = async () => {
    if (!activeStreamId) throw new Error("stream not started");
    const streamId = activeStreamId;
    await act(async () => {
      for (const listener of Array.from(listeners)) {
        listener({ streamId, type: "end" });
      }
      await Promise.resolve();
    });
  };

  return {
    apiClient,
    bridge,
    request,
    streamStart,
    streamAbort,
    requests,
    detailRequests,
    emitLine,
    endStream,
    setServerMessages: (messages: ChatMessage[]) => {
      serverMessages = messages;
    },
    requestBodyFor: (path: string) =>
      requests.filter((item) => item.path === path).map((item) => item.body),
  };
}

function renderChatWith(harness: ReturnType<typeof createChatHarness>) {
  const onSessionUpdated = vi.fn();
  const utils = render(
    <ChatView
      apiClient={harness.apiClient}
      models={[]}
      onNewChat={() => {}}
      onSelectModel={() => {}}
      onSessionUpdated={onSessionUpdated}
      preferences={preferences}
      session={session}
      systemSettings={systemSettings}
    />,
  );
  return { ...harness, ...utils, onSessionUpdated };
}

function renderChat() {
  return renderChatWith(createChatHarness());
}

async function sendMessage(text: string) {
  fireEvent.change(screen.getByLabelText("消息输入框"), { target: { value: text } });
  fireEvent.click(screen.getByLabelText("发送消息"));
  await waitFor(() => expect(screen.getByLabelText("停止生成")).toBeInTheDocument());
}

const persistedReply: ChatMessage[] = [
  {
    id: 101,
    sessionId: 10,
    role: "user",
    content: "你好",
    clientMessageId: "local-user-1",
    createdAt: "2026-11-30T10:00:02.000Z",
  },
  {
    id: 201,
    sessionId: 10,
    role: "assistant",
    content: "收到，我是助手",
    clientMessageId: "srv-201",
    createdAt: "2026-11-30T10:00:05.000Z",
  },
];

const detailedHistoryMessage = {
  id: 301,
  sessionId: 10,
  role: "assistant",
  content: "历史回复",
  reasoning: "先分析需求，再给出结论。",
  clientMessageId: null,
  createdAt: "2026-11-29T10:00:05.000Z",
  toolEvents: [
    {
      id: "tool-hist-1",
      sessionId: 10,
      messageId: 301,
      callId: "call-hist-1",
      tool: "python_runner",
      stage: "result",
      status: "success",
      phase: "result",
      createdAt: 1700000000000,
      details: { code: "print(2)", stdout: "2" },
    },
  ],
};

describe("ChatView 桌面端流式与 F8 语义", () => {
  it("正常流式结束后保留回复，不触发取消或中断", async () => {
    const harness = renderChat();
    await waitFor(() => expect(screen.getByLabelText("消息输入框")).toBeInTheDocument());

    await sendMessage("你好");
    await waitFor(() => expect(harness.streamStart).toHaveBeenCalledTimes(1));

    await harness.emitLine(START_LINE);
    await harness.emitLine('data: {"type":"content","content":"收到"}');
    harness.setServerMessages(persistedReply);
    await harness.emitLine('data: {"type":"complete","content":"收到，我是助手"}');
    await harness.endStream();

    await waitFor(() => expect(screen.getByText("收到，我是助手")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByLabelText("发送消息")).toBeInTheDocument());

    expect(harness.requestBodyFor("/api/chat/stream/cancel")).toHaveLength(0);
    expect(harness.streamAbort).not.toHaveBeenCalled();
    const streamBody = harness.streamStart.mock.calls[0]?.[0] as { body?: Record<string, unknown> };
    expect(streamBody.body).toMatchObject({
      sessionId: 10,
      content: "你好",
      reasoningEnabled: true,
      reasoningEffort: "medium",
      saveReasoning: true,
    });
  });

  it("显式停止取消当前流并把 clientMessageId 与 messageId 上报服务端", async () => {
    const harness = renderChat();
    await waitFor(() => expect(screen.getByLabelText("消息输入框")).toBeInTheDocument());

    await sendMessage("停一下");
    await waitFor(() => expect(harness.streamStart).toHaveBeenCalledTimes(1));
    await harness.emitLine(START_LINE);
    await harness.emitLine('data: {"type":"content","content":"正在生成"}');

    fireEvent.click(screen.getByLabelText("停止生成"));

    await waitFor(() =>
      expect(harness.requestBodyFor("/api/chat/stream/cancel")).toHaveLength(1),
    );
    const cancelBody = harness.requestBodyFor("/api/chat/stream/cancel")[0] as Record<
      string,
      unknown
    >;
    expect(cancelBody).toMatchObject({ sessionId: 10, messageId: 201 });
    expect(typeof cancelBody.clientMessageId).toBe("string");
    expect(String(cancelBody.clientMessageId).length).toBeGreaterThan(0);
    expect(harness.requestBodyFor("/api/chat/stream/stop-tools")).toHaveLength(0);

    await waitFor(() => expect(screen.getByLabelText("发送消息")).toBeInTheDocument());
    // 本地只释放主进程的 SSE 转发（streamAbort），中止运行依赖上面的 cancelStream 请求。
    await waitFor(() => expect(harness.streamAbort).toHaveBeenCalledTimes(1));
  });

  it("SSE 中断后保留已生成内容并提示刷新可同步服务端结果", async () => {
    const harness = renderChat();
    await waitFor(() => expect(screen.getByLabelText("消息输入框")).toBeInTheDocument());

    await sendMessage("断线测试");
    await waitFor(() => expect(harness.streamStart).toHaveBeenCalledTimes(1));
    await harness.emitLine(START_LINE);
    await harness.emitLine('data: {"type":"content","content":"已生成一半"}');
    await harness.emitLine('data: {"type":"run_error","payload":{"message":"连接中断"}}');

    await waitFor(() => expect(screen.getByText("连接中断")).toBeInTheDocument());
    expect(screen.getByText("已生成一半")).toBeInTheDocument();
    expect(screen.getByText(/刷新消息可同步服务端已保存内容/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText("发送消息")).toBeInTheDocument());
    // 断线不触发服务端取消：执行流仍在服务端继续（F8）。
    expect(harness.requestBodyFor("/api/chat/stream/cancel")).toHaveLength(0);
  });

  it("停止工具只阻止后续工具派发，不取消正在进行的生成", async () => {
    const harness = renderChat();
    await waitFor(() => expect(screen.getByLabelText("消息输入框")).toBeInTheDocument());

    await sendMessage("跑一次 Python");
    await waitFor(() => expect(harness.streamStart).toHaveBeenCalledTimes(1));
    await harness.emitLine(START_LINE);
    await harness.emitLine(
      'data: {"type":"tool_call","tool":"python_runner","id":"tool-1","stage":"result","status":"success","phase":"result","details":{"code":"print(1)","stdout":"1"}}',
    );

    const stopToolsButton = await screen.findByLabelText("停止继续调用工具");
    fireEvent.click(stopToolsButton);

    await waitFor(() =>
      expect(harness.requestBodyFor("/api/chat/stream/stop-tools")).toHaveLength(1),
    );
    expect(harness.requestBodyFor("/api/chat/stream/stop-tools")[0]).toMatchObject({
      sessionId: 10,
      messageId: 201,
    });
    expect(harness.requestBodyFor("/api/chat/stream/cancel")).toHaveLength(0);
    expect(harness.streamAbort).not.toHaveBeenCalled();
    expect(screen.getByLabelText("停止生成")).toBeInTheDocument();

    harness.setServerMessages([
      {
        id: 101,
        sessionId: 10,
        role: "user",
        content: "跑一次 Python",
        clientMessageId: "local-user-2",
        createdAt: "2026-11-30T10:00:02.000Z",
      },
      {
        id: 201,
        sessionId: 10,
        role: "assistant",
        content: "工具已停止，继续总结",
        clientMessageId: "srv-201",
        createdAt: "2026-11-30T10:00:05.000Z",
      },
    ]);
    await harness.emitLine('data: {"type":"content","content":"工具已停止，继续总结"}');
    await harness.emitLine('data: {"type":"complete","content":"工具已停止，继续总结"}');
    await harness.endStream();
    await waitFor(() => expect(screen.getByText("工具已停止，继续总结")).toBeInTheDocument());
  });

  it("打开设置/切换会话导致的卸载只断开本地流，不隐式取消服务端运行（ADR 0052）", async () => {
    const harness = renderChat();
    await waitFor(() => expect(screen.getByLabelText("消息输入框")).toBeInTheDocument());

    await sendMessage("先别停");
    await waitFor(() => expect(harness.streamStart).toHaveBeenCalledTimes(1));
    await harness.emitLine(START_LINE);
    await harness.emitLine('data: {"type":"content","content":"还在生成"}');

    await act(async () => {
      harness.unmount();
      await Promise.resolve();
    });

    // 本地 SSE 转发被释放，服务端运行继续；只有显式停止才上报 cancelStream。
    await waitFor(() => expect(harness.streamAbort).toHaveBeenCalledTimes(1));
    expect(harness.requestBodyFor("/api/chat/stream/cancel")).toHaveLength(0);
  });

  it("深度研究计划审批：卡片读取服务端计划并提交 approve/adjust，流结束后不再可审批", async () => {
    const harness = renderChat();
    await waitFor(() => expect(screen.getByLabelText("消息输入框")).toBeInTheDocument());

    await sendMessage("帮我做一份深度研究");
    await waitFor(() => expect(harness.streamStart).toHaveBeenCalledTimes(1));
    await harness.emitLine(START_LINE);
    await harness.emitLine(
      'data: {"type":"tool_call","tool":"research_plan","id":"plan-1","stage":"start","status":"pending","phase":"pending_approval","details":{"approval":{"kind":"plan","revision":0},"plan":{"title":"采购趋势","objective":"比较三年趋势","sub_questions":[{"question":"最近一年价格如何变化？","keywords":["采购价格"]}],"estimated_tool_rounds":{"min":1,"max":2}}}}',
    );

    expect(await screen.findByText("采购趋势")).toBeInTheDocument();
    expect(screen.getByText(/最近一年价格如何变化？/)).toBeInTheDocument();

    fireEvent.click(screen.getByText("确认计划"));
    await waitFor(() =>
      expect(harness.requestBodyFor("/api/chat/stream/research-plan/respond")).toHaveLength(1),
    );
    expect(harness.requestBodyFor("/api/chat/stream/research-plan/respond")[0]).toMatchObject({
      sessionId: 10,
      toolCallId: "plan-1",
      decision: "approve",
    });

    await harness.emitLine('data: {"type":"complete","content":"研究完成"}');
    harness.setServerMessages([
      {
        id: 201,
        sessionId: 10,
        role: "assistant",
        content: "研究完成",
        clientMessageId: "srv-201",
        createdAt: "2026-11-30T10:00:05.000Z",
      },
    ]);
    await harness.endStream();
    await waitFor(() => expect(screen.getByText("研究完成")).toBeInTheDocument());
    // ADR 0052：审批注册表随 SSE 生命周期结束，流结束后不再提供审批入口。
    expect(screen.queryByText("确认计划")).not.toBeInTheDocument();
  });

  it("历史消息按 F6 先给摘要，首次展开补拉过程详情且只请求一次", async () => {
    const harness = createChatHarness();
    harness.setServerMessages([
      {
        id: 301,
        sessionId: 10,
        role: "assistant",
        content: "历史回复",
        reasoning: "先分析需求，再给出结论。",
        clientMessageId: null,
        createdAt: "2026-11-29T10:00:05.000Z",
      },
    ]);

    renderChatWith(harness);
    await waitFor(() => expect(screen.getByText("历史回复")).toBeInTheDocument());

    const openButton = await screen.findByLabelText(/展开过程/);
    fireEvent.click(openButton);
    await waitFor(() => expect(harness.detailRequests).toHaveLength(1));

    const collapseButton = screen.getByLabelText("收起过程");
    fireEvent.click(collapseButton);
    fireEvent.click(screen.getByLabelText(/展开过程/));
    await act(async () => {
      await Promise.resolve();
    });
    expect(harness.detailRequests).toHaveLength(1);
  });
});