import {
  ChevronDown,
  ChevronUp,
  HelpCircle,
  Link2,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import { useState, type FormEvent } from "react";
import type { ServerProfile } from "../../shared/types";
import { formatEndpointBadge, formatEndpointTitle } from "../domain/branding";
import {
  DEFAULT_ENDPOINT_PROTOCOL,
  type EndpointProtocol,
  type EndpointValidationResult,
} from "../domain/server-endpoint";
import { Badge, Button, ConfirmModal, SegmentedControl, SurfaceCard } from "./common/Primitives";

export type EndpointSaveState = "idle" | "checking" | "saving" | "saved";

const PROTOCOL_OPTIONS: Array<{ value: EndpointProtocol; label: string }> = [
  { value: "https", label: "https://" },
  { value: "http", label: "http://" },
];

export type EndpointScreenProps = {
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
  const [showTips, setShowTips] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<ServerProfile | null>(null);
  const isChecking = saveState === "checking";
  const isSaving = saveState === "saving";
  const busy = isChecking || isSaving;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (canSubmit && !isLoadingStored && !busy) {
      onSaveEndpoint();
    }
  };

  return (
    <div className="centered-page">
      <div className="auth-container">
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="hero-top-row">
            <div className="brand-pill">
              <Sparkles size={14} />
              <span>{formatEndpointBadge(brandName)}</span>
            </div>
            {onCancelEdit ? (
              <Button disabled={isSaving} label="返回" onClick={onCancelEdit} size="sm" variant="ghost" />
            ) : null}
          </div>

          <h1 className="auth-title">{formatEndpointTitle(brandName)}</h1>
          <p className="auth-subtitle">
            支持公网 HTTPS、自托管局域网 HTTP 以及多服务器快速切换，会话与凭证按服务器严格隔离。
          </p>
        </div>

        <SurfaceCard>
          <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div className="field-group">
              <span className="field-label">服务端协议与地址</span>
              <SegmentedControl
                ariaLabel="服务端协议"
                disabled={busy}
                onChange={(next) => onProtocolChange?.(next)}
                options={PROTOCOL_OPTIONS}
                value={endpointProtocol}
              />
            </div>

            <div className={["input-group", errorMessage ? "input-group--error" : ""].filter(Boolean).join(" ")}>
              <span className="input-group-prefix">{`${endpointProtocol}://`}</span>
              <input
                aria-label="服务端域名或地址"
                autoCapitalize="none"
                autoComplete="url"
                autoCorrect="off"
                className="input-group-field input-group-field--mono"
                disabled={busy}
                onChange={(e) => onEndpointChange(e.target.value)}
                placeholder={
                  endpointProtocol === "https" ? "例如 chat.example.com" : "例如 192.168.1.20:3001"
                }
                spellCheck={false}
                type="text"
                value={endpointInput}
              />
              {endpointInput.length > 0 ? (
                <button
                  aria-label="清空地址"
                  className="input-group-action"
                  disabled={busy}
                  onClick={() => onEndpointChange("")}
                  type="button"
                >
                  <XCircle size={16} />
                </button>
              ) : null}
            </div>

            {endpointInput.trim().length > 0 ? (
              <div
                className={[
                  "endpoint-preview",
                  !normalizedPreview.ok ? "endpoint-preview--warn" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                {normalizedPreview.ok
                  ? `将连接：${normalizedPreview.endpoint}`
                  : normalizedPreview.message}
              </div>
            ) : null}

            {errorMessage ? (
              <div className="notice-banner notice-banner--error" role="alert">
                <span>{errorMessage}</span>
              </div>
            ) : null}

            {successMessage ? (
              <div className="notice-banner notice-banner--success" role="status">
                <span>{successMessage}</span>
              </div>
            ) : null}

            <Button
              disabled={!canSubmit || isLoadingStored}
              fullWidth
              icon={<Link2 size={15} />}
              label={
                isSaving
                  ? "正在保存服务端…"
                  : isChecking
                    ? "正在检测服务端健康…"
                    : "检测并连接服务端"
              }
              loading={busy}
              type="submit"
            />
          </form>
        </SurfaceCard>

        {savedProfiles.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <span className="field-label">已保存的服务器 ({savedProfiles.length})</span>
            {savedProfiles.map((profile) => {
              const active = profile.id === activeProfileId;
              return (
                <div
                  key={profile.id}
                  className={["server-card-row", active ? "server-card-row--active" : ""]
                    .filter(Boolean)
                    .join(" ")}
                >
                  <button
                    aria-label={`切换到服务器 ${profile.name}，${profile.endpoint}`}
                    aria-pressed={active}
                    className="server-card-main"
                    disabled={busy}
                    onClick={() => onSelectProfile(profile)}
                    type="button"
                  >
                    <div className="server-card-title-row">
                      <span className="server-card-name">{profile.name}</span>
                      {active ? <Badge label="当前" tone="signal" /> : null}
                    </div>
                    <span className="server-card-url">{profile.endpoint}</span>
                  </button>
                  <button
                    aria-label={`移除服务器 ${profile.name}`}
                    className="icon-btn icon-btn--ghost"
                    disabled={busy}
                    onClick={() => setConfirmRemove(profile)}
                    type="button"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              );
            })}
          </div>
        ) : null}

        <div className="tips-card">
          <button
            aria-expanded={showTips}
            className="tips-trigger"
            onClick={() => setShowTips((v) => !v)}
            type="button"
          >
            <span className="tips-trigger-left">
              <HelpCircle color="var(--signal-text)" size={16} />
              <span>连接与部署子路径提示</span>
            </span>
            {showTips ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>
          {showTips ? (
            <div className="tips-body">
              <span>1. 支持填写带子路径的反向代理地址（例如 https://example.com/aichat）。</span>
              <span>2. 本机调试可选择 http:// 并输入 127.0.0.1:3001 或 localhost:3001。</span>
              <span>3. 非回环地址使用明文 HTTP 时会弹出安全确认提示；局域网自签名证书请确认系统已信任根证书。</span>
            </div>
          ) : null}
        </div>
      </div>

      <ConfirmModal
        confirmLabel="移除"
        destructive
        message={
          confirmRemove
            ? `确定要移除「${confirmRemove.name}」吗？该服务器的本地登录凭证也会一并清除。`
            : ""
        }
        onCancel={() => setConfirmRemove(null)}
        onConfirm={() => {
          if (confirmRemove) onRemoveProfile(confirmRemove.id);
          setConfirmRemove(null);
        }}
        title="移除服务器"
        visible={Boolean(confirmRemove)}
      />
    </div>
  );
}
