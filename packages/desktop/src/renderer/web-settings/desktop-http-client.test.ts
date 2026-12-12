// @vitest-environment jsdom
import { AxiosError } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge, ProxyRequest, ProxyResponse, ProxyUploadRequest } from "../../shared/ipc-contract";
import { apiHttpClient, resetDesktopHttpClientForTests } from "./desktop-http-client";
import { clearDesktopWebSettingsRuntime, setDesktopWebSettingsRuntime } from "./runtime-context";

const PROFILE_ID = "srv-1";
const ENDPOINT = "https://chat.example.com";

type Recorded = { request: ProxyRequest; kind: "request" } | { request: ProxyUploadRequest; kind: "upload" };

function installBridge(
  handler: (req: ProxyRequest | ProxyUploadRequest, kind: "request" | "upload") => ProxyResponse,
): Recorded[] {
  const recorded: Recorded[] = [];
  const bridge = {
    request: vi.fn(async (req: ProxyRequest) => {
      recorded.push({ request: req, kind: "request" });
      return handler(req, "request");
    }),
    uploadMultipart: vi.fn(async (req: ProxyUploadRequest) => {
      recorded.push({ request: req, kind: "upload" });
      return handler(req, "upload");
    }),
    streamStart: vi.fn(async () => ({ ok: true as const })),
    streamAbort: vi.fn(async () => undefined),
    onStreamEvent: vi.fn(() => () => {}),
    resolveMediaUrl: (_profileId: string, rawUrl: string, endpoint: string) =>
      rawUrl.startsWith("/") ? `${endpoint}${rawUrl}` : rawUrl,
  } as unknown as DesktopBridge["api"];

  (window as unknown as { aichatDesktop: DesktopBridge }).aichatDesktop = {
    api: bridge,
  } as unknown as DesktopBridge;
  return recorded;
}

function useRuntime() {
  setDesktopWebSettingsRuntime({
    apiClient: null,
    profileId: PROFILE_ID,
    endpoint: ENDPOINT,
    themeMode: "light",
    onChangeThemeMode: null,
    onNavigateSettingsLeaf: null,
  });
}

afterEach(() => {
  clearDesktopWebSettingsRuntime();
  delete (window as { aichatDesktop?: DesktopBridge }).aichatDesktop;
  resetDesktopHttpClientForTests();
});

describe("desktop-http-client (Web 设置界面的 axios adapter)", () => {
  it("拼接查询参数、不重复 /api 前缀，并把结构化 JSON body 交给主进程", async () => {
    useRuntime();
    const recorded = installBridge(() => ({
      ok: true,
      status: 200,
      data: { success: true, data: { done: true } },
      contentType: "application/json",
    }));

    const res = await apiHttpClient.get("/settings/system", {
      params: { page: 2, tags: ["a", "b"], skip: undefined, empty: null },
    });
    expect(res.data).toEqual({ success: true, data: { done: true } });

    const post = await apiHttpClient.post("/settings/system", { brand_text: "新品牌" });
    expect(post.status).toBe(200);

    const put = await apiHttpClient.put("/settings/connections/3", { provider: "openai" });
    expect(put.status).toBe(200);

    const del = await apiHttpClient.delete("/settings/connections/3");
    expect(del.status).toBe(200);

    expect(recorded.map((item) => item.request.path)).toEqual([
      "/api/settings/system?page=2&tags=a&tags=b",
      "/api/settings/system",
      "/api/settings/connections/3",
      "/api/settings/connections/3",
    ]);
    // Web 设置界面需要完整响应信封，adapter 必须声明 rawEnvelope
    expect(recorded.every((item) => item.request.rawEnvelope === true)).toBe(true);
    const plain = recorded.map((item) => item.request as ProxyRequest);
    expect(plain[1].method).toBe("POST");
    expect(plain[1].body).toEqual({ brand_text: "新品牌" });
    expect(plain[2].method).toBe("PUT");
    expect(plain[3].method).toBe("DELETE");
    // 没有 /api/api 双前缀
    expect(recorded.some((item) => item.request.path.includes("/api/api/"))).toBe(false);
  });

  it("把主进程错误映射成 AxiosError，保留 status 与原始错误体", async () => {
    useRuntime();
    installBridge(() => ({
      ok: false,
      status: 422,
      message: "字段校验失败",
      rawBody: { success: false, error: "字段校验失败", code: "VALIDATION_FAILED" },
      contentType: "application/json",
    }));

    await expect(apiHttpClient.post("/settings/system", {})).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(AxiosError);
      const axiosError = error as AxiosError;
      expect(axiosError.response?.status).toBe(422);
      expect(axiosError.response?.data).toEqual({
        success: false,
        error: "字段校验失败",
        code: "VALIDATION_FAILED",
      });
      return true;
    });
  });

  it("responseType=blob 时返回带 content-type 的 Blob，错误体也包成 JSON Blob", async () => {
    useRuntime();
    let mode: "ok" | "fail" = "ok";
    installBridge(() =>
      mode === "ok"
        ? {
            ok: true,
            status: 200,
            data: new Uint8Array([37, 80, 68, 70]),
            contentType: "application/pdf",
          }
        : {
            ok: false,
            status: 404,
            message: "导出失败",
            rawBody: { success: false, error: "导出失败" },
            contentType: "application/json",
          },
    );

    const blobRes = await apiHttpClient.get("/task-traces/9/export", { responseType: "blob" });
    expect(blobRes.data).toBeInstanceOf(Blob);
    expect((blobRes.data as Blob).type).toBe("application/pdf");
    // jsdom 的 Blob 没有 arrayBuffer()；用 FileReader 读字节验证内容未丢失。
    const bytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(blobRes.data as Blob);
    });
    expect(Array.from(bytes)).toEqual([37, 80, 68, 70]);

    mode = "fail";
    await expect(
      apiHttpClient.get("/task-traces/9/export", { responseType: "blob" }),
    ).rejects.toSatisfy((error: unknown) => {
      const data = (error as AxiosError).response?.data;
      expect(data).toBeInstanceOf(Blob);
      expect((data as Blob).type).toContain("application/json");
      return true;
    });
  });

  it("FormData 上传拆分多文件与重名字段，并只触发两次上传进度", async () => {
    useRuntime();
    const recorded = installBridge(() => ({
      ok: true,
      status: 200,
      data: { success: true, data: { uploaded: 2 } },
      contentType: "application/json",
    }));

    const form = new FormData();
    form.append("tag", "one");
    form.append("tag", "two");
    form.append("documents", new Blob(["alpha"], { type: "text/plain" }), "a.txt");
    form.append("documents", new Blob(["beta"], { type: "text/plain" }), "b.txt");

    const progress: Array<{ loaded: number; total?: number }> = [];
    const res = await apiHttpClient.post("/documents/batch", form, {
      onUploadProgress: (event) => progress.push({ loaded: event.loaded, total: event.total }),
    });

    expect(res.data).toEqual({ success: true, data: { uploaded: 2 } });
    const upload = recorded.find((item) => item.kind === "upload");
    expect(upload).toBeDefined();
    const payload = upload!.request as ProxyUploadRequest;
    expect(payload.files?.map((file) => file.name)).toEqual(["a.txt", "b.txt"]);
    expect(payload.files?.every((file) => file.fieldName === "documents")).toBe(true);
    expect(payload.fieldEntries).toEqual([
      ["tag", "one"],
      ["tag", "two"],
    ]);
    expect(payload.rawEnvelope).toBe(true);

    const totalBytes = 5 + 4;
    expect(progress).toHaveLength(2);
    expect(progress[0]).toEqual({ loaded: 0, total: totalBytes });
    expect(progress[1]).toEqual({ loaded: totalBytes, total: totalBytes });
  });
});
