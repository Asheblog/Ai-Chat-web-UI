import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

let platformOS = "android";

vi.mock("react", async (load) => {
  const react = await load<typeof import("react")>();
  return { ...react, useMemo: <T,>(factory: () => T) => factory() };
});
vi.mock("react-native", () => ({
  Platform: { get OS() { return platformOS; } },
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "Text",
  View: "View",
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: "Icon" }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../theme/ThemeProvider", async () => {
  const { createTheme } = await import("../../theme/tokens");
  return { useAppTheme: () => ({ theme: createTheme("light", null) }) };
});
vi.mock("../../update/client-update", () => ({
  openMobileUpdateUrl: vi.fn(async () => true),
}));

import { openMobileUpdateUrl } from "../../update/client-update";
import { BottomSheetModal, Button } from "../ui/UiPrimitives";
import { UpdatePromptSheet } from "./UpdatePromptSheet";

function walk(node: unknown, visit: (el: ReactElement<any>) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  const el = node as ReactElement<any>;
  visit(el);
  if (el.props?.children) walk(el.props.children, visit);
}

function getButton(tree: ReactElement, label: string): ReactElement<any> {
  const buttons: Array<ReactElement<any>> = [];
  walk(tree, (el) => { if (el.type === Button) buttons.push(el); });
  const button = buttons.find((el) => el.props.label === label);
  expect(button).toBeDefined();
  return button!;
}

function updateResult() {
  return {
    status: "update-available" as const,
    checkedAt: "2026-12-15T10:00:00.000Z",
    currentVersion: "2.3.0",
    update: {
      currentVersion: "2.3.0",
      latestVersion: "2.4.0",
      tagName: "v2.4.0",
      releaseName: "AIChat v2.4.0",
      publishedAt: "2026-12-15T06:00:00.000Z",
      releaseNotes: "- 更新提示",
      releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.4.0",
      downloadUrl:
        "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-mobile-2.4.0-android.apk",
      assetName: "aichat-mobile-2.4.0-android.apk",
      assetSize: 64_500_000,
      checksumUrl: null,
    },
  };
}

const callbacks = () => ({ onClose: vi.fn(), onRetry: vi.fn(), onSkipVersion: vi.fn() });

afterEach(() => {
  platformOS = "android";
  vi.clearAllMocks();
});

describe("UpdatePromptSheet", () => {
  it("检查中保留关闭入口，关闭后不会覆盖用户操作", () => {
    const cb = callbacks();
    const tree = UpdatePromptSheet({
      visible: true,
      currentVersion: "2.3.0",
      checking: true,
      result: null,
      ...cb,
    });
    const sheet = tree as ReactElement<any>;
    expect(sheet.type).toBe(BottomSheetModal);
    expect(sheet.props.onClose).toBe(cb.onClose);
  });

  it("Android 更新提供 APK 说明并打开受信任的 APK 下载地址", () => {
    const cb = callbacks();
    const tree = UpdatePromptSheet({
      visible: true,
      currentVersion: "2.3.0",
      checking: false,
      result: updateResult(),
      ...cb,
    });
    const texts: string[] = [];
    walk(tree, (el) => {
      if (el.type === "Text") {
        const children = Array.isArray(el.props.children) ? el.props.children.join("") : el.props.children;
        if (typeof children === "string") texts.push(children);
      }
    });
    expect(texts.some((text) => text.includes("系统浏览器获取 APK"))).toBe(true);

    getButton(tree, "下载 Android 安装包 (APK)").props.onPress();
    expect(openMobileUpdateUrl).toHaveBeenCalledWith(updateResult().update.downloadUrl);
  });

  it("跳过当前版本时调用回调并关闭弹层", () => {
    const cb = callbacks();
    const tree = UpdatePromptSheet({
      visible: true,
      currentVersion: "2.3.0",
      checking: false,
      result: updateResult(),
      ...cb,
    });
    getButton(tree, "跳过此版本").props.onPress();
    expect(cb.onSkipVersion).toHaveBeenCalledWith("2.4.0");
    expect(cb.onClose).toHaveBeenCalledTimes(1);
  });

  it("非 Android 不显示 Android APK 提示", () => {
    platformOS = "ios";
    const tree = UpdatePromptSheet({
      visible: true,
      currentVersion: "2.3.0",
      checking: false,
      result: updateResult(),
      ...callbacks(),
    });
    const texts: string[] = [];
    walk(tree, (el) => {
      if (el.type === "Text") {
        const children = Array.isArray(el.props.children) ? el.props.children.join("") : el.props.children;
        if (typeof children === "string") texts.push(children);
      }
    });
    expect(texts.some((text) => text.includes("系统浏览器获取 APK"))).toBe(false);
  });

  it("非 Android 的初始弹层不把版本来源限定为 Android", () => {
    platformOS = "ios";
    const tree = UpdatePromptSheet({
      visible: true,
      currentVersion: "2.3.0",
      checking: false,
      result: null,
      ...callbacks(),
    });
    expect((tree as ReactElement<any>).props.subtitle).not.toContain("Android");
  });

  it("检查失败时以 alert 语义向读屏暴露错误", () => {
    const tree = UpdatePromptSheet({
      visible: true,
      currentVersion: "2.3.0",
      checking: false,
      result: {
        status: "error",
        checkedAt: "2026-12-15T10:00:00.000Z",
        currentVersion: "2.3.0",
        code: "network",
        message: "网络不可达",
        releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/latest",
      },
      ...callbacks(),
    });
    const alerts: ReactElement<any>[] = [];
    walk(tree, (el) => {
      if (el.props?.accessibilityRole === "alert") alerts.push(el);
    });
    expect(alerts).toHaveLength(1);
  });
});
