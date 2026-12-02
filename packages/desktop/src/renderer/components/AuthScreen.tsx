import { Eye, EyeOff, LogIn, UserPlus } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { AuthSession } from "../../shared/types";
import type { DesktopApiClient } from "../api/desktop-api-client";
import { formatAuthTitle } from "../domain/branding";
import { Button, SegmentedControl, SurfaceCard } from "./common/Primitives";

export type AuthMode = "login" | "register";

export type AuthScreenNotice = {
  tone: "info" | "error";
  message: string;
};

export function AuthScreen({
  apiClient,
  endpoint,
  serverName,
  brandName = null,
  sessionNotice = null,
  onDismissSessionNotice,
  onAuthenticated,
  onEditEndpoint,
}: {
  apiClient: DesktopApiClient;
  endpoint: string;
  serverName?: string;
  brandName?: string | null;
  sessionNotice?: AuthScreenNotice | null;
  onDismissSessionNotice?: () => void;
  onAuthenticated: (session: AuthSession) => Promise<void> | void;
  onEditEndpoint: () => void;
}) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [infoMessage, setInfoMessage] = useState<string | null>(null);

  const handleSubmit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (isSubmitting) return;
    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setErrorMessage("请输入用户名和密码。");
      return;
    }

    onDismissSessionNotice?.();
    setErrorMessage(null);
    setInfoMessage(null);
    setIsSubmitting(true);

    try {
      if (mode === "login") {
        const session = await apiClient.login(trimmedUser, password);
        await onAuthenticated(session);
      } else {
        const result = await apiClient.register(trimmedUser, password);
        if (result.kind === "signed-in") {
          await onAuthenticated(result.session);
        } else {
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
    <div className="centered-page">
      <div className="auth-container">
        <button
          aria-label={`更换服务端地址，当前 ${serverName ? `${serverName} · ` : ""}${endpoint}`}
          className="server-chip-btn"
          onClick={onEditEndpoint}
          type="button"
        >
          <span className="status-dot" />
          <span className="server-chip-url">
            {serverName ? `${serverName} · ` : ""}
            {endpoint}
          </span>
          <span className="server-chip-switch">更换</span>
        </button>

        <h1 className="auth-title">{formatAuthTitle(mode, brandName)}</h1>

        <SegmentedControl
          ariaLabel="认证模式"
          onChange={(next) => {
            setMode(next);
            setErrorMessage(null);
            setInfoMessage(null);
          }}
          options={[
            { value: "login", label: "登录账号" },
            { value: "register", label: "注册新用户" },
          ]}
          value={mode}
        />

        <SurfaceCard>
          <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div className="field-group">
              <label className="field-label" htmlFor="auth-username">
                用户名
              </label>
              <input
                aria-label="用户名"
                autoCapitalize="none"
                autoComplete="username"
                autoCorrect="off"
                className="input-control"
                disabled={isSubmitting}
                id="auth-username"
                onChange={(e) => setUsername(e.target.value)}
                placeholder="输入用户名"
                type="text"
                value={username}
              />
            </div>

            <div className="field-group">
              <label className="field-label" htmlFor="auth-password">
                密码
              </label>
              <div className="input-group">
                <input
                  aria-label="密码"
                  autoCapitalize="none"
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                  className="input-group-field"
                  disabled={isSubmitting}
                  id="auth-password"
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="输入密码"
                  type={showPassword ? "text" : "password"}
                  value={password}
                />
                <button
                  aria-label={showPassword ? "隐藏密码" : "显示密码"}
                  aria-pressed={showPassword}
                  className="input-group-action"
                  onClick={() => setShowPassword((v) => !v)}
                  type="button"
                >
                  {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
                </button>
              </div>
            </div>

            {errorMessage ? (
              <div className="notice-banner notice-banner--error" role="alert">
                <span>{errorMessage}</span>
              </div>
            ) : null}

            {infoMessage ? (
              <div className="notice-banner notice-banner--info" role="status">
                <span>{infoMessage}</span>
              </div>
            ) : null}

            {!errorMessage && !infoMessage && sessionNotice ? (
              <div
                className={`notice-banner ${
                  sessionNotice.tone === "error" ? "notice-banner--error" : "notice-banner--info"
                }`}
                role={sessionNotice.tone === "error" ? "alert" : "status"}
              >
                <span>{sessionNotice.message}</span>
              </div>
            ) : null}

            <Button
              disabled={isSubmitting}
              fullWidth
              icon={mode === "login" ? <LogIn size={15} /> : <UserPlus size={15} />}
              label={mode === "login" ? "安全登录" : "提交注册"}
              loading={isSubmitting}
              type="submit"
            />

            <p className="auth-footnote">
              Token 将按当前服务器隔离，使用操作系统安全凭据库（Keychain / DPAPI / Secret Service）加密保存。
            </p>
          </form>
        </SurfaceCard>
      </div>
    </div>
  );
}
