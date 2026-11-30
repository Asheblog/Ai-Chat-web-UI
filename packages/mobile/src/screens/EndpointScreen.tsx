import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useState } from "react";
import {
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { formatEndpointBadge, formatEndpointTitle } from "../branding";
import { KeyboardAvoidingContainer } from "../components/ui/KeyboardAvoidingContainer";
import { Badge, Button, SegmentedControl, SurfaceCard } from "../components/ui/UiPrimitives";
import { lightTap } from "../native/haptics";
import {
  DEFAULT_ENDPOINT_PROTOCOL,
  type EndpointProtocol,
  type EndpointValidationResult,
} from "../server-endpoint";
import type { AppTheme } from "../theme/tokens";
import { radii, spacing } from "../theme/tokens";
import type { ServerProfile } from "../types/mobile";

export type EndpointSaveState = "idle" | "checking" | "saving" | "saved";

const PROTOCOL_OPTIONS: Array<{ value: EndpointProtocol; label: string }> = [
  { value: "https", label: "https://" },
  { value: "http", label: "http://" },
];

type EndpointScreenProps = {
  theme: AppTheme;
  brandName?: string | null;
  endpointProtocol?: EndpointProtocol;
  endpointInput: string;
  normalizedPreview: EndpointValidationResult;
  canSubmit: boolean;
  saveState: EndpointSaveState;
  savedProfiles: ServerProfile[];
  activeProfileId: string | null;
  isLoadingStored: boolean;
  errorMessage: string | null;
  successMessage: string | null;
  onProtocolChange?: (protocol: EndpointProtocol) => void;
  onEndpointChange: (value: string) => void;
  onSaveEndpoint: () => void;
  onSelectProfile: (profile: ServerProfile) => void;
  onRemoveProfile: (profileId: string) => void;
  onCancelEdit?: () => void;
};

export function EndpointScreen({
  theme,
  brandName = null,
  endpointProtocol = DEFAULT_ENDPOINT_PROTOCOL,
  endpointInput,
  normalizedPreview,
  canSubmit,
  saveState,
  savedProfiles,
  activeProfileId,
  isLoadingStored,
  errorMessage,
  successMessage,
  onProtocolChange,
  onEndpointChange,
  onSaveEndpoint,
  onSelectProfile,
  onRemoveProfile,
  onCancelEdit,
}: EndpointScreenProps) {
  const insets = useSafeAreaInsets();
  const [showTips, setShowTips] = useState(false);
  const isSaving = saveState === "saving";

  const selectProtocol = (next: EndpointProtocol) => {
    void lightTap();
    onProtocolChange?.(next);
  };

  return (
    <KeyboardAvoidingContainer
      androidWindowTopInset={insets.top}
      behavior="padding"
      keyboardVerticalOffset={insets.top}
      style={[styles.flex, { backgroundColor: theme.background }]}
    >
      <ScrollView
        contentContainerStyle={[
          styles.container,
          { paddingBottom: Math.max(spacing.xl, insets.bottom + spacing.lg) },
        ]}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.inner}>
        <View style={styles.hero}>
          <View style={styles.brandRow}>
            <View style={[styles.brandPill, { backgroundColor: theme.primarySurface }]}>
              <MaterialCommunityIcons color={theme.signalText} name="star-four-points" size={16} />
              <Text numberOfLines={1} style={[styles.brandPillText, { color: theme.signalText }]}>
                {formatEndpointBadge(brandName)}
              </Text>
            </View>
            {onCancelEdit ? (
              <Pressable
                accessibilityLabel="返回登录页"
                accessibilityRole="button"
                accessibilityState={{ disabled: isSaving }}
                disabled={isSaving}
                hitSlop={12}
                onPress={onCancelEdit}
                style={({ pressed }) => (pressed || isSaving ? { opacity: 0.6 } : null)}
              >
                <Text style={[styles.cancelText, { color: theme.signalText }]}>返回</Text>
              </Pressable>
            ) : null}
          </View>

          <Text style={[styles.title, { color: theme.foreground }]}>
            {formatEndpointTitle(brandName)}
          </Text>
          <Text style={[styles.subtitle, { color: theme.mutedForeground }]}>
            支持局域网自托管 HTTP、公网 HTTPS 以及多服务器快速切换，跨端数据与 Web 端实时同步。
          </Text>
        </View>

        <SurfaceCard theme={theme}>
          <View style={styles.form}>
            <Text style={[styles.label, { color: theme.mutedForeground }]}>
              服务端地址
            </Text>
            <SegmentedControl
              disabled={isSaving}
              onChange={selectProtocol}
              options={PROTOCOL_OPTIONS}
              theme={theme}
              value={endpointProtocol}
            />
            <View
              style={[
                styles.inputRow,
                {
                  backgroundColor: theme.background,
                  borderColor: errorMessage ? theme.danger : theme.borderStrong,
                },
              ]}
            >
              <View
                style={[
                  styles.protocolPrefix,
                  {
                    backgroundColor: theme.surfaceSubtle,
                    borderRightColor: theme.border,
                  },
                ]}
              >
                <Text
                  numberOfLines={1}
                  style={[styles.protocolPrefixText, { color: theme.signalText }]}
                >
                  {`${endpointProtocol}://`}
                </Text>
              </View>
              <TextInput
                accessibilityLabel="服务端域名或地址"
                autoCapitalize="none"
                autoCorrect={false}
                editable={!isSaving}
                keyboardType="url"
                onChangeText={onEndpointChange}
                onSubmitEditing={() => {
                  if (canSubmit && !isLoadingStored && saveState !== "checking" && !isSaving) {
                    void lightTap();
                    onSaveEndpoint();
                  }
                }}
                placeholder={
                  endpointProtocol === "https"
                    ? "例如 chat.example.com"
                    : "例如 192.168.1.20:3001"
                }
                placeholderTextColor={theme.tertiaryForeground}
                returnKeyType="done"
                style={[styles.hostInput, { color: theme.foreground }]}
                value={endpointInput}
              />
              {endpointInput.length > 0 ? (
                <Pressable
                  accessibilityLabel="清空地址"
                  accessibilityRole="button"
                  accessibilityState={{ disabled: isSaving }}
                  disabled={isSaving}
                  hitSlop={8}
                  onPress={() => onEndpointChange("")}
                  style={({ pressed }) => [
                    styles.clearBtn,
                    pressed || isSaving ? { opacity: 0.6 } : null,
                  ]}
                >
                  <MaterialCommunityIcons
                    color={theme.tertiaryForeground}
                    name="close-circle"
                    size={18}
                  />
                </Pressable>
              ) : null}
            </View>

            {endpointInput.trim().length > 0 ? (
              <Text
                style={[
                  styles.previewText,
                  {
                    color: normalizedPreview.ok
                      ? theme.tertiaryForeground
                      : theme.warning,
                  },
                ]}
              >
                {normalizedPreview.ok
                  ? `将连接：${normalizedPreview.endpoint}`
                  : normalizedPreview.message}
              </Text>
            ) : null}

            {errorMessage ? (
              <View
                accessibilityLiveRegion="polite"
                accessibilityRole="alert"
                style={[
                  styles.notice,
                  { backgroundColor: theme.dangerSurface, borderColor: theme.danger },
                ]}
              >
                <Text style={[styles.noticeText, { color: theme.danger }]}>
                  {errorMessage}
                </Text>
              </View>
            ) : null}

            {successMessage ? (
              <View
                accessibilityLiveRegion="polite"
                style={[
                  styles.notice,
                  { backgroundColor: theme.successSurface, borderColor: theme.success },
                ]}
              >
                <Text style={[styles.noticeText, { color: theme.success }]}>
                  {successMessage}
                </Text>
              </View>
            ) : null}

            <Button
              disabled={!canSubmit || isLoadingStored}
              icon="lan-connect"
              label={isSaving ? "正在保存服务端…" : saveState === "checking" ? "正在检测服务端健康…" : "检测并连接服务端"}
              loading={isSaving || saveState === "checking"}
              onPress={() => {
                void lightTap();
                onSaveEndpoint();
              }}
              theme={theme}
            />
          </View>
        </SurfaceCard>

        {savedProfiles.length > 0 ? (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: theme.mutedForeground }]}>
              已保存的服务器 ({savedProfiles.length})
            </Text>
            {savedProfiles.map((profile) => {
              const active = profile.id === activeProfileId;
              return (
                <View
                  key={profile.id}
                  style={[
                    styles.profileCard,
                    {
                      backgroundColor: active ? theme.primarySurface : theme.surface,
                      borderColor: active ? theme.primary : theme.border,
                    },
                  ]}
                >
                  {/* 主区域与移除是并列按钮，避免嵌套 Pressable 让读屏只暴露外层。 */}
                  <Pressable
                    accessibilityLabel={`切换到服务器 ${profile.name}，${profile.endpoint}`}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active, disabled: isSaving }}
                    disabled={isSaving}
                    onPress={() => {
                      void lightTap();
                      onSelectProfile(profile);
                    }}
                    style={({ pressed }) => [styles.profilePress, pressed || isSaving ? { opacity: 0.72 } : null]}
                  >
                    <View style={styles.profileMain}>
                      <View style={styles.profileTitleRow}>
                        <Text
                          numberOfLines={1}
                          style={[
                            styles.profileName,
                            { color: active ? theme.signalText : theme.foreground },
                          ]}
                        >
                          {profile.name}
                        </Text>
                        {active ? <Badge label="当前" theme={theme} tone="signal" /> : null}
                      </View>
                      <Text
                        numberOfLines={2}
                        style={[styles.profileUrl, { color: theme.tertiaryForeground }]}
                      >
                        {profile.endpoint}
                      </Text>
                    </View>
                  </Pressable>
                  <Pressable
                    accessibilityLabel={`移除服务器 ${profile.name}`}
                    accessibilityRole="button"
                    accessibilityState={{ disabled: isSaving }}
                    disabled={isSaving}
                    hitSlop={8}
                    onPress={() => {
                      Alert.alert(
                        "移除服务器",
                        `确定要移除「${profile.name}」吗？该服务器的本地登录凭证也会一并清除。`,
                        [
                          { text: "取消", style: "cancel" },
                          {
                            text: "移除",
                            style: "destructive",
                            onPress: () => onRemoveProfile(profile.id),
                          },
                        ],
                      );
                    }}
                    style={({ pressed }) => [styles.removeBtn, pressed || isSaving ? { opacity: 0.6 } : null]}
                  >
                    <MaterialCommunityIcons
                      color={theme.tertiaryForeground}
                      name="trash-can-outline"
                      size={18}
                    />
                  </Pressable>
                </View>
              );
            })}
          </View>
        ) : null}

        <Pressable
          accessibilityLabel="局域网连接与排查提示"
          accessibilityRole="button"
          accessibilityState={{ expanded: showTips }}
          onPress={() => setShowTips((v) => !v)}
          style={({ pressed }) => [
            styles.tipsToggle,
            {
              backgroundColor: pressed ? theme.surfaceHover : theme.surface,
              borderColor: theme.border,
            },
          ]}
        >
          <View style={styles.tipsHeader}>
            <MaterialCommunityIcons color={theme.signalText} name="help-circle-outline" size={18} />
            <Text style={[styles.tipsTitle, { color: theme.foreground }]}>
              局域网连接与排查提示
            </Text>
            <MaterialCommunityIcons
              color={theme.tertiaryForeground}
              name={showTips ? "chevron-up" : "chevron-down"}
              size={18}
            />
          </View>
          {showTips ? (
            <Text style={[styles.tipsBody, { color: theme.mutedForeground }]}>
              1. 请填写后端 API 所在地址与端口（默认如 `:3001`），不要把真机里的 localhost 当作电脑地址。{"\n"}
              2. Android / iOS 均已放开局域网明文 HTTP 限制，同一 Wi-Fi 下可直接填电脑局域网 IP。{"\n"}
              3. 若使用 USB 调试 Android，可执行 `adb reverse tcp:3001 tcp:3001` 后选择 `http://` 并填写 `127.0.0.1:3001`。
            </Text>
          ) : null}
        </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingContainer>
  );
}

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  container: {
    padding: spacing.lg,
  },
  inner: {
    alignSelf: "center",
    maxWidth: 480,
    rowGap: spacing.lg,
    width: "100%",
  },
  hero: {
    paddingTop: spacing.sm,
    rowGap: 10,
  },
  brandRow: {
    alignItems: "center",
    columnGap: 12,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  brandPill: {
    alignItems: "center",
    borderRadius: radii.pill,
    columnGap: 6,
    flexDirection: "row",
    flexShrink: 1,
    minWidth: 0,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  brandPillText: {
    flexShrink: 1,
    fontSize: 13,
    fontWeight: "700",
  },
  cancelText: {
    fontSize: 15,
    fontWeight: "600",
  },
  title: {
    fontSize: 25,
    fontWeight: "800",
    lineHeight: 33,
  },
  subtitle: {
    fontSize: 14,
    lineHeight: 21,
  },
  form: {
    rowGap: 12,
  },
  label: {
    fontSize: 13,
    fontWeight: "600",
  },
  inputRow: {
    alignItems: "center",
    borderRadius: radii.md,
    borderWidth: 1,
    flexDirection: "row",
    minHeight: 48,
    overflow: "hidden",
  },
  protocolPrefix: {
    alignItems: "center",
    alignSelf: "stretch",
    borderRightWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
    justifyContent: "center",
    paddingHorizontal: 12,
  },
  protocolPrefixText: {
    fontFamily: "monospace",
    fontSize: 14,
    fontWeight: "600",
  },
  hostInput: {
    flex: 1,
    fontFamily: "monospace",
    fontSize: 14,
    minHeight: 48,
    minWidth: 0,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  clearBtn: {
    alignItems: "center",
    alignSelf: "stretch",
    justifyContent: "center",
    paddingLeft: 4,
    paddingRight: 12,
  },
  previewText: {
    fontSize: 12,
  },
  notice: {
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  noticeText: {
    fontSize: 13,
    lineHeight: 19,
  },
  section: {
    rowGap: 8,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  profileCard: {
    alignItems: "center",
    borderRadius: radii.md,
    borderWidth: 1,
    columnGap: 12,
    flexDirection: "row",
    padding: 14,
  },
  profilePress: {
    flex: 1,
    justifyContent: "center",
    minHeight: 44,
  },
  profileMain: {
    flex: 1,
    rowGap: 3,
  },
  profileTitleRow: {
    alignItems: "center",
    columnGap: 8,
    flexDirection: "row",
  },
  profileName: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "700",
  },
  profileUrl: {
    fontFamily: "monospace",
    fontSize: 12,
  },
  removeBtn: {
    alignItems: "center",
    height: 36,
    justifyContent: "center",
    width: 36,
  },
  tipsToggle: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 14,
    rowGap: 10,
  },
  tipsHeader: {
    alignItems: "center",
    columnGap: 8,
    flexDirection: "row",
  },
  tipsTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: "600",
  },
  tipsBody: {
    fontSize: 12,
    lineHeight: 19,
  },
});
