import { describe, expect, it, vi } from "vitest";

import type { DesktopBridge, ProxyStreamEvent } from "../../shared/ipc-contract";
import type { ChatStreamChunk } from "../../shared/types";
import {
  DesktopApiClient,
  DesktopApiError,
  UnauthorizedApiError,
} from "./desktop-api-client";

type MockApiBridge = DesktopBridge["api"] & {
  emitStreamEvent: (event: ProxyStreamEvent) => void;
};

function createMockApiBridge(overrides: Partial<DesktopBridge["api"]> = {}): MockApiBridge {
  const listeners = new Set<(event: ProxyStreamEvent) => void>();
  const defaultRequest = vi.fn(async () => ({
    ok: true as const,
    status: 200,
    data: {} as never,
  })) as unknown as DesktopBridge["api"]["request"];
  const defaultUpload = vi.fn(async () => ({
    ok: true as const,
    status: 200,
    data: {} as never,
  })) as unknown as DesktopBridge["api"]["uploadMultipart"];
  return {
    request: defaultRequest,
    uploadMultipart: defaultUpload,
    streamStart: vi.fn(async () => ({ ok: true as const })),
    streamAbort: vi.fn(async () => undefined),
    onStreamEvent: vi.fn((cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }),
    resolveMediaUrl: vi.fn((profileId, rawUrl, endpoint, authEpoch) => {
      if (!rawUrl) return "";
      if (/^(?:data:|blob:)/i.test(rawUrl)) return rawUrl;
      const target = /^(?:https?:)/i.test(rawUrl)
        ? rawUrl
        : rawUrl.startsWith("/")
          ? `${endpoint}${rawUrl}`
          : `${endpoint}/${rawUrl}`;
      const epochSuffix = authEpoch ? `&authEpoch=${encodeURIComponent(authEpoch)}` : "";
      return `aichat-media://asset?profileId=${encodeURIComponent(profileId)}&url=${encodeURIComponent(target)}${epochSuffix}`;
    }),
    emitStreamEvent: (event) => {
      for (const listener of Array.from(listeners)) {
        listener(event);
      }
    },
    ...overrides,
  };
}

describe("DesktopApiClient", () => {
  it("login 成功返回 session；401 登录失败不触发 onUnauthorized", async () => {
    const onUnauthorized = vi.fn();
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
          signedIn: true,
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        message: "Invalid credentials",
        unauthorized: false,
      });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com/",
      bridge: createMockApiBridge({ request }),
      onUnauthorized,
    });

    await expect(client.login("alice", "pw")).resolves.toEqual({
      user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
    });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: "p1",
        endpoint: "https://chat.example.com",
        path: "/api/auth/login",
        method: "POST",
        authenticated: false,
      }),
    );

    await expect(client.login("alice", "wrong")).rejects.toThrow("Invalid credentials");
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("login 要求 user 与主进程盖章的 signedIn：缺任一项都按失败处理，且不回传令牌字段", async () => {
    const dave = { id: 4, username: "dave", role: "USER", status: "ACTIVE" };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, data: { signedIn: true } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { user: dave } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { user: dave, signedIn: false } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { user: dave, signedIn: true } });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request: request as never }),
    });

    await expect(client.login("alice", "pw")).rejects.toThrow("登录响应缺少认证信息");
    // 主进程未盖章（未保存令牌）时不得把响应挂成已登录会话。
    await expect(client.login("dave", "pw")).rejects.toThrow("登录响应缺少认证信息");
    await expect(client.login("dave", "pw")).rejects.toThrow("登录响应缺少认证信息");

    const session = await client.login("dave", "pw");
    expect(session).toEqual({ user: dave });
    expect(Object.keys(session)).toEqual(["user"]);
  });

  it("register 区分立即登录与等待审批", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          user: { id: 2, username: "bob", role: "USER", status: "ACTIVE" },
          signedIn: true,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          user: { id: 3, username: "carol", role: "USER", status: "PENDING" },
          signedIn: false,
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          user: { id: 5, username: "erin", role: "USER", status: "ACTIVE" },
        },
      });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request }),
    });

    await expect(client.register("bob", "pw")).resolves.toEqual({
      kind: "signed-in",
      session: {
        user: { id: 2, username: "bob", role: "USER", status: "ACTIVE" },
      },
    });

    await expect(client.register("carol", "pw")).resolves.toEqual({
      kind: "pending",
      user: { id: 3, username: "carol", role: "USER", status: "PENDING" },
      message: "注册已提交，请等待管理员审批后再登录。",
    });

    // 缺少 signedIn 标记时按等待审批处理，不回退到任何令牌存在性判定。
    await expect(client.register("erin", "pw")).resolves.toEqual({
      kind: "pending",
      user: { id: 5, username: "erin", role: "USER", status: "ACTIVE" },
      message: "注册已提交，请等待管理员审批后再登录。",
    });
  });

  it("getSystemSettings 对 403/404 返回 null，对 500 抛出 DesktopApiError 并保留字段归一化", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          python_tool_enable: true,
          web_search_agent_enable: true,
          web_search_has_api_key_metaso: true,
          web_search_enabled_engines: ["metaso", "tavily"],
          web_search_scope: "scholar",
          title_summary_max_length: 99,
          reasoning_effort_fallback: "max",
        },
      })
      .mockResolvedValueOnce({ ok: false, status: 403, message: "Forbidden" })
      .mockResolvedValueOnce({ ok: false, status: 404, message: "Not Found" })
      .mockResolvedValueOnce({ ok: false, status: 500, message: "Internal error" });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request }),
    });

    const settings = await client.getSystemSettings();
    expect(settings).toMatchObject({
      pythonToolEnable: true,
      webSearchAgentEnable: true,
      webSearchHasApiKey: true,
      webSearchEnabledEngines: ["metaso", "tavily"],
      webSearchScope: "scholar",
      titleSummaryMaxLength: 50,
      openaiReasoningEffort: "max",
    });
    expect(settings?.ragEnabled).toBeUndefined();
    expect(settings?.knowledgeBaseEnabled).toBeUndefined();

    await expect(client.getSystemSettings()).resolves.toBeNull();
    await expect(client.getSystemSettings()).resolves.toBeNull();
    await expect(client.getSystemSettings()).rejects.toMatchObject({
      name: "DesktopApiError",
      status: 500,
      message: "Internal error",
    });
  });

  it("streamMessage 解析 SSE 行序列、忽略 : ping、正常完成时不发送 streamAbort", async () => {
    const bridge = createMockApiBridge();
    bridge.streamStart = vi.fn(async ({ streamId }) => {
      queueMicrotask(() => {
        bridge.emitStreamEvent({
          streamId: "other-stream",
          type: "line",
          line: 'data: {"type":"content","content":"ignored"}',
        });
        bridge.emitStreamEvent({
          streamId,
          type: "line",
          line: 'data: {"type":"start","assistantMessageId":42}',
        });
        bridge.emitStreamEvent({ streamId, type: "line", line: ": ping" });
        bridge.emitStreamEvent({
          streamId,
          type: "line",
          line: 'data: {"type":"content","content":"你好"}',
        });
        bridge.emitStreamEvent({
          streamId,
          type: "line",
          line: 'data: {"type":"complete","content":"你好"}',
        });
        bridge.emitStreamEvent({ streamId, type: "line", line: "data: [DONE]" });
        bridge.emitStreamEvent({ streamId, type: "end", completed: true });
      });
      return { ok: true as const };
    });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge,
    });

    const chunks: ChatStreamChunk[] = [];
    for await (const chunk of client.streamMessage({
      body: { sessionId: 5, content: "hi", clientMessageId: "cid-1" },
    })) {
      chunks.push(chunk);
    }

    expect(chunks).toEqual([
      {
        type: "start",
        messageId: null,
        assistantMessageId: 42,
        assistantClientMessageId: null,
      },
      { type: "content", content: "你好" },
      { type: "complete", content: "你好" },
    ]);
    expect(bridge.streamAbort).not.toHaveBeenCalled();
  });

  it("streamMessage 处理发起前中止与流中途 AbortSignal 中止（不误报为网络错误）", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const bridge = createMockApiBridge();
    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge,
    });

    await expect(async () => {
      for await (const _chunk of client.streamMessage({
        body: { sessionId: 1, content: "hi", clientMessageId: "c1" },
        signal: preAborted.signal,
      })) {
        // noop
      }
    }).rejects.toMatchObject({ name: "AbortError" });
    expect(bridge.streamStart).not.toHaveBeenCalled();
    expect(bridge.streamAbort).not.toHaveBeenCalled();

    const midController = new AbortController();
    const midBridge = createMockApiBridge();
    midBridge.streamStart = vi.fn(async ({ streamId }) => {
      queueMicrotask(() => {
        midBridge.emitStreamEvent({
          streamId,
          type: "line",
          line: 'data: {"type":"content","content":"partial"}',
        });
      });
      return { ok: true as const };
    });
    midBridge.streamAbort = vi.fn(async (streamId) => {
      midBridge.emitStreamEvent({
        streamId,
        type: "error",
        status: null,
        message: "Aborted",
      });
    });

    const midClient = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: midBridge,
    });

    const received: ChatStreamChunk[] = [];
    await expect(async () => {
      for await (const chunk of midClient.streamMessage({
        body: { sessionId: 1, content: "hi", clientMessageId: "c2" },
        signal: midController.signal,
      })) {
        received.push(chunk);
        midController.abort();
      }
    }).rejects.toMatchObject({ name: "AbortError" });
    expect(received).toEqual([{ type: "content", content: "partial" }]);
    expect(midBridge.streamAbort).toHaveBeenCalledTimes(1);
  });

  it("streamMessage 处理 SSE error chunk、不完整流中断与 401 unauthorized 回调", async () => {
    const onUnauthorized = vi.fn();

    // 1) SSE error chunk 应向上产出而非抛中断错误
    const errChunkBridge = createMockApiBridge();
    errChunkBridge.streamStart = vi.fn(async ({ streamId }) => {
      queueMicrotask(() => {
        errChunkBridge.emitStreamEvent({
          streamId,
          type: "line",
          line: 'data: {"type":"error","error":"模型额度不足","suggestion":"请检查配额"}',
        });
      });
      return { ok: true as const };
    });
    const client1 = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: errChunkBridge,
      onUnauthorized,
    });
    const errChunks: ChatStreamChunk[] = [];
    for await (const chunk of client1.streamMessage({
      body: { sessionId: 1, content: "hi", clientMessageId: "c3" },
    })) {
      errChunks.push(chunk);
    }
    expect(errChunks).toEqual([
      {
        type: "error",
        error: "模型额度不足",
        errorType: undefined,
        suggestion: "请检查配额",
      },
    ]);

    // 2) 未收到 complete/error 且流关闭 -> 抛出中断错误
    const incompleteBridge = createMockApiBridge();
    incompleteBridge.streamStart = vi.fn(async ({ streamId }) => {
      queueMicrotask(() => {
        incompleteBridge.emitStreamEvent({
          streamId,
          type: "line",
          line: 'data: {"type":"content","content":"半截"}',
        });
        incompleteBridge.emitStreamEvent({ streamId, type: "end", completed: false });
      });
      return { ok: true as const };
    });
    const client2 = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: incompleteBridge,
    });
    await expect(async () => {
      for await (const _chunk of client2.streamMessage({
        body: { sessionId: 1, content: "hi", clientMessageId: "c4" },
      })) {
        // noop
      }
    }).rejects.toThrow("流式回复已中断，请重试。");

    // 3) 401 streamStart & 401 stream error event -> 触发 onUnauthorized 并抛 UnauthorizedApiError
    const unauthStartBridge = createMockApiBridge({
      streamStart: vi.fn(async () => ({
        ok: false as const,
        status: 401,
        message: "Token expired",
        unauthorized: true,
      })),
    });
    const client3 = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: unauthStartBridge,
      onUnauthorized,
    });
    await expect(async () => {
      for await (const _chunk of client3.streamMessage({
        body: { sessionId: 1, content: "hi", clientMessageId: "c5" },
      })) {
        // noop
      }
    }).rejects.toBeInstanceOf(UnauthorizedApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    const unauthMidBridge = createMockApiBridge();
    unauthMidBridge.streamStart = vi.fn(async ({ streamId }) => {
      queueMicrotask(() => {
        unauthMidBridge.emitStreamEvent({
          streamId,
          type: "error",
          status: 401,
          message: "Session invalidated",
          unauthorized: true,
        });
      });
      return { ok: true as const };
    });
    const client4 = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: unauthMidBridge,
      onUnauthorized,
    });
    await expect(async () => {
      for await (const _chunk of client4.streamMessage({
        body: { sessionId: 1, content: "hi", clientMessageId: "c6" },
      })) {
        // noop
      }
    }).rejects.toBeInstanceOf(UnauthorizedApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(2);
  });

  it("支持 uploadDocument、uploadWorkspaceFile、respondToResearchPlan 与 resolveMediaUrl", async () => {
    const onUnauthorized = vi.fn();
    const uploadMultipart = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { documentId: 9, filename: "notes.pdf", originalName: "notes.pdf" },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: {
          filename: "data.csv",
          originalName: "data.csv",
          mimeType: "text/csv",
          fileSize: 128,
          workspacePath: "input/data.csv",
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        message: "Unauthorized",
        unauthorized: true,
      });

    const request = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { sessionId: 5, toolCallId: "call-plan-1", revision: 1 },
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        data: { sessionId: 5, toolCallId: "call-plan-1", revision: 2 },
      });

    const bridge = createMockApiBridge({ uploadMultipart, request });
    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      allowInsecure: false,
      bridge,
      onUnauthorized,
    });

    await expect(
      client.uploadDocument({ name: "notes.pdf", mimeType: "application/pdf", base64: "JVBERg==" }, 5),
    ).resolves.toEqual({ documentId: 9, filename: "notes.pdf", originalName: "notes.pdf" });
    expect(uploadMultipart).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        path: "/api/documents/upload",
        fields: { sessionId: "5" },
        authenticated: true,
      }),
    );

    await expect(
      client.uploadWorkspaceFile(5, { name: "data.csv", mimeType: "text/csv", base64: "YSxi" }),
    ).resolves.toMatchObject({ workspacePath: "input/data.csv" });
    expect(uploadMultipart).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        path: "/api/chat/sessions/5/files",
        authenticated: true,
      }),
    );

    await expect(
      client.uploadWorkspaceFile(5, { name: "data.csv", base64: "YSxi" }),
    ).rejects.toBeInstanceOf(UnauthorizedApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    await expect(client.respondToResearchPlan(5, "call-plan-1", "approve")).resolves.toEqual({
      sessionId: 5,
      toolCallId: "call-plan-1",
      revision: 1,
    });
    expect(request).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        path: "/api/chat/stream/research-plan/respond",
        body: { sessionId: 5, toolCallId: "call-plan-1", decision: "approve" },
      }),
    );

    await client.respondToResearchPlan(5, "call-plan-1", "adjust", "补充对比");
    expect(request).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        path: "/api/chat/stream/research-plan/respond",
        body: {
          sessionId: 5,
          toolCallId: "call-plan-1",
          decision: "adjust",
          feedback: "补充对比",
        },
      }),
    );

    expect(client.resolveMediaUrl("data:image/png;base64,AA==")).toBe("data:image/png;base64,AA==");
    expect(client.resolveMediaUrl("/api/artifacts/1.png")).toBe(
      "aichat-media://asset?profileId=p1&url=https%3A%2F%2Fchat.example.com%2Fapi%2Fartifacts%2F1.png",
    );

    const noBridgeClient = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com/sub",
    });
    expect(noBridgeClient.resolveMediaUrl("/api/artifacts/1.png")).toBe(
      "https://chat.example.com/sub/api/artifacts/1.png",
    );
    expect(noBridgeClient.resolveMediaUrl("chat-images/1.png")).toBe(
      "https://chat.example.com/sub/chat-images/1.png",
    );
    expect(noBridgeClient.resolveMediaUrl("")).toBe("");
    expect(noBridgeClient.resolveMediaUrl("aichat-media://asset?url=x")).toBe(
      "aichat-media://asset?url=x",
    );
    await expect(noBridgeClient.getAppInfo()).rejects.toBeInstanceOf(DesktopApiError);
  });

  it("streamMessage 支持 chunk 事件、streamStart 期间中止，以及 getBranding/getMessageProgress/stopTools/cancelStream", async () => {
    // 1) streamStart 等待期间触发 abort -> 抛 AbortError 且发送 streamAbort
    const startAbortController = new AbortController();
    const startAbortBridge = createMockApiBridge({
      streamStart: vi.fn(async () => {
        startAbortController.abort();
        return { ok: true as const };
      }),
    });
    const startAbortClient = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: startAbortBridge,
    });
    await expect(async () => {
      for await (const _chunk of startAbortClient.streamMessage({
        body: { sessionId: 1, content: "hi", clientMessageId: "c-abort" },
        signal: startAbortController.signal,
      })) {
        // noop
      }
    }).rejects.toMatchObject({ name: "AbortError" });
    expect(startAbortBridge.streamAbort).toHaveBeenCalledTimes(1);

    // 2) 直接收到 ProxyStreamEvent chunk 类型
    const chunkBridge = createMockApiBridge();
    chunkBridge.streamStart = vi.fn(async ({ streamId }) => {
      queueMicrotask(() => {
        chunkBridge.emitStreamEvent({
          streamId,
          type: "chunk",
          chunk: { type: "content", content: "via-chunk" },
        });
        chunkBridge.emitStreamEvent({
          streamId,
          type: "chunk",
          chunk: { type: "complete", content: "via-chunk" },
        });
        chunkBridge.emitStreamEvent({ streamId, type: "end", completed: true });
      });
      return { ok: true as const };
    });
    const chunkClient = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: chunkBridge,
    });
    const yielded: ChatStreamChunk[] = [];
    for await (const chunk of chunkClient.streamMessage({
      body: { sessionId: 1, content: "hi", clientMessageId: "c-chunk" },
    })) {
      yielded.push(chunk);
    }
    expect(yielded).toEqual([
      { type: "content", content: "via-chunk" },
      { type: "complete", content: "via-chunk" },
    ]);

    // 3) getBranding 非法载荷、getMessageProgress 缺失 message、cancelStream、stopTools、deleteWorkspaceFile
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200, data: [] })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { message: null } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: undefined })
      .mockResolvedValueOnce({ ok: true, status: 200, data: { accepted: true, reason: "requested" } })
      .mockResolvedValueOnce({ ok: true, status: 200, data: undefined });

    const miscClient = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request }),
    });

    await expect(miscClient.getBranding()).rejects.toThrow("服务端返回了无效的品牌配置。");
    await expect(miscClient.getMessageProgress(5, 88)).rejects.toThrow(
      "未能读取该消息的过程详情，请刷新后重试。",
    );
    await miscClient.cancelStream(5, "cid-1", 88);
    expect(request).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        path: "/api/chat/stream/cancel",
        method: "POST",
        authenticated: true,
        body: { sessionId: 5, clientMessageId: "cid-1", messageId: 88 },
      }),
    );
    await expect(miscClient.stopTools(5, "cid-1", 88)).resolves.toEqual({
      accepted: true,
      reason: "requested",
    });
    await miscClient.deleteWorkspaceFile(5, "input/data.csv");
    expect(request).toHaveBeenNthCalledWith(
      5,
      expect.objectContaining({
        path: "/api/chat/sessions/5/files?path=input%2Fdata.csv",
        method: "DELETE",
        authenticated: true,
      }),
    );
  });

  it("caches read-only metadata with 30s TTL + in-flight dedup and invalidates on writes/auth boundaries", async () => {
    let nowMs = 1_000;
    let resolveKb!: (value: { ok: true; status: number; data: unknown }) => void;
    const kbGate = new Promise<{ ok: true; status: number; data: unknown }>((resolve) => {
      resolveKb = resolve;
    });
    const request = vi.fn(async (req: { path: string; method?: string }) => {
      if (req.path === "/api/knowledge-bases") {
        return kbGate;
      }
      if (req.path.startsWith("/api/skills/session-options")) {
        return { ok: true as const, status: 200, data: { items: [{ id: 1, slug: "s1" }] } };
      }
      if (req.path.startsWith("/api/mcp/sessions/")) {
        return { ok: true as const, status: 200, data: [{ name: "tool-a" }] };
      }
      if (req.path === "/api/settings/personal" && req.method === "PUT") {
        return { ok: true as const, status: 200, data: { personal_prompt: "updated", context_enabled: true } };
      }
      if (req.path === "/api/settings/personal") {
        return { ok: true as const, status: 200, data: { personal_prompt: "v1", context_enabled: true } };
      }
      if (req.path === "/api/settings/branding") {
        return { ok: true as const, status: 200, data: { brand_text: "Brand" } };
      }
      return { ok: true as const, status: 200, data: undefined };
    });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request: request as never }),
      cacheTtlMs: 30_000,
      cacheNow: () => nowMs,
    });

    // 并发 in-flight 去重
    const kbPromise1 = client.getKnowledgeBases();
    const kbPromise2 = client.getKnowledgeBases();
    resolveKb({ ok: true, status: 200, data: [{ id: 1, name: "KB" }] });
    await expect(Promise.all([kbPromise1, kbPromise2])).resolves.toEqual([
      [{ id: 1, name: "KB" }],
      [{ id: 1, name: "KB" }],
    ]);
    expect(request).toHaveBeenCalledTimes(1);

    // 30s TTL 内命中缓存，30s 后过期重拉
    await client.getKnowledgeBases();
    expect(request).toHaveBeenCalledTimes(1);
    nowMs += 30_000;
    await client.getKnowledgeBases();
    expect(request).toHaveBeenCalledTimes(2);

    // skills / mcp / personalSettings / branding 缓存与精确失效
    await client.getSessionSkillOptions(7);
    await client.getSessionSkillOptions(7);
    await client.getSessionMcpTools(7);
    await client.getSessionMcpTools(7);
    await client.getPersonalSettings();
    await client.getPersonalSettings();
    await client.getBranding();
    await client.getBranding();
    expect(request).toHaveBeenCalledTimes(6);

    await client.updateSessionSkillBinding(7, { skillId: 1, versionId: 1, enabled: true });
    await client.getSessionSkillOptions(7);
    expect(request).toHaveBeenCalledTimes(8);

    await client.updatePersonalSettings({ personal_prompt: "updated" });
    await client.getPersonalSettings();
    expect(request).toHaveBeenCalledTimes(10);

    // 登出清空全部缓存
    await client.logout();
    await client.getBranding();
    expect(request).toHaveBeenCalledTimes(12);

    // mediaScope 纳入 aichat-media:// URL
    client.setMediaScope("u9-e2");
    expect(client.resolveMediaUrl("/chat-images/a.png")).toContain("&authEpoch=u9-e2");
    client.setMediaScope(null);
    expect(client.resolveMediaUrl("/chat-images/a.png")).not.toContain("authEpoch=");
  });

  it("切号/登出清理缓存后，在途读取既不会回填旧账号数据，也不会被后续读取合并", async () => {
    type ProxyOk = { ok: true; status: number; data: unknown };
    let resolveFirst!: (value: ProxyOk) => void;
    let brandingCalls = 0;
    const request = vi.fn(async (req: { path: string }) => {
      if (req.path === "/api/settings/branding") {
        brandingCalls += 1;
        if (brandingCalls === 1) {
          return new Promise<ProxyOk>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return { ok: true as const, status: 200, data: { brand_text: "账号 B" } };
      }
      return { ok: true as const, status: 200, data: undefined };
    });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request: request as never }),
    });

    const staleRead = client.getBranding();
    client.clearCache();
    const freshRead = client.getBranding();

    await expect(freshRead).resolves.toMatchObject({ brand_text: "账号 B" });

    resolveFirst({ ok: true, status: 200, data: { brand_text: "账号 A" } });
    await expect(staleRead).resolves.toMatchObject({ brand_text: "账号 A" });

    // 旧账号响应不得写回缓存，后续读取必须命中新账号的结果
    await expect(client.getBranding()).resolves.toMatchObject({ brand_text: "账号 B" });
    expect(brandingCalls).toBe(2);
  });

  it("写成功后不得被失效前的在途读回填（个人设置）", async () => {
    type ProxyOk = { ok: true; status: number; data: unknown };
    let resolveStale!: (value: ProxyOk) => void;
    let reads = 0;
    const request = vi.fn(async (req: { path: string; method?: string }) => {
      if (req.path === "/api/settings/personal" && req.method === "PUT") {
        return { ok: true as const, status: 200, data: { personal_prompt: "after" } };
      }
      if (req.path === "/api/settings/personal") {
        reads += 1;
        if (reads === 1) {
          return new Promise<ProxyOk>((resolve) => {
            resolveStale = resolve;
          });
        }
        return { ok: true as const, status: 200, data: { personal_prompt: "after" } };
      }
      return { ok: true as const, status: 200, data: undefined };
    });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request: request as never }),
    });

    const staleRead = client.getPersonalSettings();
    await client.updatePersonalSettings({ personal_prompt: "after" });

    resolveStale({ ok: true, status: 200, data: { personal_prompt: "before" } });
    await expect(staleRead).resolves.toMatchObject({ personal_prompt: "before" });

    // 失效前的在途读只对各自调用方负责，不得覆盖写入后的结果
    await expect(client.getPersonalSettings()).resolves.toMatchObject({
      personal_prompt: "after",
    });
    expect(reads).toBe(2);
  });

  it("技能绑定写成功后不得被失效前的在途读回填", async () => {
    type ProxyOk = { ok: true; status: number; data: unknown };
    let resolveStale!: (value: ProxyOk) => void;
    let reads = 0;
    const request = vi.fn(async (req: { path: string; method?: string }) => {
      if (req.path.startsWith("/api/skills/session-options")) {
        reads += 1;
        if (reads === 1) {
          return new Promise<ProxyOk>((resolve) => {
            resolveStale = resolve;
          });
        }
        return { ok: true as const, status: 200, data: { items: [{ id: 2, name: "after" }] } };
      }
      if (req.path === "/api/skills/sessions/7") {
        return { ok: true as const, status: 200, data: undefined };
      }
      return { ok: true as const, status: 200, data: undefined };
    });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request: request as never }),
    });

    const staleRead = client.getSessionSkillOptions(7);
    await client.updateSessionSkillBinding(7, { skillId: 1, versionId: 1, enabled: true });

    resolveStale({ ok: true, status: 200, data: { items: [{ id: 1, name: "before" }] } });
    await expect(staleRead).resolves.toEqual([{ id: 1, name: "before" }]);

    await expect(client.getSessionSkillOptions(7)).resolves.toEqual([{ id: 2, name: "after" }]);
    expect(reads).toBe(2);
  });

  it("forceRefresh 不与失效前的在途读合并", async () => {
    type ProxyOk = { ok: true; status: number; data: unknown };
    let resolveStale!: (value: ProxyOk) => void;
    let calls = 0;
    const request = vi.fn(async (req: { path: string }) => {
      if (req.path === "/api/settings/branding") {
        calls += 1;
        if (calls === 1) {
          return new Promise<ProxyOk>((resolve) => {
            resolveStale = resolve;
          });
        }
        return { ok: true as const, status: 200, data: { brand_text: "刷新后" } };
      }
      return { ok: true as const, status: 200, data: undefined };
    });

    const client = new DesktopApiClient({
      profileId: "p1",
      endpoint: "https://chat.example.com",
      bridge: createMockApiBridge({ request: request as never }),
    });

    const staleRead = client.getBranding();
    const refreshed = client.getBranding({ forceRefresh: true });

    // 强制刷新必须另起请求，不能并入失效前仍在途的旧读
    expect(calls).toBe(2);

    resolveStale({ ok: true, status: 200, data: { brand_text: "刷新前" } });
    await expect(staleRead).resolves.toMatchObject({ brand_text: "刷新前" });
    await expect(refreshed).resolves.toMatchObject({ brand_text: "刷新后" });

    await expect(client.getBranding()).resolves.toMatchObject({ brand_text: "刷新后" });
    expect(calls).toBe(2);
  });
});
