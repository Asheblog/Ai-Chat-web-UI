import { MaterialCommunityIcons } from "@expo/vector-icons";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Keyboard,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { successTap } from "../../native/haptics";
import { saveImageToLibrary, shareImageFile } from "../../native/media";
import type { AppTheme } from "../../theme/tokens";
import { radii, spacing } from "../../theme/tokens";
import { shouldAttachImageAuthHeader } from "../../utils/image-auth";

export function ImagePreviewModal({
  visible,
  imageUri,
  authToken,
  endpoint,
  onClose,
  theme,
}: {
  visible: boolean;
  imageUri: string | null;
  authToken?: string | null;
  endpoint?: string;
  onClose: () => void;
  theme: AppTheme;
}) {
  const insets = useSafeAreaInsets();
  const [busy, setBusy] = useState<"save" | "share" | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [imageState, setImageState] = useState<"loading" | "loaded" | "error">("loading");
  const [reloadNonce, setReloadNonce] = useState(0);

  useEffect(() => {
    if (visible && imageUri) {
      // 预览是独立全屏层：输入法的键盘不应继续压住底部提示与图片。
      Keyboard.dismiss();
      setImageState("loading");
      setStatusMessage(null);
    }
  }, [imageUri, visible]);

  if (!imageUri) {
    return null;
  }

  const authHeaders =
    authToken && shouldAttachImageAuthHeader(imageUri, endpoint)
      ? { Authorization: `Bearer ${authToken}` }
      : undefined;

  const handleSave = async () => {
    setBusy("save");
    setStatusMessage(null);
    const result = await saveImageToLibrary(imageUri, { authToken, endpoint });
    setBusy(null);
    if (result.ok) {
      await successTap();
      setStatusMessage("已保存到系统相册。");
    } else {
      setStatusMessage(result.message);
    }
  };

  const handleShare = async () => {
    setBusy("share");
    setStatusMessage(null);
    const result = await shareImageFile(imageUri, { authToken, endpoint });
    setBusy(null);
    if (!result.ok) {
      setStatusMessage(result.message);
    }
  };

  const handleRetryImage = () => {
    setImageState("loading");
    setReloadNonce((n) => n + 1);
  };

  return (
    <Modal
      animationType="fade"
      navigationBarTranslucent
      onRequestClose={onClose}
      statusBarTranslucent
      transparent
      visible={visible}
    >
      {/* 全屏预览自绘安全区；Modal 必须铺满系统栏，insets 才不会被系统再加一次。 */}
      {visible ? <StatusBar style="light" /> : null}
      <View style={[styles.overlay, { paddingBottom: insets.bottom }]}>
        <View
          style={[
            styles.topBar,
            { paddingTop: Math.max(spacing.md, insets.top + spacing.xs) },
          ]}
        >
          <Pressable
            accessibilityLabel="关闭图片预览"
            accessibilityRole="button"
            onPress={onClose}
            style={({ pressed }) => [styles.topBtn, pressed ? { opacity: 0.75 } : null]}
          >
            <MaterialCommunityIcons color="#FFFFFF" name="close" size={22} />
            <Text style={styles.topBtnText}>关闭</Text>
          </Pressable>
          <View style={styles.topActions}>
            <Pressable
              accessibilityLabel="保存图片"
              accessibilityRole="button"
              disabled={busy !== null}
              onPress={handleSave}
              style={({ pressed }) => [
                styles.topBtn,
                { opacity: busy !== null ? 0.55 : pressed ? 0.75 : 1 },
              ]}
            >
              {busy === "save" ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <MaterialCommunityIcons color="#FFFFFF" name="download-outline" size={20} />
              )}
              <Text style={styles.topBtnText}>保存</Text>
            </Pressable>
            <Pressable
              accessibilityLabel="分享图片"
              accessibilityRole="button"
              disabled={busy !== null}
              onPress={handleShare}
              style={({ pressed }) => [
                styles.topBtn,
                { opacity: busy !== null ? 0.55 : pressed ? 0.75 : 1 },
              ]}
            >
              {busy === "share" ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <MaterialCommunityIcons color="#FFFFFF" name="share-variant-outline" size={20} />
              )}
              <Text style={styles.topBtnText}>分享</Text>
            </Pressable>
          </View>
        </View>

        <View style={styles.imageStage}>
          {imageState === "error" ? (
            <View style={styles.errorState}>
              <MaterialCommunityIcons
                color="rgba(255,255,255,0.72)"
                name="image-broken-variant"
                size={44}
              />
              <Text style={styles.errorText}>图片加载失败，请检查网络或图片地址</Text>
              <Pressable
                accessibilityLabel="重新加载图片"
                accessibilityRole="button"
                onPress={handleRetryImage}
                style={({ pressed }) => [styles.retryBtn, pressed ? { opacity: 0.75 } : null]}
              >
                <MaterialCommunityIcons color="#FFFFFF" name="refresh" size={18} />
                <Text style={styles.topBtnText}>重试</Text>
              </Pressable>
            </View>
          ) : (
            <>
              <Image
                accessibilityLabel="图片预览"
                key={`${imageUri}:${reloadNonce}`}
                onError={() => setImageState("error")}
                onLoad={() => setImageState("loaded")}
                onLoadStart={() => setImageState("loading")}
                resizeMode="contain"
                source={authHeaders ? { uri: imageUri, headers: authHeaders } : { uri: imageUri }}
                style={styles.fullImage}
              />
              {imageState === "loading" ? (
                <View pointerEvents="none" style={styles.loadingOverlay}>
                  <ActivityIndicator color="#FFFFFF" size="large" />
                </View>
              ) : null}
            </>
          )}
        </View>

        {statusMessage ? (
          <View style={[styles.toast, { backgroundColor: theme.surface }]}>
            <Text style={[styles.toastText, { color: theme.foreground }]}>{statusMessage}</Text>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    backgroundColor: "rgba(9, 11, 10, 0.96)",
    flex: 1,
    justifyContent: "space-between",
  },
  topBar: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.lg,
  },
  topActions: {
    columnGap: spacing.sm,
    flexDirection: "row",
  },
  topBtn: {
    alignItems: "center",
    backgroundColor: "rgba(255,255,255,0.14)",
    borderRadius: radii.pill,
    columnGap: 6,
    flexDirection: "row",
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  topBtnText: {
    color: "#FFFFFF",
    fontSize: 13,
    fontWeight: "600",
  },
  imageStage: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center",
    padding: spacing.md,
  },
  fullImage: {
    height: "100%",
    width: "100%",
  },
  loadingOverlay: {
    alignItems: "center",
    bottom: 0,
    justifyContent: "center",
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  errorState: {
    alignItems: "center",
    paddingHorizontal: spacing.xl,
    rowGap: spacing.md,
  },
  errorText: {
    color: "rgba(255,255,255,0.82)",
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  retryBtn: {
    alignItems: "center",
    backgroundColor: "rgba(255,255,255,0.18)",
    borderRadius: radii.pill,
    columnGap: 6,
    flexDirection: "row",
    minHeight: 44,
    paddingHorizontal: 18,
    paddingVertical: 9,
  },
  toast: {
    alignSelf: "center",
    borderRadius: radii.pill,
    marginBottom: spacing.xl,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
  },
  toastText: {
    fontSize: 13,
    fontWeight: "600",
  },
});
