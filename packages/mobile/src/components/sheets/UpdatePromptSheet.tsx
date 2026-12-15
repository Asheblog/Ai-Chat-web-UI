import { MaterialCommunityIcons } from "@expo/vector-icons";
import { Platform, StyleSheet, Text, View } from "react-native";
import {
  formatAssetSize,
  type ClientUpdateCheckResult,
} from "@aichat/shared/client-update";

import { useAppTheme } from "../../theme/ThemeProvider";
import { spacing } from "../../theme/tokens";
import { openMobileUpdateUrl } from "../../update/client-update";
import { BottomSheetModal, Badge, Button, SurfaceCard } from "../ui/UiPrimitives";

function formatPublishedDate(value: string | null): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

export function UpdatePromptSheet({
  visible,
  currentVersion,
  checking,
  result,
  onClose,
  onRetry,
  onSkipVersion,
  onOpenUrl = openMobileUpdateUrl,
}: {
  visible: boolean;
  currentVersion: string;
  checking: boolean;
  result: ClientUpdateCheckResult | null;
  onClose: () => void;
  onRetry: () => void;
  onSkipVersion: (version: string) => void;
  onOpenUrl?: (url: string | null | undefined) => Promise<boolean>;
}) {
  const { theme } = useAppTheme();
  const isAndroid = Platform.OS === "android";

  if (checking) {
    return (
      <BottomSheetModal
        onClose={onClose}
        subtitle="正在从 GitHub Releases 获取最新正式版本"
        theme={theme}
        title="检查更新"
        visible={visible}
      >
        <View style={styles.centerBlock}>
          <MaterialCommunityIcons color={theme.primary} name="update" size={28} />
          <Text style={[styles.statusText, { color: theme.mutedForeground }]}>
            正在检查最新版本…
          </Text>
        </View>
      </BottomSheetModal>
    );
  }

  if (!result) {
    return (
      <BottomSheetModal
        onClose={onClose}
        subtitle={isAndroid ? "获取最新 Android 客户端版本" : "获取最新正式发布版本"}
        theme={theme}
        title="检查更新"
        visible={visible}
      >
        <Text style={[styles.bodyText, { color: theme.mutedForeground }]}>
          点击下方按钮重新检查最新发布版本。
        </Text>
        <Button
          icon="refresh"
          label="重新检查"
          onPress={onRetry}
          theme={theme}
        />
      </BottomSheetModal>
    );
  }

  if (result.status === "update-available") {
    const { update } = result;
    const publishedDate = formatPublishedDate(update.publishedAt);
    const sizeLabel = formatAssetSize(update.assetSize);
    const assetLine = update.assetName
      ? [update.assetName, sizeLabel].filter(Boolean).join(" · ")
      : null;
    return (
      <BottomSheetModal
        onClose={onClose}
        subtitle={`当前 v${currentVersion} → 最新 v${update.latestVersion}`}
        theme={theme}
        title="发现新版本"
        visible={visible}
      >
        <View style={styles.metaRow}>
          <Badge label={`v${update.latestVersion}`} theme={theme} tone="signal" />
          {publishedDate ? (
            <Text style={[styles.metaText, { color: theme.mutedForeground }]}>
              发布于 {publishedDate}
            </Text>
          ) : null}
        </View>

        {assetLine ? (
          <Text style={[styles.assetText, { color: theme.tertiaryForeground }]}>
            {assetLine}
          </Text>
        ) : null}

        {update.releaseNotes ? (
          <SurfaceCard subtle theme={theme}>
            <Text style={[styles.notesText, { color: theme.foreground }]}>
              {update.releaseNotes}
            </Text>
          </SurfaceCard>
        ) : (
          <Text style={[styles.bodyText, { color: theme.mutedForeground }]}>
            包含功能改进与问题修复，建议升级到最新版本。
          </Text>
        )}

        {isAndroid ? (
          <View
            style={[
              styles.tipBox,
              { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
            ]}
          >
            <Text style={[styles.tipText, { color: theme.tertiaryForeground }]}>
              点击下载将调用系统浏览器获取 APK。若旧版为免密自签名构建且安装时提示签名冲突，请先卸载旧版本后再安装。
            </Text>
          </View>
        ) : null}

        <Button
          icon="download"
          label={update.downloadUrl ? (isAndroid ? "下载 Android 安装包 (APK)" : "下载安装包") : "前往下载"}
          onPress={() => void onOpenUrl(update.downloadUrl ?? update.releaseUrl)}
          theme={theme}
        />
        <Button
          icon="open-in-new"
          label="查看 GitHub 发布页"
          onPress={() => void onOpenUrl(update.releaseUrl)}
          theme={theme}
          variant="secondary"
        />
        <View style={styles.secondaryRow}>
          <Button
            icon="skip-next"
            label="跳过此版本"
            onPress={() => {
              onSkipVersion(update.latestVersion);
              onClose();
            }}
            style={styles.secondaryBtn}
            theme={theme}
            variant="ghost"
          />
          <Button
            label="稍后提醒"
            onPress={onClose}
            style={styles.secondaryBtn}
            theme={theme}
            variant="ghost"
          />
        </View>
      </BottomSheetModal>
    );
  }

  if (result.status === "up-to-date") {
    return (
      <BottomSheetModal
        onClose={onClose}
        subtitle={`最新正式版本 v${result.latestVersion}`}
        theme={theme}
        title="检查更新"
        visible={visible}
      >
        <View style={styles.centerBlock}>
          <MaterialCommunityIcons color={theme.success} name="check-circle-outline" size={28} />
          <Text style={[styles.okText, { color: theme.foreground }]}>
            当前已是最新版本（v{currentVersion}）
          </Text>
        </View>
        <Button
          icon="open-in-new"
          label="查看 GitHub 发布页"
          onPress={() => void onOpenUrl(result.releaseUrl)}
          theme={theme}
          variant="secondary"
        />
        <Button label="关闭" onPress={onClose} theme={theme} variant="ghost" />
      </BottomSheetModal>
    );
  }

  return (
    <BottomSheetModal
      onClose={onClose}
      subtitle="在线更新检测遇到问题"
      theme={theme}
      title="检查更新失败"
      visible={visible}
    >
      <View
        style={[
          styles.errorBox,
          { backgroundColor: theme.dangerSurface, borderColor: theme.danger },
        ]}
      >
        <MaterialCommunityIcons color={theme.danger} name="alert-circle-outline" size={18} />
        <Text
          accessibilityRole="alert"
          style={[styles.errorText, { color: theme.danger }]}
        >
          {result.message}
        </Text>
      </View>
      <Button icon="refresh" label="重试" onPress={onRetry} theme={theme} />
      <Button
        icon="open-in-new"
        label="查看 GitHub 发布页"
        onPress={() => void onOpenUrl(result.releaseUrl)}
        theme={theme}
        variant="secondary"
      />
      <Button label="关闭" onPress={onClose} theme={theme} variant="ghost" />
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  centerBlock: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: spacing.lg,
    rowGap: spacing.sm,
  },
  statusText: {
    fontSize: 13,
    lineHeight: 19,
  },
  okText: {
    fontSize: 15,
    fontWeight: "600",
    lineHeight: 22,
    textAlign: "center",
  },
  bodyText: {
    fontSize: 13,
    lineHeight: 20,
  },
  metaRow: {
    alignItems: "center",
    columnGap: spacing.sm,
    flexDirection: "row",
    flexWrap: "wrap",
  },
  metaText: {
    fontSize: 12,
    lineHeight: 18,
  },
  assetText: {
    fontSize: 12,
    lineHeight: 18,
  },
  notesText: {
    fontSize: 13,
    lineHeight: 20,
  },
  tipBox: {
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
  },
  tipText: {
    fontSize: 12,
    lineHeight: 18,
  },
  secondaryRow: {
    columnGap: spacing.sm,
    flexDirection: "row",
  },
  secondaryBtn: {
    flex: 1,
  },
  errorBox: {
    alignItems: "flex-start",
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: spacing.sm,
    flexDirection: "row",
    padding: spacing.md,
  },
  errorText: {
    flex: 1,
    flexShrink: 1,
    fontSize: 13,
    lineHeight: 19,
  },
});
