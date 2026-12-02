import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AuthSession } from "../auth-types";
import { formatAuthTitle } from "../branding";
import { KeyboardAvoidingContainer } from "../components/ui/KeyboardAvoidingContainer";
import { Button, SegmentedControl, SurfaceCard } from "../components/ui/UiPrimitives";
import type { MobileApiClient } from "../mobile-api-client";
import { lightTap, successTap } from "../native/haptics";
import type { AppTheme } from "../theme/tokens";
import { radii, spacing } from "../theme/tokens";

type AuthMode = "login" | "register";

type AuthInputSemantics = {
  username: {
    accessibilityLabel: string;
    autoCapitalize: "none";
    autoCorrect: boolean;
    autoComplete: "username";
    textContentType: "username";
  };
  password: {
    accessibilityLabel: string;
    autoCapitalize: "none";
    autoComplete: "current-password" | "new-password";
    textContentType: "password" | "newPassword";
  };
};

/** 登录复用系统已保存的账号密码，注册只应提示用户新建密码。 */
export function authInputSemantics(mode: AuthMode): AuthInputSemantics {
  return {
    username: {
      accessibilityLabel: "用户名",
      autoCapitalize: "none",
      autoCorrect: false,
      autoComplete: "username",
      textContentType: "username",
    },
    password: {
      accessibilityLabel: "密码",
      autoCapitalize: "none",
      autoComplete: mode === "login" ? "current-password" : "new-password",
      textContentType: mode === "login" ? "password" : "newPassword",
    },
  };
}

/** 图标按钮没有可见文字，读屏时需要随状态翻转的动作名。 */
export function passwordToggleAccessibility(visible: boolean) {
  return {
    accessibilityRole: "button" as const,
    accessibilityLabel: visible ? "隐藏密码" : "显示密码",
    accessibilityState: { selected: visible },
  };
}

type AuthScreenProps = {
  apiClient: MobileApiClient;
  endpoint: string;
  serverName?: string;
  brandName?: string | null;
  noticeMessage?: string | null;
  onDismissNotice?: () => void;
  onAuthenticated: (session: AuthSession) => Promise<void> | void;
  onEditEndpoint: () => void;
  theme: AppTheme;
};

export function AuthScreen({
  apiClient,
  endpoint,
  serverName,
  brandName = null,
  noticeMessage = null,
  onDismissNotice,
  onAuthenticated,
  onEditEndpoint,
  theme,
}: AuthScreenProps) {
  const insets = useSafeAreaInsets();
  const passwordInputRef = useRef<TextInput>(null);
  const [mode, setMode] = useState<AuthMode>("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  const handleSubmit = async () => {
    // 键盘 “完成” 与按钮共用同一提交入口：提交中再次触发不得重复发起登录/注册。
    if (isSubmitting) return;
    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setErrorMessage("请输入用户名和密码。");
      return;
    }

    setErrorMessage(null);
    setInfoMessage(null);
    onDismissNotice?.();
    setIsSubmitting(true);

    try {
      if (mode === "login") {
        const session = await apiClient.login(trimmedUser, password);
        await successTap();
        await onAuthenticated(session);
      } else {
        const result = await apiClient.register(trimmedUser, password);
        if (result.kind === "signed-in") {
          await successTap();
          await onAuthenticated(result.session);
        } else {
          await lightTap();
          setInfoMessage(result.message ?? "注册已提交，请等待管理员审核后登录。");
          setMode("login");
        }
      }
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "认证失败，请重试。");
    } finally {
      setIsSubmitting(false);
    }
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
        <Pressable
          accessibilityLabel={`更换服务端地址，当前 ${serverName ? `${serverName} · ` : ""}${endpoint}`}
          accessibilityRole="button"
          onPress={onEditEndpoint}
          style={[
            styles.serverChip,
            { backgroundColor: theme.surface, borderColor: theme.border },
          ]}
        >
          <View style={[styles.dot, { backgroundColor: theme.success }]} />
          <Text numberOfLines={1} style={[styles.serverText, { color: theme.mutedForeground }]}>
            {serverName ? `${serverName} · ` : ""}
            {endpoint}
          </Text>
          <Text style={[styles.switchText, { color: theme.signalText }]}>更换</Text>
        </Pressable>

        <Text style={[styles.title, { color: theme.foreground }]}>
          {formatAuthTitle(mode, brandName)}
        </Text>

        <SegmentedControl
          onChange={(next) => {
            setMode(next);
            setErrorMessage(null);
            setInfoMessage(null);
            onDismissNotice?.();
          }}
          options={[
            { value: "login", label: "登录账号" },
            { value: "register", label: "注册新用户" },
          ]}
          theme={theme}
          value={mode}
        />

        <SurfaceCard theme={theme}>
          <View style={styles.form}>
            <View style={styles.field}>
              <Text style={[styles.label, { color: theme.mutedForeground }]}>用户名</Text>
              <TextInput
                {...authInputSemantics(mode).username}
                onChangeText={setUsername}
                onSubmitEditing={() => passwordInputRef.current?.focus()}
                placeholder="输入用户名"
                placeholderTextColor={theme.tertiaryForeground}
                returnKeyType="next"
                submitBehavior="submit"
                style={[
                  styles.input,
                  {
                    backgroundColor: theme.background,
                    borderColor: theme.borderStrong,
                    color: theme.foreground,
                  },
                ]}
                value={username}
              />
            </View>

            <View style={styles.field}>
              <Text style={[styles.label, { color: theme.mutedForeground }]}>密码</Text>
              <View
                style={[
                  styles.passwordWrap,
                  {
                    backgroundColor: theme.background,
                    borderColor: theme.borderStrong,
                  },
                ]}
              >
                <TextInput
                  ref={passwordInputRef}
                  {...authInputSemantics(mode).password}
                  onChangeText={setPassword}
                  onSubmitEditing={() => void handleSubmit()}
                  placeholder="输入密码"
                  placeholderTextColor={theme.tertiaryForeground}
                  returnKeyType="done"
                  secureTextEntry={!showPassword}
                  style={[styles.passwordInput, { color: theme.foreground }]}
                  value={password}
                />
                <Pressable
                  {...passwordToggleAccessibility(showPassword)}
                  hitSlop={12}
                  onPress={() => setShowPassword((v) => !v)}
                  style={({ pressed }) => (pressed ? { opacity: 0.6 } : null)}
                >
                  <MaterialCommunityIcons
                    color={theme.tertiaryForeground}
                    name={showPassword ? "eye-off-outline" : "eye-outline"}
                    size={20}
                  />
                </Pressable>
              </View>
            </View>

            {errorMessage ? (
              <View
                accessibilityLiveRegion="polite"
                accessibilityRole="alert"
                style={[
                  styles.banner,
                  { backgroundColor: theme.dangerSurface, borderColor: theme.danger },
                ]}
              >
                <Text style={[styles.bannerText, { color: theme.danger }]}>
                  {errorMessage}
                </Text>
              </View>
            ) : null}

            {infoMessage ?? noticeMessage ? (
              <View
                accessibilityLiveRegion="polite"
                style={[
                  styles.banner,
                  { backgroundColor: theme.primarySurface, borderColor: theme.primary },
                ]}
              >
                <Text style={[styles.bannerText, { color: theme.signalText }]}>
                  {infoMessage ?? noticeMessage}
                </Text>
              </View>
            ) : null}

            <Button
              disabled={isSubmitting}
              icon={mode === "login" ? "login" : "account-plus-outline"}
              label={mode === "login" ? "安全登录" : "提交注册"}
              loading={isSubmitting}
              onPress={handleSubmit}
              theme={theme}
            />

            <Text style={[styles.footnote, { color: theme.tertiaryForeground }]}>
              Token 将按当前服务器隔离，使用 iOS Keychain / Android Keystore 加密保存。
            </Text>
          </View>
        </SurfaceCard>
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
  serverChip: {
    alignItems: "center",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 8,
    flexDirection: "row",
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  dot: {
    borderRadius: 4,
    height: 8,
    width: 8,
  },
  serverText: {
    flex: 1,
    fontSize: 12,
  },
  switchText: {
    fontSize: 13,
    fontWeight: "600",
  },
  title: {
    fontSize: 25,
    fontWeight: "800",
  },
  form: {
    rowGap: 14,
  },
  field: {
    rowGap: 6,
  },
  label: {
    fontSize: 13,
    fontWeight: "600",
  },
  input: {
    borderRadius: radii.md,
    borderWidth: 1,
    fontSize: 15,
    minHeight: 48,
    paddingHorizontal: 14,
  },
  passwordWrap: {
    alignItems: "center",
    borderRadius: radii.md,
    borderWidth: 1,
    columnGap: 8,
    flexDirection: "row",
    minHeight: 48,
    paddingHorizontal: 14,
  },
  passwordInput: {
    flex: 1,
    fontSize: 15,
  },
  banner: {
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  bannerText: {
    fontSize: 13,
    lineHeight: 19,
  },
  footnote: {
    fontSize: 12,
    lineHeight: 18,
    textAlign: "center",
  },
});
