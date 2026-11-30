import { Copy, Download, RefreshCw, X, ZoomIn, ZoomOut } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { unwrapMediaUrl } from "./common/attachment-helpers";
import {
  copyImageDataUrlToClipboard,
  copyRemoteImageToClipboard,
  saveDataUrlAsset,
  saveRemoteAsset,
} from "./common/native-helpers";

function inferImageFileName(uri: string): string {
  const clean = unwrapMediaUrl(uri);
  if (clean.startsWith("data:image/")) {
    const ext = /^data:image\/([a-z0-9+.-]+)/i.exec(clean)?.[1]?.replace("jpeg", "jpg") ?? "png";
    return `aichat-image.${ext}`;
  }
  try {
    const parsed = new URL(clean);
    const last = parsed.pathname.split("/").filter(Boolean).pop();
    if (last && /\.[a-z0-9]{2,5}$/i.test(last)) return last;
  } catch {
    // fallback below
  }
  return `aichat-image-${Date.now()}.png`;
}

export function ImageLightbox({
  visible,
  imageUri,
  profileId,
  endpoint,
  onClose,
}: {
  visible: boolean;
  imageUri: string | null;
  profileId?: string | null;
  endpoint?: string | null;
  onClose: () => void;
}) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  const [zoom, setZoom] = useState(1);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [busy, setBusy] = useState<"save" | "copy" | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Reset only when the dialog opens or the image changes: parent re-renders (for example
  // streaming tokens) must not wipe zoom or the loaded state that drives the copy button.
  useEffect(() => {
    if (!visible) return;
    setZoom(1);
    setStatus("loading");
    setToast(null);
  }, [imageUri, visible]);

  useEffect(() => {
    if (!visible) return;
    const previous = document.activeElement;
    restoreFocusRef.current = previous instanceof HTMLElement ? previous : null;
    closeButtonRef.current?.focus();

    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", handleWindowKeyDown);
      const target = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (target?.isConnected) target.focus();
    };
  }, [visible]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2400);
    return () => window.clearTimeout(timer);
  }, [toast]);

  if (!visible || !imageUri) return null;

  const handleOverlayKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Tab") return;
    const root = overlayRef.current;
    if (!root) return;
    const focusables = Array.from(root.querySelectorAll<HTMLElement>("button:not([disabled])"));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    const isInside = active instanceof HTMLElement && root.contains(active);
    if (event.shiftKey) {
      if (!isInside || active === first) {
        event.preventDefault();
        last.focus();
      }
      return;
    }
    if (!isInside || active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleSave = async () => {
    setBusy("save");
    try {
      const suggestedName = inferImageFileName(imageUri);
      if (imageUri.startsWith("data:")) {
        const res = await saveDataUrlAsset({ dataUrl: imageUri, suggestedName });
        if (res.ok) setToast("图片已保存。");
        else if (!res.cancelled) setToast(res.message);
      } else if (profileId && endpoint) {
        const res = await saveRemoteAsset({
          profileId,
          endpoint,
          url: unwrapMediaUrl(imageUri),
          suggestedName,
        });
        if (res.ok) setToast("图片已保存。");
        else if (!res.cancelled) setToast(res.message);
      } else {
        setToast("缺少服务器信息，无法保存远程图片。");
      }
    } finally {
      setBusy(null);
    }
  };

  const handleCopyImage = async () => {
    setBusy("copy");
    try {
      if (imageUri.startsWith("data:")) {
        const ok = await copyImageDataUrlToClipboard(imageUri);
        setToast(ok ? "已复制图片到剪贴板。" : "复制图片失败，请改用「另存为」。");
        return;
      }
      if (!profileId || !endpoint) {
        setToast("缺少服务器信息，无法复制图片，请改用「另存为」。");
        return;
      }
      const ok = await copyRemoteImageToClipboard({
        profileId,
        endpoint,
        url: unwrapMediaUrl(imageUri),
      });
      setToast(ok ? "已复制图片到剪贴板。" : "复制图片失败，请改用「另存为」。");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div
      aria-label="图片预览"
      aria-modal="true"
      className="lightbox-overlay"
      onKeyDown={handleOverlayKeyDown}
      ref={overlayRef}
      role="dialog"
    >
      <div className="lightbox-topbar">
        <button className="lightbox-btn" onClick={onClose} ref={closeButtonRef} type="button">
          <X size={16} />
          <span>关闭</span>
        </button>

        <div className="lightbox-actions">
          <button
            aria-label="缩小"
            className="lightbox-btn"
            onClick={() => setZoom((z) => Math.max(0.4, Number((z - 0.25).toFixed(2))))}
            type="button"
          >
            <ZoomOut size={15} />
          </button>
          <button
            aria-label="重置缩放"
            className="lightbox-btn num-mono"
            onClick={() => setZoom(1)}
            type="button"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            aria-label="放大"
            className="lightbox-btn"
            onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
            type="button"
          >
            <ZoomIn size={15} />
          </button>
          <button
            className="lightbox-btn"
            disabled={busy !== null}
            onClick={() => void handleCopyImage()}
            type="button"
          >
            <Copy size={15} />
            <span>复制图片</span>
          </button>
          <button
            className="lightbox-btn"
            disabled={busy !== null}
            onClick={() => void handleSave()}
            type="button"
          >
            <Download size={15} />
            <span>另存为</span>
          </button>
        </div>
      </div>

      <div
        className="lightbox-stage"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {status === "error" ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12, color: "#fff" }}>
            <span style={{ fontSize: 14, opacity: 0.85 }}>图片加载失败，请检查网络或图片地址</span>
            <button
              className="lightbox-btn"
              onClick={() => {
                setStatus("loading");
                setNonce((n) => n + 1);
              }}
              type="button"
            >
              <RefreshCw size={15} />
              <span>重试</span>
            </button>
          </div>
        ) : (
          <img
            key={`${imageUri}:${nonce}`}
            alt="预览大图"
            className="lightbox-img"
            onError={() => setStatus("error")}
            onLoad={() => setStatus("loaded")}
            src={imageUri}
            style={{ transform: `scale(${zoom})` }}
          />
        )}
      </div>

      {toast ? <div className="lightbox-toast">{toast}</div> : null}
    </div>
  );
}
