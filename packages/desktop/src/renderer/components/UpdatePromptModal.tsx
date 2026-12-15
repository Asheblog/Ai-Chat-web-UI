import { AlertCircle, CheckCircle2, Clock, Download, ExternalLink, Loader2 } from "lucide-react";
import {
  formatAssetSize,
  isTrustedReleaseUrl,
  type ClientUpdateCheckResult,
} from "@aichat/shared/client-update";
import { Modal, Button } from "./common/Primitives";
import { openExternalUrl } from "./common/native-helpers";

function formatPublishedAt(value: string | null): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

export function UpdatePromptModal({
  visible,
  platform,
  currentVersion,
  checking,
  result,
  onClose,
  onRetry,
  onSkipVersion,
  onOpenExternal = openExternalUrl,
}: {
  visible: boolean;
  platform: string;
  currentVersion: string;
  checking: boolean;
  result: ClientUpdateCheckResult | null;
  onClose: () => void;
  onRetry: () => void;
  onSkipVersion: (version: string) => void;
  onOpenExternal?: (url: string) => Promise<boolean> | boolean;
}) {
  const openTrustedExternal = (url: string | null | undefined) => {
    if (!isTrustedReleaseUrl(url)) return;
    void onOpenExternal(url);
  };

  if (checking) {
    return (
      <Modal
        onClose={onClose}
        size="sm"
        subtitle="正在从 GitHub Releases 获取最新正式版本信息"
        title="检查更新"
        visible={visible}
      >
        <div className="update-modal-status" role="status">
          <Loader2 className="spin" size={22} color="var(--primary)" />
          <span>正在检查最新版本…</span>
        </div>
      </Modal>
    );
  }

  if (!result) {
    return (
      <Modal
        onClose={onClose}
        footer={
          <>
            <Button label="稍后提醒" onClick={onClose} variant="secondary" />
            <Button label="重新检查" onClick={onRetry} />
          </>
        }
        size="md"
        title="检查更新"
        visible={visible}
      >
        <p className="update-modal-desc">点击「重新检查」获取最新发布版本。</p>
      </Modal>
    );
  }

  if (result.status === "update-available") {
    const { update } = result;
    const publishedLabel = formatPublishedAt(update.publishedAt);
    const sizeLabel = formatAssetSize(update.assetSize);
    const assetMeta = update.assetName
      ? [update.assetName, sizeLabel].filter(Boolean).join(" · ")
      : null;

    return (
      <Modal
        footer={
          <div className="update-modal-footer-wrap">
            <div className="update-modal-footer-left">
              <Button
                label="跳过此版本"
                onClick={() => {
                  onSkipVersion(update.latestVersion);
                  onClose();
                }}
                size="sm"
                variant="ghost"
              />
              <Button label="稍后提醒" onClick={onClose} size="sm" variant="secondary" />
            </div>
            <div className="update-modal-footer-right">
              <Button
                icon={<ExternalLink size={14} />}
                label="查看发布页"
                onClick={() => openTrustedExternal(update.releaseUrl)}
                size="sm"
                variant={update.downloadUrl ? "secondary" : "signal"}
              />
              {update.downloadUrl ? (
                <Button
                  icon={<Download size={14} />}
                  label={platform === "win32" ? "下载 Windows 安装包" : "下载安装包"}
                  onClick={() => openTrustedExternal(update.downloadUrl)}
                  size="sm"
                  variant="signal"
                />
              ) : null}
            </div>
          </div>
        }
        onClose={onClose}
        size="md"
        subtitle={`当前版本 v${currentVersion} → 最新版本 v${update.latestVersion}`}
        title="发现新版本"
        visible={visible}
      >
        <div className="update-modal-meta">
          <span className="badge badge--signal">v{update.latestVersion}</span>
          {publishedLabel ? (
            <span className="update-modal-meta-item">
              <Clock size={13} />
              发布于 {publishedLabel}
            </span>
          ) : null}
          {assetMeta ? <span className="update-modal-meta-mono">{assetMeta}</span> : null}
        </div>

        {update.releaseNotes ? (
          <div className="update-modal-notes" aria-label="版本更新说明">
            {update.releaseNotes}
          </div>
        ) : (
          <p className="update-modal-desc">包含功能改进与问题修复，建议升级到最新版本。</p>
        )}

        {platform === "win32" ? (
          <p className="update-modal-tip">
            提示：当前 Windows 安装包未做代码签名，若运行安装程序时触发 SmartScreen 提示，点击「更多信息 → 仍要运行」即可继续安装。
          </p>
        ) : null}
      </Modal>
    );
  }

  if (result.status === "up-to-date") {
    return (
      <Modal
        footer={
          <>
            <Button
              icon={<ExternalLink size={14} />}
              label="查看发布页"
              onClick={() => openTrustedExternal(result.releaseUrl)}
              variant="secondary"
            />
            <Button label="关闭" onClick={onClose} />
          </>
        }
        onClose={onClose}
        size="sm"
        subtitle={`已同步至 GitHub Releases（最新正式版本 v${result.latestVersion}）`}
        title="检查更新"
        visible={visible}
      >
        <div className="update-modal-status update-modal-status--ok" role="status">
          <CheckCircle2 size={20} color="var(--success)" />
          <span>当前已是最新版本（v{currentVersion}）。</span>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      footer={
        <>
          <Button
            icon={<ExternalLink size={14} />}
            label="查看发布页"
            onClick={() => openTrustedExternal(result.releaseUrl)}
            variant="secondary"
          />
          <Button label="关闭" onClick={onClose} variant="secondary" />
          <Button label="重试" onClick={onRetry} />
        </>
      }
      onClose={onClose}
      size="sm"
      title="检查更新失败"
      visible={visible}
    >
      <div className="notice-banner notice-banner--error" role="alert">
        <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
        <span>{result.message}</span>
      </div>
    </Modal>
  );
}
