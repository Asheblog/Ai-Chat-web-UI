import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useEffect, useMemo, useState } from "react";
import { Keyboard, Pressable, StyleSheet, Text, TextInput, View } from "react-native";

import { selectionTap } from "../../native/haptics";
import type { ModelItem } from "../../session-types";
import type { AppTheme } from "../../theme/tokens";
import { radii, spacing } from "../../theme/tokens";
import { Badge, BottomSheetModal } from "../ui/UiPrimitives";

export function ModelPickerSheet({
  visible,
  models,
  selectedModelId,
  selectedConnectionId,
  disabled = false,
  onSelectModel,
  onClose,
  theme,
}: {
  visible: boolean;
  models: ModelItem[];
  selectedModelId: string | null;
  selectedConnectionId?: number | null;
  disabled?: boolean;
  onSelectModel: (model: ModelItem) => void;
  onClose: () => void;
  theme: AppTheme;
}) {
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (visible) {
      // 打开面板时收起输入法，让搜索框与模型列表完整可见。
      Keyboard.dismiss();
    } else {
      setQuery("");
    }
  }, [visible]);

  const usableCount = useMemo(
    () => models.filter((m) => m.modelType !== "embedding" && m.accessDecision !== "deny").length,
    [models],
  );

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const usable = models.filter(
      (m) => m.modelType !== "embedding" && m.accessDecision !== "deny",
    );
    const filtered = q
      ? usable.filter((m) =>
          `${m.name} ${m.rawId} ${m.channelName ?? ""} ${m.provider}`
            .toLowerCase()
            .includes(q),
        )
      : usable;

    const groups = new Map<string, ModelItem[]>();
    for (const model of filtered) {
      const groupName = model.channelName || model.provider || "默认模型组";
      const bucket = groups.get(groupName) ?? [];
      bucket.push(model);
      groups.set(groupName, bucket);
    }
    return Array.from(groups.entries());
  }, [models, query]);

  return (
    <BottomSheetModal
      onClose={onClose}
      subtitle={
        disabled
          ? `回复生成中，暂不可切换模型 · 共 ${usableCount} 个可用模型`
          : `共 ${usableCount} 个可用模型`
      }
      theme={theme}
      title="选择对话模型"
      visible={visible}
    >
      <View
        style={[
          styles.searchBox,
          { backgroundColor: theme.background, borderColor: theme.border },
        ]}
      >
        <MaterialCommunityIcons color={theme.tertiaryForeground} name="magnify" size={18} />
        <TextInput
          multiline={false}
          onChangeText={setQuery}
          placeholder="搜索模型名称或通道…"
          placeholderTextColor={theme.tertiaryForeground}
          returnKeyType="search"
          style={[styles.searchInput, { color: theme.foreground }]}
          value={query}
        />
        {query.length > 0 ? (
          <Pressable
            accessibilityLabel="清除搜索"
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => setQuery("")}
            style={styles.clearBtn}
          >
            <MaterialCommunityIcons
              color={theme.tertiaryForeground}
              name="close-circle"
              size={16}
            />
          </Pressable>
        ) : null}
      </View>

      {grouped.length === 0 ? (
        <Text style={[styles.emptyText, { color: theme.tertiaryForeground }]}>
          未找到匹配的可用模型。
        </Text>
      ) : (
        grouped.map(([groupName, items]) => (
          <View key={groupName} style={styles.group}>
            <Text style={[styles.groupTitle, { color: theme.tertiaryForeground }]}>
              {groupName}
            </Text>
            {items.map((model) => {
              const matchesId =
                model.id === selectedModelId || model.rawId === selectedModelId;
              const matchesConnection =
                selectedConnectionId === undefined || selectedConnectionId === null
                  ? true
                  : model.connectionId === selectedConnectionId;
              const active = Boolean(selectedModelId) && matchesId && matchesConnection;

              return (
                <Pressable
                  accessibilityHint={`来自 ${groupName}`}
                  accessibilityRole="button"
                  accessibilityState={{ disabled, selected: active }}
                  disabled={disabled}
                  key={`${model.connectionId ?? "x"}-${model.id}`}
                  onPress={() => {
                    if (disabled) return;
                    void selectionTap();
                    onSelectModel(model);
                    onClose();
                  }}
                  style={[
                    styles.item,
                    {
                      backgroundColor: active ? theme.primarySurface : theme.background,
                      borderColor: active ? theme.primary : theme.border,
                      opacity: disabled ? 0.55 : 1,
                    },
                  ]}
                >
                  <View style={styles.itemBody}>
                    <View style={styles.itemTop}>
                      <Text
                        numberOfLines={1}
                        style={[
                          styles.itemTitle,
                          { color: active ? theme.signalText : theme.foreground },
                        ]}
                      >
                        {model.name || model.rawId}
                      </Text>
                      {active ? (
                        <MaterialCommunityIcons
                          color={theme.signalText}
                          name="check-circle"
                          size={18}
                        />
                      ) : null}
                    </View>
                    <View style={styles.badgeRow}>
                      <Badge label={model.provider} theme={theme} />
                      {model.capabilities?.reasoning ? (
                        <Badge label="推理" theme={theme} tone="signal" />
                      ) : null}
                      {model.capabilities?.vision ? (
                        <Badge label="视觉" theme={theme} tone="success" />
                      ) : null}
                    </View>
                  </View>
                </Pressable>
              );
            })}
          </View>
        ))
      )}
    </BottomSheetModal>
  );
}

const styles = StyleSheet.create({
  searchBox: {
    alignItems: "center",
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 8,
    flexDirection: "row",
    height: 44,
    paddingHorizontal: 12,
  },
  searchInput: {
    flex: 1,
    fontSize: 14,
    includeFontPadding: false,
    paddingVertical: 0,
    textAlignVertical: "center",
  },
  clearBtn: {
    alignItems: "center",
    height: 32,
    justifyContent: "center",
    width: 32,
  },
  emptyText: {
    fontSize: 14,
    paddingVertical: spacing.lg,
    textAlign: "center",
  },
  group: {
    rowGap: 8,
  },
  groupTitle: {
    fontSize: 12,
    fontWeight: "700",
    marginTop: 4,
  },
  item: {
    borderRadius: radii.md,
    borderWidth: 1,
    paddingHorizontal: 14,
    paddingVertical: 11,
  },
  itemBody: {
    rowGap: 6,
  },
  itemTop: {
    alignItems: "center",
    columnGap: 8,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  itemTitle: {
    flex: 1,
    fontSize: 14,
    fontWeight: "700",
  },
  badgeRow: {
    columnGap: 6,
    flexDirection: "row",
    flexWrap: "wrap",
    rowGap: 4,
  },
});
