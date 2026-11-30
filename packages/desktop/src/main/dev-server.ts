/**
 * 开发服务器地址只允许在非打包运行时生效：打包后的应用若接受该环境变量，
 * 任意本地环境即可让带 IPC 桥的窗口加载外部页面（ADR 0053 可信发送方边界）。
 */
export type DevServerResolutionInput = {
  isPackaged: boolean;
  envUrl?: string | null;
};

export function resolveDevServerUrl(input: DevServerResolutionInput): string | null {
  if (input.isPackaged) {
    return null;
  }

  const raw = typeof input.envUrl === "string" ? input.envUrl.trim() : "";
  if (!raw) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }

  parsed.hash = "";
  parsed.search = "";
  return parsed.toString();
}
