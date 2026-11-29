import { afterEach, describe, expect, it, vi } from "vitest";

import { MobileApiClient, UnauthorizedApiError } from "./mobile-api-client";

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

    for (const data of responses) await expect(client.getBranding()).resolves.toEqual(data);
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
    expect(onUnauthorized).toHaveBeenCalledExactlyOnceWith("bad-token");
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
});
