import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import type { ServerProfile } from "../../shared/types";
import { Badge, Button, ConfirmModal, Modal } from "./common/Primitives";

export function ServerManagerModal({
  visible,
  profiles,
  activeProfileId,
  onSelectProfile,
  onRemoveProfile,
  onAddNewServer,
  onClose,
}: {
  visible: boolean;
  profiles: ServerProfile[];
  activeProfileId: string | null;
  onSelectProfile: (profile: ServerProfile) => void;
  onRemoveProfile: (profileId: string) => void;
  onAddNewServer: () => void;
  onClose: () => void;
}) {
  const [confirmRemove, setConfirmRemove] = useState<ServerProfile | null>(null);

  return (
    <>
      <Modal
        footer={
          <Button
            fullWidth
            icon={<Plus size={15} />}
            label="添加或配置新服务器"
            onClick={() => {
              onClose();
              onAddNewServer();
            }}
            variant="secondary"
          />
        }
        onClose={onClose}
        subtitle="每个服务器独立保存登录凭证，切换时自动隔离会话"
        suspended={Boolean(confirmRemove)}
        title="多服务器连接管理"
        visible={visible}
      >
        {profiles.length === 0 ? (
          <p style={{ margin: 0, textAlign: "center", fontSize: 13, color: "var(--tertiary-fg)", padding: "12px 0" }}>
            尚未保存任何服务端配置。
          </p>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {profiles.map((profile) => {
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
                    onClick={() => {
                      onSelectProfile(profile);
                      onClose();
                    }}
                    type="button"
                  >
                    <div className="server-card-title-row">
                      <span className="server-card-name">{profile.name}</span>
                      {active ? <Badge label="当前" tone="signal" /> : null}
                    </div>
                    <span className="server-card-url">{profile.endpoint}</span>
                  </button>
                  <button
                    aria-label={`删除服务器 ${profile.name}`}
                    className="icon-btn icon-btn--ghost"
                    onClick={() => setConfirmRemove(profile)}
                    type="button"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </Modal>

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
    </>
  );
}
