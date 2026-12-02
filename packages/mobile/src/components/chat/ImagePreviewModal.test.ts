import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  saveImageToLibrary: vi.fn().mockResolvedValue({ ok: true }),
  shareImageFile: vi.fn().mockResolvedValue({ ok: true }),
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      vi.fn(),
    ],
    useEffect: vi.fn(),
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Image: "Image",
  Keyboard: { dismiss: vi.fn() },
  Modal: "Modal",
  Pressable: "Pressable",
  StyleSheet: { create: (styles: unknown) => styles },
  Text: "Text",
  View: "View",
}));
vi.mock("expo-status-bar", () => ({ StatusBar: () => null }));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../native/haptics", () => ({ successTap: vi.fn() }));
vi.mock("../../native/media", () => ({
  saveImageToLibrary: hooks.saveImageToLibrary,
  shareImageFile: hooks.shareImageFile,
}));

import { createTheme } from "../../theme/tokens";
import { ImagePreviewModal } from "./ImagePreviewModal";

function findElements(
  node: unknown,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
  acc: Array<ReactElement<Record<string, unknown>>> = [],
): Array<ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== "object") return acc;
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, acc);
    return acc;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props) {
    if (predicate(el)) acc.push(el);
    if (el.props.children) findElements(el.props.children, predicate, acc);
  }
  return acc;
}

describe("ImagePreviewModal auth header alignment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("attaches Authorization header for same-origin images and forwards auth to save/share", async () => {
    const tree = ImagePreviewModal({
      visible: true,
      imageUri: "https://chat.example.com/chat-images/preview.png",
      authToken: "jwt-abc",
      endpoint: "https://chat.example.com/sub",
      onClose: vi.fn(),
      theme: createTheme("light", null),
    });

    const images = findElements(tree, (el) => el.type === "Image");
    expect(images).toHaveLength(1);
    expect(images[0]?.props.source).toEqual({
      uri: "https://chat.example.com/chat-images/preview.png",
      headers: { Authorization: "Bearer jwt-abc" },
    });

    const buttons = findElements(tree, (el) => el.type === "Pressable");
    const saveBtn = buttons.find((b) => b.props.accessibilityLabel === "保存图片");
    const shareBtn = buttons.find((b) => b.props.accessibilityLabel === "分享图片");
    await (saveBtn?.props.onPress as () => Promise<void>)();
    await (shareBtn?.props.onPress as () => Promise<void>)();

    expect(hooks.saveImageToLibrary).toHaveBeenCalledWith(
      "https://chat.example.com/chat-images/preview.png",
      { authToken: "jwt-abc", endpoint: "https://chat.example.com/sub" },
    );
    expect(hooks.shareImageFile).toHaveBeenCalledWith(
      "https://chat.example.com/chat-images/preview.png",
      { authToken: "jwt-abc", endpoint: "https://chat.example.com/sub" },
    );
  });

  it("omits Authorization header for cross-origin images", () => {
    const tree = ImagePreviewModal({
      visible: true,
      imageUri: "https://cdn.thirdparty.com/pic.png",
      authToken: "jwt-abc",
      endpoint: "https://chat.example.com",
      onClose: vi.fn(),
      theme: createTheme("light", null),
    });

    const images = findElements(tree, (el) => el.type === "Image");
    expect(images[0]?.props.source).toEqual({
      uri: "https://cdn.thirdparty.com/pic.png",
    });
  });
});
