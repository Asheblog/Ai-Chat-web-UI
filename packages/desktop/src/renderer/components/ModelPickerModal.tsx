import { CheckCircle2, Search, XCircle } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ModelItem, ReasoningEffort } from "../../shared/types";
import { Badge, Modal, SegmentedControl } from "./common/Primitives";

export const REASONING_EFFORT_OPTIONS: Array<{ value: ReasoningEffort; label: string }> = [
  { value: "unset", label: "默认" },
  { value: "low", label: "低" },
  { value: "medium", label: "标准" },
  { value: "high", label: "深度" },
  { value: "xhigh", label: "极深" },
  { value: "max", label: "最高" },
];

export function formatReasoningEffortLabel(effort: ReasoningEffort): string {
  return REASONING_EFFORT_OPTIONS.find((item) => item.value === effort)?.label ?? "默认";
}

export function ModelPickerModal({
  visible,
  models,
  selectedModelId,
  selectedConnectionId,
  disabled = false,
  reasoningEnabled,
  reasoningEffort = "unset",
  onChangeReasoningEffort,
  onSelectModel,
  onClose,
}: {
  visible: boolean;
  models: ModelItem[];
  selectedModelId: string | null;
  selectedConnectionId?: number | null;
  disabled?: boolean;
  reasoningEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  onChangeReasoningEffort?: (effort: ReasoningEffort) => void;
  onSelectModel: (model: ModelItem) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!visible) {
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
    <Modal
      onClose={onClose}
      subtitle={
        disabled
          ? `回复生成中，暂不可切换模型 · 共 ${usableCount} 个可用模型`
          : `共 ${usableCount} 个可用模型`
      }
      title="选择对话模型与推理深度"
      visible={visible}
    >
      <div className="search-box">
        <Search color="var(--tertiary-fg)" size={15} />
        <input
          aria-label="搜索模型"
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索模型名称或通道…"
          type="text"
          value={query}
        />
        {query.length > 0 ? (
          <button
            aria-label="清除搜索"
            className="input-group-action"
            onClick={() => setQuery("")}
            style={{ width: 24, height: 24 }}
            type="button"
          >
            <XCircle size={14} />
          </button>
        ) : null}
      </div>

      {onChangeReasoningEffort ? (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 6,
            padding: "10px 12px",
            borderRadius: "var(--radius-md)",
            border: "1px solid var(--border)",
            background: "var(--surface-subtle)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span className="field-label">推理深度 (Reasoning Effort)</span>
            {reasoningEnabled === false ? (
              <span style={{ fontSize: 11, color: "var(--tertiary-fg)" }}>
                深度思考当前已关闭（开启思考后生效）
              </span>
            ) : null}
          </div>
          <SegmentedControl<ReasoningEffort>
            ariaLabel="推理深度"
            disabled={disabled}
            onChange={onChangeReasoningEffort}
            options={REASONING_EFFORT_OPTIONS}
            value={reasoningEffort}
          />
        </div>
      ) : null}

      {grouped.length === 0 ? (
        <p style={{ margin: 0, textAlign: "center", fontSize: 13, color: "var(--tertiary-fg)", padding: "18px 0" }}>
          未找到匹配的可用模型。
        </p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {grouped.map(([groupName, items]) => (
            <div key={groupName} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <span className="field-label">{groupName}</span>
              {items.map((model) => {
                const matchesId =
                  model.id === selectedModelId || model.rawId === selectedModelId;
                const matchesConnection =
                  selectedConnectionId === undefined || selectedConnectionId === null
                    ? true
                    : model.connectionId === selectedConnectionId;
                const active = Boolean(selectedModelId) && matchesId && matchesConnection;

                return (
                  <button
                    key={`${model.connectionId ?? "x"}-${model.id}`}
                    aria-pressed={active}
                    className={`model-option-btn ${active ? "model-option-btn--active" : ""}`}
                    disabled={disabled}
                    onClick={() => {
                      if (disabled) return;
                      onSelectModel(model);
                      onClose();
                    }}
                    type="button"
                  >
                    <div className="model-option-top">
                      <span className="model-option-name">{model.name || model.rawId}</span>
                      {active ? <CheckCircle2 color="var(--signal-text)" size={16} /> : null}
                    </div>
                    <div className="model-option-badges">
                      <Badge label={model.provider} />
                      {model.capabilities?.reasoning ? <Badge label="推理" tone="signal" /> : null}
                      {model.capabilities?.vision ? <Badge label="视觉" tone="success" /> : null}
                    </div>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
