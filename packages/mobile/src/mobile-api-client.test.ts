import { afterEach, describe, expect, it, vi } from "vitest";

import type { StoredAuthCredentials } from "./auth-types";
import { MobileApiClient, MobileApiError, UnauthorizedApiError } from "./mobile-api-client";

describe("MobileApiClient", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("自动附加 Bearer token 并支持切换模型与个人设置", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: { id: 7, title: "新标题" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new MobileApiClient({
      endpoint: "https://chat.example.com/",
      getToken: () => "jwt-token-123",
    });

    const updated = await client.switchSessionModel(7, {
      modelId: "deepseek/deepseek-r1",
      rawId: "deepseek-r1",
      connectionId: 2,
    });

    expect(updated).toEqual({ id: 7, title: "新标题" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://chat.example.com/api/sessions/7/model",
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({
          Authorization: "Bearer jwt-token-123",
        }),
      }),
    );
  });

  it.each([
    "<html>Proxy error</html>",
    JSON.stringify({ success: true }),
    JSON.stringify({ success: true, data: [] }),
    JSON.stringify({ success: true, data: { brand_text: { unexpected: true } } }),
  ])("拒绝 200 响应中的无效品牌配置：%s", async (body) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
    const client = new MobileApiClient({ endpoint: "https://chat.example.com" });

    await expect(client.getBranding()).rejects.toThrow("服务端返回了无效的品牌配置。");
  });

  it("公开品牌接口不发送凭据，保留未提供与显式清空品牌名的区别", async () => {
    const responses = [{ brand_primary: "#00AA55" }, { brand_text: null }];
    const fetchMock = vi.fn();
    for (const data of responses) {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data })));
    }
    vi.stubGlobal("fetch", fetchMock);
    const client = new MobileApiClient({ endpoint: "https://chat.example.com", getToken: () => "private" });

    for (const data of responses) {
      client.clearCache();
      await expect(client.getBranding()).resolves.toEqual(data);
    }
    expect(fetchMock).toHaveBeenCalledWith(
      "https://chat.example.com/api/settings/branding",
      expect.objectContaining({ headers: { Accept: "application/json" } }),
    );
  });

  it("保存会话 Skill 的具体版本和开关状态", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: {} })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = new MobileApiClient({ endpoint: "https://chat.example.com", getToken: () => "token" });
    const payload = { skillId: 4, versionId: 7, enabled: false };

    await client.updateSessionSkillBinding(12, payload);

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://chat.example.com/api/skills/sessions/12",
      expect.objectContaining({ method: "PUT", body: JSON.stringify(payload) }),
    );
  });

  it("返回 401 时触发 onUnauthorized 回调并抛出 UnauthorizedApiError", async () => {
    const onUnauthorized = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ success: false, error: "Token expired" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    const client = new MobileApiClient({
      endpoint: "https://chat.example.com",
      getToken: () => "bad-token",
      onUnauthorized,
    });

    await expect(client.getKnowledgeBases()).rejects.toBeInstanceOf(UnauthorizedApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledWith("bad-token", {
      reason: undefined,
      message: "Token expired",
    });
  });

  it("不因未附带凭据的登录请求返回 401 而清除已保存的登录", async () => {
    const onUnauthorized = vi.fn();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ success: false, error: "Invalid credentials" }), { status: 401 }),
    ));
    const client = new MobileApiClient({ endpoint: "https://chat.example.com", onUnauthorized });

    await expect(client.login("user", "wrong-password")).rejects.toThrow("Invalid credentials");
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("复用 shared 设置编解码归一化 /api/settings/system，并保留移动端强度 fallback", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              python_tool_enable: true,
              web_search_agent_enable: true,
              web_search_has_api_key: false,
              web_search_has_api_key_metaso: true,
              web_search_enabled_engines: ["metaso", "tavily"],
              web_search_scope: "scholar",
              web_search_include_summary: true,
              title_summary_enabled: true,
              title_summary_max_length: 99,
              task_trace_enabled: true,
              // 非管理员响应只带 fallback，不带 openai_reasoning_effort。
              reasoning_effort_fallback: "max",
            },
          }),
          { status: 200 },
        ),
      ),
    );
    const client = new MobileApiClient({
      endpoint: "https://chat.example.com",
      getToken: () => "token",
    });

    const settings = (await client.getSystemSettings())!;
    expect(settings).toMatchObject({
      pythonToolEnable: true,
      webSearchAgentEnable: true,
      webSearchHasApiKey: true,
      webSearchEnabledEngines: ["metaso", "tavily"],
      webSearchHasApiKeyMetaso: true,
      webSearchScope: "scholar",
      webSearchIncludeSummary: true,
      titleSummaryEnabled: true,
      // shared 契约把上限收敛到 5–50。
      titleSummaryMaxLength: 50,
      taskTraceEnabled: true,
      openaiReasoningEffort: "max",
      reasoningEnabled: true,
      chatMaxConcurrentStreams: 1,
    });
    // 服务端未返回的权限字段必须保持未知，不能当作“已关闭”。
    expect(settings.ragEnabled).toBeUndefined();
    expect(settings.knowledgeBaseEnabled).toBeUndefined();

    // 权限不可用是“读不到”，必须与“管理员关闭全部能力”区分。
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, error: "Forbidden" }), { status: 403 }),
      ),
    );
    await expect(client.getSystemSettings()).resolves.toBeNull();

    // 200 但没有 data 同样无法判断能力状态。
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: null }), { status: 200 }),
      ),
    );
    await expect(client.getSystemSettings()).resolves.toBeNull();

    // 网络/服务端错误仍要抛出，不能静默降级成“全部关闭”。
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, error: "Internal error" }), { status: 500 }),
      ),
    );
    await expect(client.getSystemSettings()).rejects.toThrow("Internal error");
  });

  it("区分显式关闭的 rag/知识库开关，并丢弃非法搜索范围", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              rag_enabled: false,
              knowledge_base_enabled: true,
              web_search_scope: "not-a-scope",
              openai_reasoning_effort: "high",
              reasoning_effort_fallback: "low",
            },
          }),
          { status: 200 },
        ),
      ),
    );
    const client = new MobileApiClient({
      endpoint: "https://chat.example.com",
      getToken: () => "token",
    });

    const settings = (await client.getSystemSettings())!;
    expect(settings.ragEnabled).toBe(false);
    expect(settings.knowledgeBaseEnabled).toBe(true);
    expect(settings.webSearchScope).toBe("webpage");
    // 管理员可见的显式值优先于 fallback。
    expect(settings.openaiReasoningEffort).toBe("high");
  });

  it("过程详情缺少 message 时抛出可读错误而不是 TypeError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: null }), { status: 200 }),
      ),
    );
    const client = new MobileApiClient({
      endpoint: "https://chat.example.com",
      getToken: () => "token",
    });

    await expect(client.getMessageProgress(5, 88)).rejects.toThrow(
      "未能读取该消息的过程详情，请刷新后重试。",
    );
  });

  it("按 Web 契约提交深度研究计划确认，且空 feedback 不进入请求体", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: { sessionId: 5, toolCallId: "call-plan-1", revision: 1 },
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: { sessionId: 5, toolCallId: "call-plan-1", revision: 2 },
          }),
        ),
      );
    vi.stubGlobal("fetch", fetchMock);
    const client = new MobileApiClient({
      endpoint: "https://chat.example.com",
      getToken: () => "token",
    });

    await expect(
      client.respondToResearchPlan(5, "call-plan-1", "approve"),
    ).resolves.toEqual({ sessionId: 5, toolCallId: "call-plan-1", revision: 1 });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://chat.example.com/api/chat/stream/research-plan/respond",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ sessionId: 5, toolCallId: "call-plan-1", decision: "approve" }),
      }),
    );

    await client.respondToResearchPlan(5, "call-plan-1", "adjust", "多补充来源对比");
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://chat.example.com/api/chat/stream/research-plan/respond",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          sessionId: 5,
          toolCallId: "call-plan-1",
          decision: "adjust",
          feedback: "多补充来源对比",
        }),
      }),
    );
  });

  it("支持标题总结、消息详情拉取、分页参数、stopTools 返回值与工作区文件上传/删除", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { title: "自动总结标题" } })),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: { message: { id: 88, sessionId: 5, role: "assistant", content: "ok", clientMessageId: null, createdAt: "2026-01-01" } },
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: { messages: [], pagination: { page: 2, limit: 50, total: 100, totalPages: 2 } },
          }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: true, data: { accepted: true, reason: "requested" } }),
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              filename: "data.csv",
              originalName: "data.csv",
              mimeType: "text/csv",
              fileSize: 128,
              workspacePath: "input/data.csv",
            },
          }),
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, data: null })));

    vi.stubGlobal("fetch", fetchMock);
    const client = new MobileApiClient({
      endpoint: "https://chat.example.com",
      getToken: () => "token",
    });

    await expect(client.summarizeSessionTitle(5, "hello world")).resolves.toEqual({
      title: "自动总结标题",
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "https://chat.example.com/api/chat/sessions/5/summarize-title",
      expect.objectContaining({ method: "POST", body: JSON.stringify({ content: "hello world" }) }),
    );

    const progressMsg = await client.getMessageProgress(5, 88);
    expect(progressMsg.id).toBe(88);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://chat.example.com/api/chat/sessions/5/messages/88/progress",
      expect.objectContaining({ method: "GET" }),
    );

    await client.getMessages(5, 50, 2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "https://chat.example.com/api/chat/sessions/5/messages?page=2&limit=50",
      expect.objectContaining({ method: "GET" }),
    );

    await expect(client.stopTools(5, "client-1", 88)).resolves.toEqual({
      accepted: true,
      reason: "requested",
    });

    const uploaded = await client.uploadWorkspaceFile(5, {
      uri: "file:///data.csv",
      name: "data.csv",
      mimeType: "text/csv",
    });
    expect(uploaded.workspacePath).toBe("input/data.csv");
    expect(fetchMock).toHaveBeenNthCalledWith(
      5,
      "https://chat.example.com/api/chat/sessions/5/files",
      expect.objectContaining({ method: "POST" }),
    );

    await client.deleteWorkspaceFile(5, "input/data.csv");
    expect(fetchMock).toHaveBeenNthCalledWith(
      6,
      "https://chat.example.com/api/chat/sessions/5/files?path=input%2Fdata.csv",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  describe("双 token 单飞刷新、超时与智能 401 重放", () => {
    function sseResponse(lines: string[], status = 200): Response {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
          controller.close();
        },
      });
      return new Response(body, {
        status,
        headers: { "Content-Type": "text/event-stream" },
      });
    }

    it("login / register 发送 X-Client-Type: mobile 与 X-Device-Name，并兼容双 token 与旧版单 token", async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              data: {
                user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
                token: "at-1",
                refreshToken: "rt-1",
                accessExpiresAt: "2026-12-03T01:00:00.000Z",
                refreshExpiresAt: "2027-03-01T00:00:00.000Z",
                sessionId: "sess-1",
              },
            }),
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              data: {
                user: { id: 2, username: "bob", role: "USER", status: "ACTIVE" },
                token: "legacy-jwt",
              },
            }),
          ),
        );
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        deviceName: "Android (35)",
      });

      const session = await client.login("alice", "secret");
      expect(session).toMatchObject({
        token: "at-1",
        refreshToken: "rt-1",
        accessExpiresAt: "2026-12-03T01:00:00.000Z",
        refreshExpiresAt: "2027-03-01T00:00:00.000Z",
        sessionId: "sess-1",
      });
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        "https://chat.example.com/api/auth/login",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "X-Client-Type": "mobile",
            "X-Device-Name": "Android (35)",
          }),
        }),
      );

      const registered = await client.register("bob", "secret");
      expect(registered).toMatchObject({
        kind: "signed-in",
        session: {
          token: "legacy-jwt",
          refreshToken: null,
          accessExpiresAt: null,
        },
      });
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        "https://chat.example.com/api/auth/register",
        expect.objectContaining({
          headers: expect.objectContaining({
            "X-Client-Type": "mobile",
            "X-Device-Name": "Android (35)",
          }),
        }),
      );
    });

    it("并发 401 仅触发一次 /api/auth/refresh（单飞锁），并全部以新 token 重放成功", async () => {
      let creds: StoredAuthCredentials = {
        accessToken: "expired-at",
        refreshToken: "rt-1",
        sessionId: "sess-1",
      };
      const refreshGate = Promise.withResolvers<Response>();
      let refreshCalls = 0;

      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (url.endsWith("/api/auth/refresh")) {
          refreshCalls += 1;
          return refreshGate.promise;
        }
        if (headers.Authorization === "Bearer expired-at") {
          return new Response(
            JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }),
            { status: 401 },
          );
        }
        if (headers.Authorization === "Bearer fresh-at") {
          if (url.includes("/api/catalog/models")) {
            return new Response(JSON.stringify({ success: true, data: [{ id: "m1" }] }));
          }
          if (url.includes("/api/knowledge-bases")) {
            return new Response(JSON.stringify({ success: true, data: [{ id: 1, name: "kb" }] }));
          }
          return new Response(JSON.stringify({ success: true, data: { personal_prompt: "hi" } }));
        }
        return new Response(JSON.stringify({ success: false, error: "Unexpected auth" }), { status: 401 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const onUnauthorized = vi.fn();
      const onCredentialsRefreshed = vi.fn(async (next: StoredAuthCredentials) => {
        creds = next;
      });

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onCredentialsRefreshed,
        onUnauthorized,
      });

      const p1 = client.getModels();
      const p2 = client.getKnowledgeBases();
      const p3 = client.getPersonalSettings();

      await vi.waitFor(() => expect(refreshCalls).toBe(1));
      refreshGate.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
              token: "fresh-at",
              refreshToken: "rt-2",
              accessExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshExpiresAt: "2099-04-01T00:00:00.000Z",
              sessionId: "sess-1",
            },
          }),
        ),
      );

      const [models, kbs, personal] = await Promise.all([p1, p2, p3]);
      expect(models).toEqual([{ id: "m1" }]);
      expect(kbs).toEqual([{ id: 1, name: "kb" }]);
      expect(personal).toEqual({ personal_prompt: "hi" });
      expect(refreshCalls).toBe(1);
      expect(onCredentialsRefreshed).toHaveBeenCalledTimes(1);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(creds.accessToken).toBe("fresh-at");
      expect(creds.refreshToken).toBe("rt-2");
    });

    it("multipart 上传与 SSE 流遇到 401 时刷新并自动重放一次", async () => {
      let creds: StoredAuthCredentials = {
        accessToken: "at-old",
        refreshToken: "rt-1",
      };

      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;

        if (url.endsWith("/api/auth/refresh")) {
          const nextAccess = creds.accessToken === "at-old" ? "at-2" : "at-3";
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
                token: nextAccess,
                refreshToken: "rt-rotated",
                accessExpiresAt: "2099-01-01T00:00:00.000Z",
                refreshExpiresAt: "2099-04-01T00:00:00.000Z",
                sessionId: "sess-1",
              },
            }),
          );
        }

        if (url.includes("/files")) {
          if (headers.Authorization === "Bearer at-old") {
            return new Response(
              JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }),
              { status: 401 },
            );
          }
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                filename: "note.txt",
                originalName: "note.txt",
                mimeType: "text/plain",
                fileSize: 12,
                workspacePath: "input/note.txt",
              },
            }),
          );
        }

        if (url.endsWith("/api/chat/stream")) {
          if (headers.Authorization === "Bearer at-2") {
            return new Response(
              JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }),
              { status: 401 },
            );
          }
          return sseResponse([
            'data: {"type":"content","content":"hello"}',
            'data: {"type":"complete","content":"hello","streamStatus":"done"}',
            "data: [DONE]",
          ]);
        }

        return new Response("not found", { status: 404 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onCredentialsRefreshed: (next) => {
          creds = next;
        },
      });

      const uploaded = await client.uploadWorkspaceFile(5, {
        uri: "file:///note.txt",
        name: "note.txt",
        mimeType: "text/plain",
      });
      expect(uploaded.workspacePath).toBe("input/note.txt");
      expect(creds.accessToken).toBe("at-2");

      const chunks: unknown[] = [];
      for await (const chunk of client.streamMessage({
        body: { sessionId: 5, content: "hi", clientMessageId: "client-msg-1" },
      })) {
        chunks.push(chunk);
      }
      expect(creds.accessToken).toBe("at-3");
      expect(chunks.some((c) => (c as { type?: string }).type === "content")).toBe(true);
    });

    it("并发宽限期刷新省略 refreshToken 时保留现有 refreshToken", async () => {
      let creds: StoredAuthCredentials = {
        accessToken: "at-1",
        refreshToken: "rt-existing",
        sessionId: "sess-1",
      };
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: true,
              data: {
                user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
                token: "at-2",
                // refreshToken 省略（并发宽限期命中）
                accessExpiresAt: "2099-01-01T00:00:00.000Z",
                refreshExpiresAt: "2099-04-01T00:00:00.000Z",
                sessionId: "sess-1",
              },
            }),
          ),
        ),
      );

      const onCredentialsRefreshed = vi.fn((next: StoredAuthCredentials) => {
        creds = next;
      });
      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onCredentialsRefreshed,
      });

      const outcome = await client.refreshSession("at-1");
      expect(outcome).toEqual({
        status: "refreshed",
        credentials: {
          accessToken: "at-2",
          refreshToken: "rt-existing",
          accessExpiresAt: "2099-01-01T00:00:00.000Z",
          refreshExpiresAt: "2099-04-01T00:00:00.000Z",
          sessionId: "sess-1",
        },
      });
      expect(onCredentialsRefreshed).toHaveBeenCalledWith(
        expect.objectContaining({
          accessToken: "at-2",
          refreshToken: "rt-existing",
        }),
        expect.objectContaining({
          accessToken: "at-1",
          refreshToken: "rt-existing",
          sessionId: "sess-1",
        }),
      );
    });

    it("刷新遇 5xx / 断网或请求遇非 JSON 门户劫持 401 时保留凭证，绝不触发 onUnauthorized", async () => {
      const creds: StoredAuthCredentials = {
        accessToken: "at-1",
        refreshToken: "rt-1",
      };
      const onUnauthorized = vi.fn();

      // 1) 刷新返回 503
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }), {
              status: 401,
            }),
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ success: false, error: "Service unavailable" }), {
              status: 503,
            }),
          ),
      );
      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onUnauthorized,
      });

      await expect(client.getKnowledgeBases()).rejects.toBeInstanceOf(MobileApiError);
      expect(onUnauthorized).not.toHaveBeenCalled();

      // 2) 刷新断网
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }), {
              status: 401,
            }),
          )
          .mockRejectedValueOnce(new TypeError("Network request failed")),
      );
      await expect(client.getKnowledgeBases()).rejects.toBeInstanceOf(MobileApiError);
      expect(onUnauthorized).not.toHaveBeenCalled();

      // 3) Wi-Fi 认证门户返回 HTML 401（非 JSON）：不刷新、不清空凭证
      const portalFetch = vi.fn().mockResolvedValueOnce(
        new Response("<html><body>Wi-Fi Captive Portal Login</body></html>", {
          status: 401,
          headers: { "Content-Type": "text/html" },
        }),
      );
      vi.stubGlobal("fetch", portalFetch);
      await expect(client.getKnowledgeBases()).rejects.toMatchObject({
        name: "MobileApiError",
        status: null,
      });
      expect(portalFetch).toHaveBeenCalledTimes(1);
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("刷新返回终端 401/403 时触发 onUnauthorized 并携带 reason 与 failedRefreshToken", async () => {
      const creds: StoredAuthCredentials = {
        accessToken: "at-1",
        refreshToken: "rt-revoked",
      };
      const onUnauthorized = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Token expired" }),
              { status: 401 },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                success: false,
                code: "AUTH_SESSION_REVOKED",
                error: "Session revoked",
              }),
              { status: 401 },
            ),
          ),
      );

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onUnauthorized,
      });

      await expect(client.getKnowledgeBases()).rejects.toBeInstanceOf(UnauthorizedApiError);
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(onUnauthorized).toHaveBeenCalledWith("at-1", {
        reason: "AUTH_SESSION_REVOKED",
        message: "Session revoked",
        failedRefreshToken: "rt-revoked",
      });
    });

    it("AUTH_PASSWORD_INCORRECT 返回 401 时只抛业务 MobileApiError，绝不清空凭证", async () => {
      const onUnauthorized = vi.fn();
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            code: "AUTH_PASSWORD_INCORRECT",
            error: "当前密码错误",
          }),
          { status: 401 },
        ),
      );
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => ({ accessToken: "at-1", refreshToken: "rt-1" }),
        onUnauthorized,
      });

      const err = await client.updatePersonalSettings({ username: "alice" }).catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(err.status).toBe(401);
      expect(err.code).toBe("AUTH_PASSWORD_INCORRECT");
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("logout 携带 refreshToken 与 Bearer，且不因 401 触发刷新或过期提示", async () => {
      const onUnauthorized = vi.fn();
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: null }), { status: 200 }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => ({ accessToken: "at-1", refreshToken: "rt-1" }),
        onUnauthorized,
      });

      await client.logout();
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        "https://chat.example.com/api/auth/logout",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            Authorization: "Bearer at-1",
          }),
          body: JSON.stringify({ refreshToken: "rt-1" }),
        }),
      );
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("ensureFreshSession 在临近过期（120s 内）静默刷新，远未过期时不发请求", async () => {
      let creds: StoredAuthCredentials = {
        accessToken: "at-1",
        refreshToken: "rt-1",
        accessExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      };
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
              token: "at-2",
              refreshToken: "rt-2",
              accessExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              refreshExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
              sessionId: "sess-1",
            },
          }),
        ),
      );
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onCredentialsRefreshed: (next) => {
          creds = next;
        },
      });

      await expect(client.ensureFreshSession()).resolves.toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();

      creds = {
        ...creds,
        accessExpiresAt: new Date(Date.now() + 30_000).toISOString(),
      };
      await expect(client.ensureFreshSession()).resolves.toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(creds.accessToken).toBe("at-2");
    });

    it("/api/auth/me 超时后通过 AbortController 中止并抛出超时 MobileApiError（非 401）", async () => {
      const fetchMock = vi.fn(
        (_input: string | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const abortErr = new Error("Aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            });
          }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const onUnauthorized = vi.fn();
      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        authTimeoutMs: 25,
        getCredentials: () => ({ accessToken: "at-1", refreshToken: "rt-1" }),
        onUnauthorized,
      });

      const err = await client.getCurrentUser().catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(err.status).toBeNull();
      expect(err.message).toContain("超时");
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("刷新返回 423 AUTH_ACCOUNT_PENDING 时按终态处理，不再当作瞬态无限重试", async () => {
      const creds: StoredAuthCredentials = {
        accessToken: "at-1",
        refreshToken: "rt-1",
      };
      const onUnauthorized = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }),
              { status: 401 },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                success: false,
                code: "AUTH_ACCOUNT_PENDING",
                error: "Account pending approval",
              }),
              { status: 423 },
            ),
          ),
      );

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onUnauthorized,
      });

      await expect(client.getKnowledgeBases()).rejects.toBeInstanceOf(UnauthorizedApiError);
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
      expect(onUnauthorized).toHaveBeenCalledWith("at-1", {
        reason: "AUTH_ACCOUNT_PENDING",
        message: "Account pending approval",
        failedRefreshToken: "rt-1",
      });
    });

    it("刷新返回不带终态 code 的 403（网关 / 权限）时保留凭证，不触发 onUnauthorized", async () => {
      const creds: StoredAuthCredentials = {
        accessToken: "at-1",
        refreshToken: "rt-1",
      };
      const onUnauthorized = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }),
              { status: 401 },
            ),
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ success: false, error: "Forbidden by gateway" }), {
              status: 403,
            }),
          ),
      );

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onUnauthorized,
      });

      const err = await client.getKnowledgeBases().catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("已认证请求返回 403 AUTH_ACCOUNT_DISABLED / 423 AUTH_ACCOUNT_PENDING 时按终态登出", async () => {
      const cases = [
        { status: 403, code: "AUTH_ACCOUNT_DISABLED", error: "Account has been disabled" },
        { status: 423, code: "AUTH_ACCOUNT_PENDING", error: "Account pending approval" },
      ];

      for (const item of cases) {
        const onUnauthorized = vi.fn();
        vi.stubGlobal(
          "fetch",
          vi.fn().mockResolvedValueOnce(
            new Response(
              JSON.stringify({ success: false, code: item.code, error: item.error }),
              { status: item.status },
            ),
          ),
        );
        const client = new MobileApiClient({
          endpoint: "https://chat.example.com",
          getCredentials: () => ({ accessToken: "at-1", refreshToken: "rt-1" }),
          onUnauthorized,
        });

        await expect(client.getCurrentUser()).rejects.toBeInstanceOf(UnauthorizedApiError);
        expect(onUnauthorized).toHaveBeenCalledWith("at-1", {
          reason: item.code,
          message: item.error,
          failedRefreshToken: "rt-1",
        });
      }
    });

    it("已认证请求返回不带终态 code 的 403（管理员权限 / 业务拒绝）保持业务错误，不注销", async () => {
      const onUnauthorized = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValueOnce(
          new Response(JSON.stringify({ success: false, error: "Admin access required" }), {
            status: 403,
          }),
        ),
      );

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => ({ accessToken: "at-1", refreshToken: "rt-1" }),
        onUnauthorized,
      });

      const err = await client.getSessionSkillOptions(1).catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(err.status).toBe(403);
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("标题总结使用独立的较长超时预算，不被默认请求超时截断（后端 LLM 上限 60s）", async () => {
      const fetchMock = vi.fn(
        (_input: string | URL, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const abortErr = new Error("Aborted");
              abortErr.name = "AbortError";
              reject(abortErr);
            });
            setTimeout(
              () =>
                resolve(
                  new Response(JSON.stringify({ success: true, data: { title: "新标题" } }), {
                    status: 200,
                  }),
                ),
              60,
            );
          }),
      );
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        requestTimeoutMs: 20,
        getCredentials: () => ({ accessToken: "at-1" }),
      });

      await expect(client.summarizeSessionTitle(3, "hi")).resolves.toEqual({ title: "新标题" });
    });

    it("刷新成功但重放仍返回无结构码的泛化 401 时保留刚刷新的凭证，不触发 onUnauthorized", async () => {
      let creds: StoredAuthCredentials = {
        accessToken: "at-1",
        refreshToken: "rt-1",
      };
      const onUnauthorized = vi.fn();
      let requestCount = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/api/auth/refresh")) {
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
                  token: "at-2",
                  refreshToken: "rt-2",
                  accessExpiresAt: "2099-01-01T00:00:00.000Z",
                  refreshExpiresAt: "2099-04-01T00:00:00.000Z",
                  sessionId: "sess-1",
                },
              }),
            );
          }
          requestCount += 1;
          return new Response(JSON.stringify({ success: false, error: "Unauthorized" }), {
            status: 401,
          });
        }),
      );

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onCredentialsRefreshed: (next) => {
          creds = next;
        },
        onUnauthorized,
      });

      const err = await client.getKnowledgeBases().catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(requestCount).toBe(2);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(creds.accessToken).toBe("at-2");
      expect(creds.refreshToken).toBe("rt-2");
    });

    it("刷新返回无结构码的 401（网关 / 代理）时保留凭证，不触发 onUnauthorized", async () => {
      const creds: StoredAuthCredentials = {
        accessToken: "at-1",
        refreshToken: "rt-1",
      };
      const onUnauthorized = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi
          .fn()
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }),
              { status: 401 },
            ),
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ success: false, error: "Unauthorized" }), {
              status: 401,
            }),
          ),
      );

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onUnauthorized,
      });

      const err = await client.getKnowledgeBases().catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("AUTH_INVALID_CREDENTIALS 在已认证请求上同样按业务错误透出，不注销", async () => {
      const onUnauthorized = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              success: false,
              code: "AUTH_INVALID_CREDENTIALS",
              error: "Invalid username or password",
            }),
            { status: 401 },
          ),
        ),
      );

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => ({ accessToken: "at-1", refreshToken: "rt-1" }),
        onUnauthorized,
      });

      const err = await client.updatePersonalSettings({ username: "alice" }).catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(err.code).toBe("AUTH_INVALID_CREDENTIALS");
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("首次返回 SESSION_REVOKED / REFRESH_INVALID / REFRESH_EXPIRED 直接终止，不再尝试刷新", async () => {
      for (const code of [
        "AUTH_SESSION_REVOKED",
        "AUTH_REFRESH_INVALID",
        "AUTH_REFRESH_EXPIRED",
        "AUTH_ACCOUNT_DISABLED",
        "AUTH_ACCOUNT_PENDING",
      ]) {
        const fetchMock = vi.fn().mockResolvedValueOnce(
          new Response(
            JSON.stringify({ success: false, code, error: "Session terminated" }),
            { status: 401 },
          ),
        );
        vi.stubGlobal("fetch", fetchMock);
        const onUnauthorized = vi.fn();
        const client = new MobileApiClient({
          endpoint: "https://chat.example.com",
          getCredentials: () => ({
            accessToken: "at-1",
            refreshToken: "rt-1",
            sessionId: "sess-1",
          }),
          onUnauthorized,
        });

        await expect(client.getKnowledgeBases()).rejects.toBeInstanceOf(UnauthorizedApiError);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(onUnauthorized).toHaveBeenCalledTimes(1);
        expect(onUnauthorized).toHaveBeenCalledWith("at-1", {
          reason: code,
          message: "Session terminated",
          failedRefreshToken: "rt-1",
        });
      }
    });

    it("未知结构码 401 原样业务透出：不刷新、不注销，消息不被刷新失败遮蔽", async () => {
      const fetchMock = vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: false, code: "AUTH_TENANT_SUSPENDED", error: "租户已停用" }),
          { status: 401 },
        ),
      );
      vi.stubGlobal("fetch", fetchMock);
      const onUnauthorized = vi.fn();
      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => ({
          accessToken: "at-1",
          refreshToken: "rt-1",
          sessionId: "sess-1",
        }),
        onUnauthorized,
      });

      const err = await client.getKnowledgeBases().catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(err.message).toBe("租户已停用");
      expect(err.code).toBe("AUTH_TENANT_SUSPENDED");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("同档案换号后旧请求不得用新会话令牌重放，也不销毁新会话", async () => {
      let creds: StoredAuthCredentials = {
        accessToken: "at-old",
        refreshToken: "rt-old",
        sessionId: "sess-old",
      };
      const onUnauthorized = vi.fn();
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/api/auth/refresh")) {
          throw new Error("换号后不得再刷新旧会话");
        }
        // 旧请求在服务端返回 401 之前，用户已完成退出并换号登录。
        creds = { accessToken: "at-new", refreshToken: "rt-new", sessionId: "sess-new" };
        return new Response(
          JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }),
          { status: 401 },
        );
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onUnauthorized,
      });

      const err = await client.getKnowledgeBases().catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(onUnauthorized).not.toHaveBeenCalled();
      expect(creds).toMatchObject({
        accessToken: "at-new",
        refreshToken: "rt-new",
        sessionId: "sess-new",
      });
    });

    it("旧刷新回包被判定过期（同档案已换号）时不写盘、不重放，也不覆盖新会话", async () => {
      const used: StoredAuthCredentials = {
        accessToken: "at-old",
        refreshToken: "rt-old",
        sessionId: "sess-old",
      };
      const creds = used;
      let apiCalls = 0;
      const onCredentialsRefreshed = vi.fn(async () => false);
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.endsWith("/api/auth/refresh")) {
            return new Response(
              JSON.stringify({
                success: true,
                data: {
                  user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
                  token: "at-old-2",
                  refreshToken: "rt-old-2",
                  accessExpiresAt: "2099-01-01T00:00:00.000Z",
                  refreshExpiresAt: "2099-04-01T00:00:00.000Z",
                  sessionId: "sess-old",
                },
              }),
            );
          }
          apiCalls += 1;
          return new Response(
            JSON.stringify({ success: false, code: "AUTH_TOKEN_EXPIRED", error: "Expired" }),
            { status: 401 },
          );
        }),
      );
      const onUnauthorized = vi.fn();
      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onCredentialsRefreshed,
        onUnauthorized,
      });

      const err = await client.getKnowledgeBases().catch((e) => e);
      expect(err).toBeInstanceOf(MobileApiError);
      expect(err).not.toBeInstanceOf(UnauthorizedApiError);
      expect(apiCalls).toBe(1);
      expect(onCredentialsRefreshed).toHaveBeenCalledWith(
        expect.objectContaining({ accessToken: "at-old-2", sessionId: "sess-old" }),
        expect.objectContaining({
          accessToken: "at-old",
          refreshToken: "rt-old",
          sessionId: "sess-old",
        }),
      );
      expect(creds).toBe(used);
      expect(onUnauthorized).not.toHaveBeenCalled();
    });

    it("换号后进行中的旧刷新不得顶替新会话的刷新结果", async () => {
      let creds: StoredAuthCredentials = {
        accessToken: "at-old",
        refreshToken: "rt-old",
        sessionId: "sess-old",
      };
      const oldGate = Promise.withResolvers<Response>();
      let refreshCalls = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (!url.endsWith("/api/auth/refresh")) {
            return new Response(JSON.stringify({ success: true, data: [] }));
          }
          refreshCalls += 1;
          if (refreshCalls === 1) {
            return oldGate.promise;
          }
          return new Response(
            JSON.stringify({
              success: true,
              data: {
                user: { id: 1, username: "bob", role: "USER", status: "ACTIVE" },
                token: "at-new-2",
                refreshToken: "rt-new-2",
                accessExpiresAt: "2099-01-01T00:00:00.000Z",
                refreshExpiresAt: "2099-04-01T00:00:00.000Z",
                sessionId: "sess-new",
              },
            }),
          );
        }),
      );

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getCredentials: () => creds,
        onCredentialsRefreshed: (next) => {
          creds = next;
        },
      });

      const oldRefresh = client.refreshSession("at-old");
      creds = { accessToken: "at-new", refreshToken: "rt-new", sessionId: "sess-new" };

      const outcome = await Promise.race([
        client.refreshSession("at-new"),
        new Promise<{ status: string }>((resolve) =>
          setTimeout(() => resolve({ status: "timeout" }), 200),
        ),
      ]);
      expect(outcome).toMatchObject({
        status: "refreshed",
        credentials: { accessToken: "at-new-2", sessionId: "sess-new" },
      });
      expect(refreshCalls).toBe(2);

      oldGate.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: {
              user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
              token: "at-old-2",
              refreshToken: "rt-old-2",
              accessExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshExpiresAt: "2099-04-01T00:00:00.000Z",
              sessionId: "sess-old",
            },
          }),
        ),
      );
      await oldRefresh;
    });

    it("caches metadata reads with 30s TTL + in-flight dedup and invalidates on writes/auth boundaries", async () => {
      let nowMs = 5_000;
      const kbGate = Promise.withResolvers<Response>();
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url.endsWith("/api/knowledge-bases")) {
          return kbGate.promise;
        }
        if (url.includes("/api/skills/session-options")) {
          return new Response(JSON.stringify({ success: true, data: { items: [{ id: 1, slug: "skill-1" }] } }));
        }
        if (url.includes("/api/mcp/sessions/")) {
          return new Response(JSON.stringify({ success: true, data: [{ name: "mcp-1" }] }));
        }
        if (url.endsWith("/api/settings/personal") && method === "PUT") {
          return new Response(JSON.stringify({ success: true, data: { personal_prompt: "new", context_enabled: true } }));
        }
        if (url.endsWith("/api/settings/personal")) {
          return new Response(JSON.stringify({ success: true, data: { personal_prompt: "old", context_enabled: true } }));
        }
        if (url.endsWith("/api/settings/branding")) {
          return new Response(JSON.stringify({ success: true, data: { brand_text: "MobileBrand" } }));
        }
        return new Response(JSON.stringify({ success: true, data: {} }));
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getToken: () => "token-1",
        cacheTtlMs: 30_000,
        cacheNow: () => nowMs,
      });

      const p1 = client.getKnowledgeBases();
      const p2 = client.getKnowledgeBases();
      kbGate.resolve(new Response(JSON.stringify({ success: true, data: [{ id: 1, name: "KB" }] })));
      await expect(Promise.all([p1, p2])).resolves.toEqual([
        [{ id: 1, name: "KB" }],
        [{ id: 1, name: "KB" }],
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await client.getKnowledgeBases();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      nowMs += 30_000;
      await client.getKnowledgeBases();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await client.getSessionSkillOptions(9);
      await client.getSessionSkillOptions(9);
      await client.getSessionMcpTools(9);
      await client.getSessionMcpTools(9);
      await client.getPersonalSettings();
      await client.getPersonalSettings();
      await client.getBranding();
      await client.getBranding();
      expect(fetchMock).toHaveBeenCalledTimes(6);

      await client.updateSessionSkillBinding(9, { skillId: 1, versionId: 1, enabled: true });
      await client.getSessionSkillOptions(9);
      expect(fetchMock).toHaveBeenCalledTimes(8);

      await client.updatePersonalSettings({ personal_prompt: "new" });
      await client.getPersonalSettings();
      expect(fetchMock).toHaveBeenCalledTimes(10);

      await client.logout();
      await client.getBranding();
      expect(fetchMock).toHaveBeenCalledTimes(12);
    });

    it("已失效 key 的在途读请求不得把旧值写回缓存", async () => {
      const staleReadGate = Promise.withResolvers<Response>();
      let skillCalls = 0;
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.includes("/api/skills/session-options")) {
          skillCalls += 1;
          if (skillCalls === 1) return staleReadGate.promise;
          return new Response(
            JSON.stringify({
              success: true,
              data: { items: [{ id: 1, sessionBinding: { enabled: true } }] },
            }),
          );
        }
        if (url.includes("/api/skills/sessions/")) {
          return new Response(JSON.stringify({ success: true, data: {} }));
        }
        return new Response(JSON.stringify({ success: true, data: [] }));
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getToken: () => "token-1",
        cacheTtlMs: 30_000,
      });

      const staleRead = client.getSessionSkillOptions(9);
      await client.updateSessionSkillBinding(9, { skillId: 1, versionId: 1, enabled: true });
      staleReadGate.resolve(
        new Response(
          JSON.stringify({
            success: true,
            data: { items: [{ id: 1, sessionBinding: { enabled: false } }] },
          }),
        ),
      );
      await staleRead;

      // 写入成功后必须重新读取，不能被写入前发起的在途读回填成旧值。
      await expect(client.getSessionSkillOptions(9)).resolves.toEqual([
        { id: 1, sessionBinding: { enabled: true } },
      ]);
      expect(skillCalls).toBe(2);
    });

    it("forceRefresh 与同代际的在途读合并，普通读取去重不被打破", async () => {
      const flight = Promise.withResolvers<Response>();
      const fetchMock = vi.fn(async () => flight.promise);
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getToken: () => "token-1",
        cacheTtlMs: 30_000,
      });

      const ordinaryRead = client.getBranding();
      const forcedRead = client.getBranding({ forceRefresh: true });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      flight.resolve(
        new Response(JSON.stringify({ success: true, data: { brand_text: "only-fetch" } })),
      );
      await expect(ordinaryRead).resolves.toEqual({ brand_text: "only-fetch" });
      await expect(forcedRead).resolves.toEqual({ brand_text: "only-fetch" });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("forceRefresh 不并入失效前发起的在途读，也不被它回填", async () => {
      const staleGate = Promise.withResolvers<Response>();
      let brandingCalls = 0;
      let settingsCalls = 0;
      const fetchMock = vi.fn(async (input: string | URL) => {
        const url = String(input);
        if (url.endsWith("/api/settings/personal")) {
          settingsCalls += 1;
          return new Response(
            JSON.stringify({ success: true, data: { personal_prompt: "x", context_enabled: true } }),
          );
        }
        brandingCalls += 1;
        if (brandingCalls === 1) return staleGate.promise;
        return new Response(JSON.stringify({ success: true, data: { brand_text: "fresh" } }));
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getToken: () => "token-1",
        cacheTtlMs: 30_000,
      });

      const staleRead = client.getBranding();
      // 一次写入让上面这次读变成「失效前发起的旧读」。
      await client.updatePersonalSettings({ personal_prompt: "x" });
      expect(settingsCalls).toBe(1);

      await expect(client.getBranding({ forceRefresh: true })).resolves.toEqual({
        brand_text: "fresh",
      });
      expect(brandingCalls).toBe(2);

      staleGate.resolve(
        new Response(JSON.stringify({ success: true, data: { brand_text: "stale" } })),
      );
      await expect(staleRead).resolves.toEqual({ brand_text: "stale" });
      // 旧读不得覆盖强制刷新的新值。
      await expect(client.getBranding()).resolves.toEqual({ brand_text: "fresh" });
      expect(brandingCalls).toBe(2);
    });

    it("单 key 失效只清目标 key，其他 key 的缓存与并发去重保持不变", async () => {
      let brandingCalls = 0;
      let kbCalls = 0;
      let skillsCalls = 0;
      const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/settings/branding")) {
          brandingCalls += 1;
          return new Response(JSON.stringify({ success: true, data: { brand_text: "brand" } }));
        }
        if (url.endsWith("/api/knowledge-bases")) {
          kbCalls += 1;
          return new Response(JSON.stringify({ success: true, data: [{ id: 1, name: "KB" }] }));
        }
        if (url.includes("/api/skills/session-options")) {
          skillsCalls += 1;
          return new Response(
            JSON.stringify({ success: true, data: { items: [{ id: 1, slug: "skill-1" }] } }),
          );
        }
        if (url.endsWith("/api/settings/personal") && init?.method === "PUT") {
          return new Response(
            JSON.stringify({ success: true, data: { personal_prompt: "x", context_enabled: true } }),
          );
        }
        throw new Error(`未预期的请求：${url} ${init?.method ?? "GET"}`);
      });
      vi.stubGlobal("fetch", fetchMock);

      const client = new MobileApiClient({
        endpoint: "https://chat.example.com",
        getToken: () => "token-1",
        cacheTtlMs: 30_000,
      });

      await client.getBranding();
      await client.getKnowledgeBases();
      expect([brandingCalls, kbCalls]).toEqual([1, 1]);

      // 写个人设置只失效它自己：其他 key 的缓存值仍然命中。
      await expect(client.updatePersonalSettings({ personal_prompt: "x" })).resolves.toMatchObject({
        personal_prompt: "x",
      });
      await client.getBranding();
      await client.getKnowledgeBases();
      expect([brandingCalls, kbCalls]).toEqual([1, 1]);

      // 代际推进后并发读仍然单飞去重。
      await Promise.all([client.getSessionSkillOptions(9), client.getSessionSkillOptions(9)]);
      expect(skillsCalls).toBe(1);
    });
  });
});
