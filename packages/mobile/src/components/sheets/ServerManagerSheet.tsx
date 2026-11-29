import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useEffect } from "react";
import { Alert, Keyboard, Pressable, StyleSheet, Text, View } from "react-native";

import { lightTap } from "../../native/haptics";
import type { AppTheme } from "../../theme/tokens";
import { radii } from "../../theme/tokens";
import type { ServerProfile } from "../../types/mobile";
import { Badge, BottomSheetModal, Button } from "../ui/UiPrimitives";

export function ServerManagerSheet({
  visible,
  profiles,
  activeProfileId,
  onSelectProfile,
  onRemoveProfile,
  onAddNewServer,
  onClose,
  theme,
}: {
  visible: boolean;
  profiles: ServerProfile[];
  activeProfileId: string | null;
  onSelectProfile: (profile: ServerProfile) => void;
  onRemoveProfile: (profileId: string) => void;
  onAddNewServer: () => void;
  onClose: () => void;
  theme: AppTheme;
}) {
  useEffect(() => {
    if (visible) Keyboard.dismiss();
  }, [visible]);

  return (
    <BottomSheetModal
      onClose={onClose}
      subtitle="每个服务器独立保存登录凭证，切换时自动隔离会话"
      theme={theme}
      title="多服务器连接管理"
      visible={visible}
    >
      {profiles.length === 0 ? (
        <Text style={[styles.emptyText, { color: theme.tertiaryForeground }]}>
          尚未保存任何服务端配置。
        </Text>
      ) : (
        profiles.map((profile) => {
          const active = profile.id === activeProfileId;
          return (
            <View
              key={profile.id}
              style={[
                styles.card,
                {
                  backgroundColor: active ? theme.primarySurface : theme.background,
                  borderColor: active ? theme.primary : theme.border,
                },
              ]}
            >
              {/* 主区域与删除是并列按钮，避免嵌套 Pressable 让读屏只暴露外层。 */}
              <Pressable
                accessibilityHint="切换会话与登录凭证到该服务器"
                accessibilityLabel={`切换到服务器 ${profile.name}，${profile.endpoint}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  void lightTap();
                  onSelectProfile(profile);
                  onClose();
                }}
                style={({ pressed }) => [styles.cardMain, pressed ? { opacity: 0.72 } : null]}
              >
                <View style={styles.cardTitleWrap}>
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.cardTitle,
                      { color: active ? theme.signalText : theme.foreground },
                    ]}
                  >
                    {profile.name}
                  </Text>
                  {active ? <Badge label="当前" theme={theme} tone="signal" /> : null}
                </View>
                <Text numberOfLines={2} style={[styles.endpoint, { color: theme.tertiaryForeground }]}>
                  {profile.endpoint}
                </Text>
              </Pressable>
              <Pressable
                accessibilityLabel={`删除服务器 ${profile.name}`}
                accessibilityRole="button"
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
                style={({ pressed }) => [styles.deleteBtn, pressed ? { opacity: 0.6 } : null]}
              >
                <MaterialCommunityIcons
                  color={theme.tertiaryForeground}
                  name="trash-can-outline"
                  size={18}
                />
              </Pressable>
            </View>
          );
        })
      )}

      <Button
        icon="server-plus"
        label="添加或配置新服务器"
        onPress={() => {
          onClose();
          onAddNewServer();
        }}
        theme={theme}
        variant="secondary"
      />
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  emptyText: {
    fontSize: 13,
    paddingVertical: 12,
    textAlign: "center",
  },
  card: {
    alignItems: "center",
    borderRadius: radii.md,
    borderWidth: 1,
    columnGap: 8,
    flexDirection: "row",
    padding: 12,
  },
  cardMain: {
    flex: 1,
    justifyContent: "center",
    minHeight: 44,
    rowGap: 4,
  },
  cardTitleWrap: {
    alignItems: "center",
    columnGap: 8,
    flexDirection: "row",
  },
  cardTitle: {
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "700",
  },
  endpoint: {
    fontFamily: "monospace",
    fontSize: 12,
  },
  deleteBtn: {
    alignItems: "center",
    height: 36,
    justifyContent: "center",
    width: 36,
  },
});
