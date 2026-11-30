import {
  ArrowUp,
  FileCode2,
  FileText,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  Reply,
  SlidersHorizontal,
  Square,
  UploadCloud,
  X,
} from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";
import type {
  ChatMessage,
  PendingImageAttachment,
  SendKeyMode,
  SessionDocumentItem,
} from "../../shared/types";
import { formatComposerPlaceholder } from "../domain/branding";
import { contentToText } from "../domain/chat-message-utils";

export function ChatComposer({
  brandName = null,
  value,
  onChangeText,
  onSend,
  onStop,
  isStreaming,
  canSend,
  sendKeyMode = "enter",
  reasoningEnabled,
  onToggleReasoning,
  webSearchEnabled,
  onToggleWebSearch,
  canUseWebSearch = true,
  webSearchDisabledNote,
  pythonToolEnabled = false,
  onTogglePythonTool,
  canUsePythonTool = false,
  pythonToolDisabledNote,
  deepResearchEnabled = false,
  onToggleDeepResearch,
  isVisionEnabled = true,
  selectedKbCount,
  selectedSkillsCount,
  onOpenExtensions,
  pendingImages,
  onRemoveImage,
  onPreviewImage,
  onPickImages,
  onPickWorkspaceFile,
  onPickRagDocument,
  onPasteImages,
  onDropFiles,
  isUploadingDoc,
  sessionDocuments,
  onDetachDocument,
  replyToMessage,
  onClearReply,
}: {
  brandName?: string | null;
  value: string;
  onChangeText: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
  isStreaming: boolean;
  canSend: boolean;
  sendKeyMode?: SendKeyMode;
  reasoningEnabled: boolean;
  onToggleReasoning: () => void;
  webSearchEnabled: boolean;
  onToggleWebSearch: () => void;
  canUseWebSearch?: boolean;
  webSearchDisabledNote?: string;
  pythonToolEnabled?: boolean;
  onTogglePythonTool?: () => void;
  canUsePythonTool?: boolean;
  pythonToolDisabledNote?: string;
  deepResearchEnabled?: boolean;
  onToggleDeepResearch?: () => void;
  isVisionEnabled?: boolean;
  selectedKbCount: number;
  selectedSkillsCount: number;
  onOpenExtensions: () => void;
  pendingImages: PendingImageAttachment[];
  onRemoveImage: (id: string) => void;
  onPreviewImage?: (uri: string) => void;
  onPickImages: () => void;
  onPickWorkspaceFile: () => void;
  onPickRagDocument: () => void;
  onPasteImages?: (files: File[]) => void;
  onDropFiles?: (files: File[]) => void;
  isUploadingDoc: boolean;
  sessionDocuments: SessionDocumentItem[];
  onDetachDocument: (docId: number) => void;
  replyToMessage: ChatMessage | null;
  onClearReply: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const attachWrapRef = useRef<HTMLDivElement>(null);
  const composingRef = useRef(false);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const extCount = selectedKbCount + selectedSkillsCount;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, [value]);

  useEffect(() => {
    if (!attachMenuOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (attachWrapRef.current && !attachWrapRef.current.contains(event.target as Node)) {
        setAttachMenuOpen(false);
      }
    };
    const handleEsc = (event: KeyboardEvent | globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setAttachMenuOpen(false);
    };
    window.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [attachMenuOpen]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape" && isStreaming) {
      event.preventDefault();
      onStop();
      return;
    }

    if (event.key !== "Enter") return;

    const nativeComposing =
      (event.nativeEvent as unknown as { isComposing?: boolean; keyCode?: number })?.isComposing ||
      (event.nativeEvent as unknown as { keyCode?: number })?.keyCode === 229;
    if (composingRef.current || nativeComposing) {
      return;
    }

    const shouldSend =
      sendKeyMode === "ctrl_enter"
        ? (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey
        : !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey;

    if (!shouldSend) return;

    event.preventDefault();
    if (canSend && !isStreaming) {
      onSend();
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!onPasteImages) return;
    const imageFiles: File[] = [];
    const items = event.clipboardData?.items;
    if (items) {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item.kind === "file" && item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length === 0 && event.clipboardData?.files?.length) {
      for (let i = 0; i < event.clipboardData.files.length; i += 1) {
        const file = event.clipboardData.files[i];
        if (file && file.type.startsWith("image/")) {
          imageFiles.push(file);
        }
      }
    }
    if (imageFiles.length > 0) {
      event.preventDefault();
      onPasteImages(imageFiles);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!onDropFiles) return;
    if (Array.from(event.dataTransfer?.types ?? []).includes("Files")) {
      event.preventDefault();
      setIsDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node)) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    setIsDragging(false);
    if (!onDropFiles) return;
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) {
      event.preventDefault();
      onDropFiles(files);
    }
  };

  return (
    <div className="composer-dock">
      <div className="composer-inner">
        {replyToMessage ? (
          <div className="composer-reply-banner">
            <Reply color="var(--signal-text)" size={14} style={{ flexShrink: 0 }} />
            <span className="composer-reply-text">
              引用：{contentToText(replyToMessage.content).trim() || "历史消息"}
            </span>
            <button
              aria-label="取消引用"
              className="icon-btn icon-btn--ghost"
              onClick={onClearReply}
              style={{ width: 24, height: 24 }}
              type="button"
            >
              <X size={14} />
            </button>
          </div>
        ) : null}

        <div
          className={`composer-shell ${isDragging ? "composer-shell--dragging" : ""}`}
          onDragLeave={handleDragLeave}
          onDragOver={handleDragOver}
          onDrop={handleDrop}
        >
          {pendingImages.length > 0 || sessionDocuments.length > 0 || isUploadingDoc ? (
            <div className="composer-attachments">
              {pendingImages.map((img) => (
                <div key={img.id} className="composer-thumb-wrap">
                  <button
                    aria-label="预览待发送图片"
                    onClick={() => onPreviewImage?.(img.uri)}
                    style={{ border: "none", background: "transparent", padding: 0, display: "block" }}
                    type="button"
                  >
                    <img alt={img.fileName || "待发送图片"} className="composer-thumb-img" src={img.uri} />
                  </button>
                  <button
                    aria-label="移除图片附件"
                    className="composer-thumb-remove"
                    onClick={() => onRemoveImage(img.id)}
                    type="button"
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}

              {sessionDocuments.map((doc) => (
                <div key={doc.id} className="composer-doc-chip">
                  {doc.source === "workspace" ? (
                    <FileCode2 color="var(--signal-text)" size={14} style={{ flexShrink: 0 }} />
                  ) : (
                    <FileText color="var(--signal-text)" size={14} style={{ flexShrink: 0 }} />
                  )}
                  <span className="composer-doc-name" title={doc.originalName || doc.filename}>
                    {doc.originalName || doc.filename}
                  </span>
                  <span style={{ fontSize: 10, color: "var(--tertiary-fg)", flexShrink: 0 }}>
                    {doc.source === "workspace" ? "工作区" : "知识库"}
                  </span>
                  <button
                    aria-label={`移除文档附件 ${doc.originalName || doc.filename}`}
                    className="icon-btn icon-btn--ghost"
                    onClick={() => onDetachDocument(doc.id)}
                    style={{ width: 20, height: 20 }}
                    type="button"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}

              {isUploadingDoc ? (
                <div
                  className="composer-doc-chip"
                  style={{
                    background: "var(--primary-surface)",
                    borderColor: "var(--primary)",
                    color: "var(--signal-text)",
                  }}
                >
                  <Loader2 className="spin" size={13} />
                  <span>正在上传文档…</span>
                </div>
              ) : null}
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            aria-label="消息输入框"
            className="composer-textarea"
            onChange={(e) => onChangeText(e.target.value)}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            placeholder={formatComposerPlaceholder(brandName)}
            rows={1}
            value={value}
          />

          <div className="composer-bottom-bar">
            <div className="composer-chips">
              <button
                aria-label="思考"
                aria-pressed={reasoningEnabled}
                className={`composer-chip ${reasoningEnabled ? "composer-chip--active" : ""}`}
                onClick={onToggleReasoning}
                type="button"
              >
                <span>思考</span>
              </button>

              <button
                aria-disabled={!canUseWebSearch}
                aria-label="联网"
                aria-pressed={canUseWebSearch && webSearchEnabled}
                className={[
                  "composer-chip",
                  canUseWebSearch && webSearchEnabled ? "composer-chip--active" : "",
                  !canUseWebSearch ? "composer-chip--muted" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={onToggleWebSearch}
                title={!canUseWebSearch ? webSearchDisabledNote || "管理员未启用联网搜索" : "启用联网搜索"}
                type="button"
              >
                <span>联网</span>
              </button>

              <button
                aria-disabled={!canUsePythonTool}
                aria-label="Python"
                aria-pressed={canUsePythonTool && pythonToolEnabled}
                className={[
                  "composer-chip",
                  canUsePythonTool && pythonToolEnabled ? "composer-chip--active" : "",
                  !canUsePythonTool ? "composer-chip--muted" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                onClick={() => onTogglePythonTool?.()}
                title={!canUsePythonTool ? pythonToolDisabledNote || "管理员未开启 Python 工具" : "启用 Python 分析"}
                type="button"
              >
                <span>Python</span>
              </button>

              <button
                aria-label="深度研究"
                aria-pressed={deepResearchEnabled}
                className={`composer-chip ${deepResearchEnabled ? "composer-chip--active" : ""}`}
                onClick={() => onToggleDeepResearch?.()}
                type="button"
              >
                <span>深度研究</span>
              </button>

              <button
                aria-label={extCount > 0 ? `工具(${extCount})` : "工具"}
                aria-pressed={extCount > 0}
                className={`composer-chip ${extCount > 0 ? "composer-chip--active" : ""}`}
                onClick={onOpenExtensions}
                type="button"
              >
                <SlidersHorizontal size={12} />
                <span>{extCount > 0 ? `工具(${extCount})` : "工具"}</span>
              </button>
            </div>

            <div className="composer-actions">
              <div ref={attachWrapRef} className="composer-attach-wrap">
                <button
                  aria-expanded={attachMenuOpen}
                  aria-label="添加图片或文档"
                  className="icon-btn"
                  onClick={() => setAttachMenuOpen((prev) => !prev)}
                  title="添加图片或文档"
                  type="button"
                >
                  <Paperclip size={15} />
                </button>

                {attachMenuOpen ? (
                  <div className="composer-attach-menu" role="menu">
                    <button
                      className="composer-attach-item"
                      onClick={() => {
                        setAttachMenuOpen(false);
                        onPickImages();
                      }}
                      role="menuitem"
                      type="button"
                    >
                      <ImageIcon size={15} />
                      <span>
                        {isVisionEnabled ? "选择图片" : "选择图片（当前模型不支持视觉）"}
                      </span>
                    </button>
                    <button
                      className="composer-attach-item"
                      disabled={isUploadingDoc}
                      onClick={() => {
                        setAttachMenuOpen(false);
                        onPickWorkspaceFile();
                      }}
                      role="menuitem"
                      type="button"
                    >
                      <FileCode2 size={15} />
                      <span>上传工作区文件 (Python 分析)</span>
                    </button>
                    <button
                      className="composer-attach-item"
                      disabled={isUploadingDoc}
                      onClick={() => {
                        setAttachMenuOpen(false);
                        onPickRagDocument();
                      }}
                      role="menuitem"
                      type="button"
                    >
                      <FileText size={15} />
                      <span>上传会话文档 (知识库 RAG)</span>
                    </button>
                  </div>
                ) : null}
              </div>

              {isStreaming ? (
                <button
                  aria-label="停止生成"
                  className="composer-stop-btn"
                  onClick={onStop}
                  title="停止生成 (Esc)"
                  type="button"
                >
                  <Square fill="currentColor" size={13} />
                </button>
              ) : (
                <button
                  aria-label="发送消息"
                  className="composer-send-btn"
                  disabled={!canSend}
                  onClick={onSend}
                  title={sendKeyMode === "ctrl_enter" ? "发送 (Ctrl/Cmd+Enter)" : "发送 (Enter)"}
                  type="button"
                >
                  <ArrowUp size={16} />
                </button>
              )}
            </div>
          </div>

          {isDragging ? (
            <div className="composer-drop-hint">
              <UploadCloud size={18} />
              <span>松开即可添加到当前对话</span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
