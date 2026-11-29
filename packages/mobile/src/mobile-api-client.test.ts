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

  it("归一化 /api/settings/system 的 snake_case 与 camelCase 字段，并在 404/403 时安全回退", async () => {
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
              task_trace_enabled: true,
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

    const settings = await client.getSystemSettings();
    expect(settings).toMatchObject({
      pythonToolEnable: true,
      webSearchAgentEnable: true,
      webSearchHasApiKey: true,
      webSearchEnabledEngines: ["metaso", "tavily"],
      webSearchHasApiKeyMetaso: true,
      webSearchScope: "scholar",
      webSearchIncludeSummary: true,
      titleSummaryEnabled: true,
      taskTraceEnabled: true,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ success: false, error: "Forbidden" }), { status: 403 }),
      ),
    );
    const fallback = await client.getSystemSettings();
    expect(fallback.pythonToolEnable).toBe(false);
    expect(fallback.webSearchAgentEnable).toBe(false);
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
