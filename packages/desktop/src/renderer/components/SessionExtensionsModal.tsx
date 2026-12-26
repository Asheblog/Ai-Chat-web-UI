import { WEB_SEARCH_SCOPE_IDS, type WebSearchScope } from "@aichat/shared/web-search-contract";
import { useEffect, useState } from "react";
import type {
  KnowledgeBaseItem,
  McpSessionTool,
  ReasoningEffort,
  SkillOptionItem,
} from "../../shared/types";
import { REASONING_EFFORT_OPTIONS } from "./ModelPickerModal";
import { Badge, Button, Modal, SegmentedControl, SwitchRow } from "./common/Primitives";

const WEB_SEARCH_SCOPE_LABELS: Record<WebSearchScope, string> = {
  webpage: "网页",
  document: "文档",
  paper: "论文",
  scholar: "学术",
  image: "图片",
  video: "视频",
  podcast: "播客",
};

export function SessionExtensionsModal({
  visible,
  onClose,
  reasoningEnabled,
  onChangeReasoningEnabled,
  reasoningEffort,
  onChangeReasoningEffort,
  webSearchEnabled,
  onChangeWebSearchEnabled,
  canUseWebSearch = true,
  webSearchDisabledNote,
  showWebSearchScope = false,
  availableWebSearchScopes,
  webSearchScope = "webpage",
  onChangeWebSearchScope,
  pythonToolEnabled = false,
  onChangePythonToolEnabled,
  canUsePythonTool = false,
  pythonToolDisabledNote,
  deepResearchEnabled = false,
  onChangeDeepResearchEnabled,
  canUseTrace = false,
  traceEnabled = false,
  onChangeTraceEnabled,
  knowledgeBases,
  selectedKbIds,
  onToggleKb,
  skills,
  enabledSkillIds,
  onToggleSkill,
  mcpTools,
  systemPrompt,
  onSaveSystemPrompt,
}: {
  visible: boolean;
  onClose: () => void;
  reasoningEnabled: boolean;
  onChangeReasoningEnabled: (v: boolean) => void;
  reasoningEffort: ReasoningEffort;
  onChangeReasoningEffort: (v: ReasoningEffort) => void;
  webSearchEnabled: boolean;
  onChangeWebSearchEnabled: (v: boolean) => void;
  canUseWebSearch?: boolean;
  webSearchDisabledNote?: string;
  showWebSearchScope?: boolean;
  availableWebSearchScopes?: readonly WebSearchScope[];
  webSearchScope?: string;
  onChangeWebSearchScope?: (scope: string) => void;
  pythonToolEnabled?: boolean;
  onChangePythonToolEnabled?: (v: boolean) => void;
  canUsePythonTool?: boolean;
  pythonToolDisabledNote?: string;
  deepResearchEnabled?: boolean;
  onChangeDeepResearchEnabled?: (v: boolean) => void;
  canUseTrace?: boolean;
  traceEnabled?: boolean;
  onChangeTraceEnabled?: (v: boolean) => void;
  knowledgeBases: KnowledgeBaseItem[];
  selectedKbIds: number[];
  onToggleKb: (id: number) => void;
  skills: SkillOptionItem[];
  enabledSkillIds: number[];
  onToggleSkill: (skill: SkillOptionItem) => void;
  mcpTools: McpSessionTool[];
  systemPrompt: string;
  onSaveSystemPrompt: (nextPrompt: string) => Promise<void>;
}) {
  const [draftPrompt, setDraftPrompt] = useState(systemPrompt);
  const [savingPrompt, setSavingPrompt] = useState(false);
  const scopeIds = availableWebSearchScopes && availableWebSearchScopes.length > 0
    ? availableWebSearchScopes
    : WEB_SEARCH_SCOPE_IDS;
  const availableScopes = scopeIds.map((value) => ({
    value,
    label: WEB_SEARCH_SCOPE_LABELS[value],
  }));

  useEffect(() => {
    setDraftPrompt(systemPrompt);
  }, [systemPrompt, visible]);

  const handleSavePrompt = async () => {
    setSavingPrompt(true);
    try {
      await onSaveSystemPrompt(draftPrompt.trim());
    } finally {
      setSavingPrompt(false);
    }
  };

  return (
    <Modal
      onClose={onClose}
      size="lg"
      subtitle="配置当前会话的推理力度、联网检索、知识库与 Skill/MCP"
      title="会话能力与扩展"
      visible={visible}
    >
      <SwitchRow
        onValueChange={onChangeReasoningEnabled}
        subtitle="启用模型思维链并展示 CoT 时间轴"
        title="深度思考 (Reasoning)"
        value={reasoningEnabled}
      />

      {reasoningEnabled ? (
        <div className="field-group">
          <span className="field-label">推理深度</span>
          <SegmentedControl<ReasoningEffort>
            ariaLabel="推理深度"
            onChange={onChangeReasoningEffort}
            options={REASONING_EFFORT_OPTIONS}
            value={reasoningEffort}
          />
        </div>
      ) : null}

      <SwitchRow
        disabled={!canUseWebSearch}
        onValueChange={onChangeWebSearchEnabled}
        subtitle={
          canUseWebSearch
            ? "通过服务端内置 web-search 与 url-reader 检索实时网页"
            : webSearchDisabledNote || "管理员未启用联网搜索"
        }
        title="联网搜索 (Web Search)"
        value={canUseWebSearch ? webSearchEnabled : false}
      />

      {canUseWebSearch && webSearchEnabled && showWebSearchScope && onChangeWebSearchScope ? (
        <div className="field-group">
          <span className="field-label">联网搜索范围</span>
          <div className="scope-pills">
            {availableScopes.map((item) => {
              const active = webSearchScope === item.value;
              return (
                <button
                  key={item.value}
                  aria-pressed={active}
                  className={`scope-pill ${active ? "scope-pill--active" : ""}`}
                  onClick={() => onChangeWebSearchScope(item.value)}
                  type="button"
                >
                  {item.label}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      {onChangePythonToolEnabled ? (
        <SwitchRow
          disabled={!canUsePythonTool}
          onValueChange={onChangePythonToolEnabled}
          subtitle={
            canUsePythonTool
              ? "启用服务端 python-runner 沙盒分析工作区文件"
              : pythonToolDisabledNote || "管理员未开启 Python 工具"
          }
          title="Python 代码执行 (python-runner)"
          value={canUsePythonTool ? pythonToolEnabled : false}
        />
      ) : null}

      {onChangeDeepResearchEnabled ? (
        <SwitchRow
          onValueChange={onChangeDeepResearchEnabled}
          subtitle="启用多轮研究规划与深度汇总 (deep-research)"
          title="深度研究 (Deep Research)"
          value={deepResearchEnabled}
        />
      ) : null}

      {canUseTrace && onChangeTraceEnabled ? (
        <SwitchRow
          onValueChange={onChangeTraceEnabled}
          subtitle="为当前轮次记录服务端 Task Trace 诊断轨迹"
          title="任务追踪 (Task Trace)"
          value={traceEnabled}
        />
      ) : null}

      <div className="field-group">
        <span className="field-label">关联知识库 ({selectedKbIds.length} 已选)</span>
        {knowledgeBases.length === 0 ? (
          <span style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>
            当前账号暂无可用知识库（或服务端未启用 RAG）。
          </span>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {knowledgeBases.map((kb) => {
              const active = selectedKbIds.includes(kb.id);
              return (
                <button
                  key={kb.id}
                  aria-pressed={active}
                  className={`model-option-btn ${active ? "model-option-btn--active" : ""}`}
                  onClick={() => onToggleKb(kb.id)}
                  style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
                  type="button"
                >
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="model-option-name">{kb.name}</div>
                    {kb.description ? (
                      <div style={{ fontSize: 12, color: "var(--tertiary-fg)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {kb.description}
                      </div>
                    ) : null}
                  </div>
                  <Badge label={active ? "已启用" : "未选"} tone={active ? "signal" : "neutral"} />
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="field-group">
        <span className="field-label">
          会话 Skill ({enabledSkillIds.length}/{skills.length})
        </span>
        {skills.length === 0 ? (
          <span style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>
            当前账号暂无自定义 Skill。
          </span>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {skills.map((skill) => {
              const active = enabledSkillIds.includes(skill.id);
              return (
                <SwitchRow
                  key={skill.id}
                  onValueChange={() => onToggleSkill(skill)}
                  subtitle={skill.description || skill.slug}
                  title={skill.displayName || skill.slug}
                  value={active}
                />
              );
            })}
          </div>
        )}
      </div>

      <div className="field-group">
        <span className="field-label">当前会话可用 MCP 工具 ({mcpTools.length})</span>
        {mcpTools.length === 0 ? (
          <span style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>
            未检测到已绑定的 MCP 工具，可在 Web 端「工具与扩展」管理。
          </span>
        ) : (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {mcpTools.map((tool, idx) => (
              <Badge
                key={`${tool.connectionId ?? "m"}-${tool.name ?? idx}`}
                label={tool.name || tool.originalName || "tool"}
                tone="signal"
              />
            ))}
          </div>
        )}
      </div>

      <div className="field-group">
        <label className="field-label" htmlFor="session-system-prompt">
          当前会话系统提示词 (System Prompt)
        </label>
        <textarea
          className="settings-textarea"
          id="session-system-prompt"
          onChange={(e) => setDraftPrompt(e.target.value)}
          placeholder="可选：为本对话设置专属角色或输出规范…"
          value={draftPrompt}
        />
        <div>
          <Button
            disabled={savingPrompt || draftPrompt.trim() === systemPrompt.trim()}
            label="保存会话提示词"
            loading={savingPrompt}
            onClick={() => void handleSavePrompt()}
            size="sm"
            variant="soft"
          />
        </div>
      </div>
    </Modal>
  );
}
