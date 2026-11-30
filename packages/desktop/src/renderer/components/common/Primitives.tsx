import { Loader2, X } from "lucide-react";
import { useId, useLayoutEffect, type ButtonHTMLAttributes, type ReactNode } from "react";
import { useModalInteraction } from "./useModalInteraction";

export type ButtonVariant = "primary" | "signal" | "secondary" | "soft" | "danger" | "ghost";

export function Button({
  label,
  variant = "primary",
  size = "md",
  fullWidth = false,
  loading = false,
  disabled = false,
  icon,
  className = "",
  type = "button",
  ...rest
}: {
  label: string;
  variant?: ButtonVariant;
  size?: "md" | "sm";
  fullWidth?: boolean;
  loading?: boolean;
  icon?: ReactNode;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children">) {
  const classes = [
    "btn",
    `btn--${variant}`,
    size === "sm" ? "btn--sm" : "",
    fullWidth ? "btn--full" : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <button
      {...rest}
      className={classes}
      disabled={disabled || loading}
      type={type}
    >
      {loading ? <Loader2 className="spin" size={15} /> : icon}
      <span>{label}</span>
    </button>
  );
}

export function IconButton({
  label,
  icon,
  ghost = false,
  className = "",
  type = "button",
  ...rest
}: {
  label: string;
  icon: ReactNode;
  ghost?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "aria-label">) {
  return (
    <button
      {...rest}
      aria-label={label}
      className={["icon-btn", ghost ? "icon-btn--ghost" : "", className].filter(Boolean).join(" ")}
      title={rest.title ?? label}
      type={type}
    >
      {icon}
    </button>
  );
}

export function SurfaceCard({
  children,
  subtle = false,
  className = "",
}: {
  children: ReactNode;
  subtle?: boolean;
  className?: string;
}) {
  return (
    <div className={["card", subtle ? "card--subtle" : "", className].filter(Boolean).join(" ")}>
      {children}
    </div>
  );
}

export function Badge({
  label,
  tone = "neutral",
  className = "",
}: {
  label: string;
  tone?: "neutral" | "signal" | "success" | "warning" | "danger";
  className?: string;
}) {
  return <span className={`badge badge--${tone} ${className}`.trim()}>{label}</span>;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  disabled = false,
  ariaLabel,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (value: T) => void;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <div aria-label={ariaLabel} className="segmented" role="group">
      {options.map((opt) => {
        const selected = opt.value === value;
        return (
          <button
            key={opt.value}
            aria-pressed={selected}
            className="segmented-item"
            disabled={disabled}
            onClick={() => onChange(opt.value)}
            type="button"
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

export function SwitchRow({
  title,
  subtitle,
  value,
  onValueChange,
  disabled = false,
}: {
  title: string;
  subtitle?: string;
  value: boolean;
  onValueChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <button
      aria-checked={value}
      aria-label={title}
      className="switch-row"
      disabled={disabled}
      onClick={() => onValueChange(!value)}
      role="switch"
      type="button"
    >
      <span className="switch-row-text">
        <span className="switch-row-title">{title}</span>
        {subtitle ? <span className="switch-row-subtitle">{subtitle}</span> : null}
      </span>
      <span aria-hidden="true" className="switch-track" data-checked={value ? "true" : "false"}>
        <span className="switch-thumb" />
      </span>
    </button>
  );
}

export function Modal({
  visible,
  title,
  subtitle,
  onClose,
  children,
  headerRight,
  footer,
  size = "md",
  suspended = false,
}: {
  visible: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
  headerRight?: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg";
  suspended?: boolean;
}) {
  const titleId = useId();
  const panelRef = useModalInteraction(visible, onClose);

  useLayoutEffect(() => {
    panelRef.current?.toggleAttribute("inert", suspended);
  }, [panelRef, suspended, visible]);

  if (!visible) return null;

  const sizeClass = size === "sm" ? "modal-panel--sm" : size === "lg" ? "modal-panel--lg" : "";

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (!suspended && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        aria-labelledby={titleId}
        aria-modal="true"
        className={["modal-panel", sizeClass].filter(Boolean).join(" ")}
        role="dialog"
        tabIndex={-1}
      >
        <div className="modal-header">
          <div className="modal-header-text">
            <h2 className="modal-title" id={titleId}>
              {title}
            </h2>
            {subtitle ? <p className="modal-subtitle">{subtitle}</p> : null}
          </div>
          <div className="modal-header-actions">
            {headerRight}
            <IconButton icon={<X size={16} />} label="关闭面板" onClick={onClose} />
          </div>
        </div>
        <div className="modal-body">{children}</div>
        {footer ? <div className="modal-footer">{footer}</div> : null}
      </div>
    </div>
  );
}

export function ConfirmModal({
  visible,
  title,
  message,
  confirmLabel = "确认",
  cancelLabel = "取消",
  destructive = false,
  loading = false,
  onConfirm,
  onCancel,
}: {
  visible: boolean;
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      footer={
        <>
          <Button data-modal-initial-focus label={cancelLabel} onClick={onCancel} variant="secondary" />
          <Button
            label={confirmLabel}
            loading={loading}
            onClick={onConfirm}
            variant={destructive ? "danger" : "primary"}
          />
        </>
      }
      onClose={onCancel}
      size="sm"
      title={title}
      visible={visible}
    >
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.65, color: "var(--muted-fg)" }}>{message}</p>
    </Modal>
  );
}
