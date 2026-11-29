import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      vi.fn(),
    ],
    useRef: <T>(initial: T) => ({ current: initial }),
    useEffect: vi.fn(),
    useMemo: <T>(factory: () => T) => factory(),
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Image: () => null,
  Keyboard: { dismiss: vi.fn() },
  Linking: { openURL: vi.fn() },
  Modal: () => null,
  Platform: {
    OS: "ios",
    select: <T>(options: { ios?: T; android?: T; default?: T }) => options.ios ?? options.default,
  },
  Pressable: () => null,
  RefreshControl: () => null,
  ScrollView: () => null,
  Share: { share: vi.fn() },
  StyleSheet: {
    create: (styles: unknown) => styles,
    hairlineWidth: 1,
    absoluteFill: {},
  },
  Text: () => null,
  TextInput: () => null,
  View: () => null,
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }),
}));
vi.mock("../native/haptics", () => ({
  lightTap: vi.fn(),
  successTap: vi.fn(),
}));
vi.mock("../components/chat/ResearchPlanApprovalCard", () => ({
  ResearchPlanApprovalCard: () => null,
}));
vi.mock("../components/chat/RichMarkdown", () => ({
  RichMarkdown: () => null,
}));
vi.mock("../components/ui/KeyboardAvoidingContainer", () => ({
  KeyboardAvoidingContainer: () => null,
}));
vi.mock("../components/ui/UiPrimitives", () => ({
  ActionMenuModal: () => null,
  Badge: () => null,
  Button: () => null,
  IconButton: () => null,
  SegmentedControl: () => null,
  SurfaceCard: () => null,
}));

import { Text } from "react-native";
import { SessionDrawerContent } from "../components/drawer/SessionDrawer";
import type { MobileApiClient } from "../mobile-api-client";
import { createTheme } from "../theme/tokens";
import { AuthScreen } from "./AuthScreen";
import { EndpointScreen } from "./EndpointScreen";
import { MessageBubble } from "./MessageBubble";

type StyleRecord = Record<string, unknown>;

function flattenStyle(style: unknown): StyleRecord[] {
  return (Array.isArray(style) ? style : [style]).filter(
    (item): item is StyleRecord => Boolean(item) && typeof item === "object",
  );
}

function walkElements(node: unknown, visitor: (el: ReactElement<any>) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visitor);
    return;
  }
  const el = node as ReactElement<any>;
  if (el.props) {
    visitor(el);
    if (el.props.children) {
      walkElements(el.props.children, visitor);
    }
  }
}

function collectTextNodes(node: unknown): Array<{ text: string; el: ReactElement<any> }> {
  const results: Array<{ text: string; el: ReactElement<any> }> = [];
  walkElements(node, (el) => {
    if (el.type === Text) {
      const children = Array.isArray(el.props.children)
        ? el.props.children
        : [el.props.children];
      const joined = children
        .filter((part: unknown) => typeof part === "string" || typeof part === "number")
        .map(String)
        .join("");
      results.push({ text: joined, el });
    }
  });
  return results;
}

describe("移动端自定义品牌名 UI 渲染与长名称截断", () => {
  const lightTheme = createTheme("light");
  const longBrandName = "一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十";

  it("MessageBubble 显示自定义品牌助手名、系统提示以及默认回退，并限制单行截断", () => {
    const baseMessage = {
      id: 1,
      sessionId: 10,
      role: "assistant" as const,
      content: "你好",
      clientMessageId: null,
      createdAt: "2026-01-01T00:00:00Z",
    };

    const customTree = MessageBubble({
      message: baseMessage,
      endpoint: "https://chat.example.com",
      theme: lightTheme,
      brandName: "星云智聊",
    });
    const customTexts = collectTextNodes(customTree);
    const customRoleNode = customTexts.find((node) => node.text === "星云智聊 助手");
    expect(customRoleNode).toBeDefined();
    expect(customRoleNode!.el.props.numberOfLines).toBe(1);
    expect(flattenStyle(customRoleNode!.el.props.style)).toContainEqual(
      expect.objectContaining({ flexShrink: 1 }),
    );

    const longTree = MessageBubble({
      message: baseMessage,
      endpoint: "https://chat.example.com",
      theme: lightTheme,
      brandName: longBrandName,
    });
    const longRoleNode = collectTextNodes(longTree).find(
      (node) => node.text === `${longBrandName} 助手`,
    );
    expect(longRoleNode).toBeDefined();
    expect(longRoleNode!.el.props.numberOfLines).toBe(1);

    const fallbackTree = MessageBubble({
      message: baseMessage,
      endpoint: "https://chat.example.com",
      theme: lightTheme,
      brandName: "   ",
    });
    expect(collectTextNodes(fallbackTree).map((n) => n.text)).toContain("AIChat 助手");

    const systemTree = MessageBubble({
      message: { ...baseMessage, role: "system" },
      endpoint: "https://chat.example.com",
      theme: lightTheme,
      brandName: "星云智聊",
    });
    expect(collectTextNodes(systemTree).map((n) => n.text)).toContain("系统提示");
  });

  it("SessionDrawerContent 渲染自定义品牌名、空白回退与长品牌名截断样式", () => {
    const baseProps = {
      theme: lightTheme,
      sessions: [],
      activeSessionId: null,
      user: {
        id: 1,
        username: "alice",
        role: "USER" as const,
        status: "ACTIVE" as const,
      },
      onSelectSession: () => {},
      onNewChat: () => {},
      onTogglePin: () => {},
      onRenameSession: async () => {},
      onClearMessages: () => {},
      onDeleteSession: () => {},
      onOpenSettings: () => {},
      onOpenServers: () => {},
      onClose: () => {},
    };

    const customTree = SessionDrawerContent({
      ...baseProps,
      activeServer: {
        id: "srv-1",
        name: "星云智聊",
        endpoint: "https://chat.example.com",
        lastConnectedAt: "",
        brandText: "  星云智聊  ",
      },
    });
    const customBrandNode = collectTextNodes(customTree).find((n) => n.text === "星云智聊");
    expect(customBrandNode).toBeDefined();
    expect(customBrandNode!.el.props.numberOfLines).toBe(1);
    expect(flattenStyle(customBrandNode!.el.props.style)).toContainEqual(
      expect.objectContaining({ flexShrink: 1 }),
    );

    const fallbackTree = SessionDrawerContent({
      ...baseProps,
      activeServer: {
        id: "srv-2",
        name: "chat.example.com",
        endpoint: "https://chat.example.com",
        lastConnectedAt: "",
        brandText: "   ",
      },
    });
    expect(collectTextNodes(fallbackTree).map((n) => n.text)).toContain("AIChat");

    const longTree = SessionDrawerContent({
      ...baseProps,
      activeServer: {
        id: "srv-3",
        name: longBrandName,
        endpoint: "https://chat.example.com",
        lastConnectedAt: "",
        brandText: longBrandName,
      },
    });
    const longBrandNode = collectTextNodes(longTree).find((n) => n.text === longBrandName);
    expect(longBrandNode).toBeDefined();
    expect(longBrandNode!.el.props.numberOfLines).toBe(1);
  });

  it("EndpointScreen 渲染自定义品牌徽章/标题并在默认或 aichat 时回退", () => {
    const baseProps = {
      theme: lightTheme,
      endpointInput: "",
      normalizedPreview: { ok: false as const, message: "请输入服务端地址。" },
      canSubmit: false,
      saveState: "idle" as const,
      savedProfiles: [],
      activeProfileId: null,
      isLoadingStored: false,
      errorMessage: null,
      successMessage: null,
      onEndpointChange: () => {},
      onSaveEndpoint: () => {},
      onSelectProfile: () => {},
      onRemoveProfile: () => {},
      onCancelEdit: () => {},
    };

    const customTree = EndpointScreen({
      ...baseProps,
      brandName: "  星云智聊  ",
    });
    const customTexts = collectTextNodes(customTree);
    const badgeNode = customTexts.find((n) => n.text === "星云智聊");
    expect(badgeNode).toBeDefined();
    expect(badgeNode!.el.props.numberOfLines).toBe(1);
    expect(flattenStyle(badgeNode!.el.props.style)).toContainEqual(
      expect.objectContaining({ flexShrink: 1 }),
    );
    expect(customTexts.map((n) => n.text)).toContain("连接你的 星云智聊 服务端");

    const defaultBrandTree = EndpointScreen({
      ...baseProps,
      brandName: "aichat",
    });
    const defaultTexts = collectTextNodes(defaultBrandTree).map((n) => n.text);
    expect(defaultTexts).toContain("AIChat Mobile");
    expect(defaultTexts).toContain("连接你的 AIChat 服务端");
  });

  it("AuthScreen 登录标题随自定义品牌动态变化，默认/aichat 显示登录到工作区", () => {
    const baseProps = {
      apiClient: {} as MobileApiClient,
      endpoint: "https://chat.example.com",
      serverName: "星云智聊",
      onAuthenticated: () => {},
      onEditEndpoint: () => {},
      theme: lightTheme,
    };

    const customLoginTree = AuthScreen({
      ...baseProps,
      brandName: "  星云智聊  ",
    });
    expect(collectTextNodes(customLoginTree).map((n) => n.text)).toContain("登录到 星云智聊");

    const defaultLoginTree = AuthScreen({
      ...baseProps,
      brandName: "AIChat",
    });
    expect(collectTextNodes(defaultLoginTree).map((n) => n.text)).toContain("登录到工作区");

    const nullLoginTree = AuthScreen({
      ...baseProps,
      brandName: null,
    });
    expect(collectTextNodes(nullLoginTree).map((n) => n.text)).toContain("登录到工作区");
  });
});
