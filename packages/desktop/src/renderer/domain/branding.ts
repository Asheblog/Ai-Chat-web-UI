export const DEFAULT_BRAND_NAME = "AIChat";
export const DEFAULT_DESKTOP_APP_NAME = "AIChat Desktop";

export function normalizeBrandName(brandText?: string | null): string | null {
  if (typeof brandText !== "string") {
    return null;
  }
  const trimmed = brandText.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function resolveBrandName(brandText?: string | null): string {
  return normalizeBrandName(brandText) ?? DEFAULT_BRAND_NAME;
}

export function hasCustomBrandName(brandText?: string | null): boolean {
  const normalized = normalizeBrandName(brandText);
  return (
    normalized !== null &&
    normalized.toLowerCase() !== DEFAULT_BRAND_NAME.toLowerCase()
  );
}

export function formatComposerPlaceholder(brandText?: string | null): string {
  return `给 ${resolveBrandName(brandText)} 发消息…`;
}

export function formatAssistantName(brandText?: string | null): string {
  return `${resolveBrandName(brandText)} 助手`;
}

export function formatEndpointBadge(brandText?: string | null): string {
  return hasCustomBrandName(brandText)
    ? normalizeBrandName(brandText)!
    : DEFAULT_DESKTOP_APP_NAME;
}

export function formatWelcomeTitle(brandText?: string | null): string {
  return `欢迎使用 ${formatEndpointBadge(brandText)}`;
}

export function formatAuthTitle(
  mode: "login" | "register",
  brandText?: string | null,
): string {
  if (mode === "register") {
    return "创建新账号";
  }
  return hasCustomBrandName(brandText)
    ? `登录到 ${normalizeBrandName(brandText)!}`
    : "登录到工作区";
}

export function formatEndpointTitle(brandText?: string | null): string {
  return hasCustomBrandName(brandText)
    ? `连接你的 ${normalizeBrandName(brandText)!} 服务端`
    : "连接你的 AIChat 服务端";
}
