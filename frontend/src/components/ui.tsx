import { AlertTriangle } from "lucide-react";
import { useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { errorMessage } from "../api/client";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "danger" | "ghost"; busy?: boolean };
export function Button({ variant = "secondary", busy, children, disabled, className = "", type = "button", ...rest }: ButtonProps) {
  return (
    <button type={type} className={`btn btn-${variant} ${className}`} disabled={disabled || busy} aria-busy={busy || undefined} {...rest}>
      {busy && <span className="spinner" aria-hidden="true" />}
      {children}
    </button>
  );
}

function FieldShell({ id, label, hint, error, children }: { id: string; label: string; hint?: string; error?: string | null; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {hint && <p className="hint" id={`${id}-hint`}>{hint}</p>}
      {error && <p className="field-error" id={`${id}-err`} role="alert">{error}</p>}
    </div>
  );
}
type Common = { label: string; hint?: string; error?: string | null };
export function TextField({ label, hint, error, ...rest }: Common & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  return (
    <FieldShell id={id} label={label} hint={hint} error={error}>
      <input id={id} aria-describedby={[hint && `${id}-hint`, error && `${id}-err`].filter(Boolean).join(" ") || undefined} aria-invalid={error ? true : undefined} {...rest} />
    </FieldShell>
  );
}
export function TextArea({ label, hint, error, ...rest }: Common & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const id = useId();
  return (
    <FieldShell id={id} label={label} hint={hint} error={error}>
      <textarea id={id} aria-describedby={hint ? `${id}-hint` : undefined} aria-invalid={error ? true : undefined} {...rest} />
    </FieldShell>
  );
}
export function SelectField({ label, hint, error, children, ...rest }: Common & SelectHTMLAttributes<HTMLSelectElement>) {
  const id = useId();
  return (
    <FieldShell id={id} label={label} hint={hint} error={error}>
      <select id={id} aria-describedby={hint ? `${id}-hint` : undefined} {...rest}>{children}</select>
    </FieldShell>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "success" | "warning" | "danger" | "info"; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Card({ title, actions, children, className = "" }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className}`}>
      {(title || actions) && (
        <header className="card-head">
          {title && <h2>{title}</h2>}
          {actions && <div className="card-actions">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

/** Alias with a design-system name: a floating glass panel. */
export const GlassPanel = Card;

export function StatusPill({ tone = "neutral", children }: { tone?: "neutral" | "success" | "warning" | "danger" | "info"; children: ReactNode }) {
  return <Badge tone={tone}>{children}</Badge>;
}

export function IconButton({ label, children, className = "", type = "button", ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "aria-label"> & { label: string }) {
  return <button type={type} className={`icon-btn glass-btn ${className}`} aria-label={label} title={label} {...rest}>{children}</button>;
}

export type SegmentedOption<T extends string> = { value: T; label: string; icon?: ReactNode };
/** Pill radio group (same semantics as native radios: role=radiogroup with role=radio buttons). */
export function SegmentedControl<T extends string>({ options, value, onChange, label, iconOnly = false }: { options: SegmentedOption<T>[]; value: T; onChange: (value: T) => void; label: string; iconOnly?: boolean }) {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value} aria-label={iconOnly ? o.label : undefined} title={o.label} className={value === o.value ? "on" : ""} onClick={() => onChange(o.value)}>
          {o.icon}{!iconOnly && o.label}
        </button>
      ))}
    </div>
  );
}

/** Labeled on/off switch built on a native checkbox (keyboard and screen-reader behavior unchanged). */
export function Switch({ label, ...rest }: { label: string } & Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "role">) {
  const id = useId();
  return (
    <div className="switch-row">
      <input id={id} type="checkbox" role="switch" className="switch" {...rest} />
      <label htmlFor={id}>{label}</label>
    </div>
  );
}

/** KPI tile: label, large value, optional hint; renders as a link when `to` is set via the Link wrapper in the caller. */
export function StatTile({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="stat">
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {hint && <span className="muted small">{hint}</span>}
    </div>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {description && <p className="muted">{description}</p>}
      </div>
      {actions && <div className="page-actions">{actions}</div>}
    </div>
  );
}

export function Skeleton({ lines = 3, label = "Loading" }: { lines?: number; label?: string }) {
  return (
    <div className="skeleton-group" role="status" aria-label={label}>
      {Array.from({ length: lines }, (_, i) => <div key={i} className="skeleton" style={{ width: `${100 - ((i * 13) % 40)}%` }} />)}
    </div>
  );
}

/** Friendly glass-orb illustration drawn in plain SVG (no external assets). */
export function EmptyArt() {
  const id = useId();
  return (
    <svg className="empty-art" viewBox="0 0 132 96" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={`${id}-g`} x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#8f98ff" /><stop offset="1" stopColor="#d28bff" /></linearGradient>
        <linearGradient id={`${id}-s`} x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#fff" stopOpacity="0.85" /><stop offset="1" stopColor="#fff" stopOpacity="0.15" /></linearGradient>
      </defs>
      <ellipse cx="66" cy="86" rx="38" ry="5" fill="currentColor" opacity="0.12" />
      <circle cx="88" cy="34" r="22" fill={`url(#${id}-g)`} opacity="0.55" />
      <rect x="22" y="22" width="68" height="52" rx="16" fill={`url(#${id}-g)`} opacity="0.85" />
      <rect x="22.75" y="22.75" width="66.5" height="50.5" rx="15.25" fill="none" stroke={`url(#${id}-s)`} strokeWidth="1.5" />
      <path d="M34 36c8-6 20-8 34-4" stroke="#fff" strokeOpacity="0.7" strokeWidth="3" strokeLinecap="round" fill="none" />
      <circle cx="104" cy="62" r="7" fill="#fff" fillOpacity="0.55" stroke="#fff" strokeOpacity="0.8" />
      <path d="M24 12l2 5 5 2-5 2-2 5-2-5-5-2 5-2z" fill="currentColor" opacity="0.35" />
    </svg>
  );
}

export function EmptyState({ title, children, action, icon }: { title: string; children?: ReactNode; action?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon" aria-hidden="true">{icon ?? <EmptyArt />}</div>
      <h3>{title}</h3>
      {children && <p className="muted">{children}</p>}
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry, title = "Could not load this" }: { error: unknown; onRetry?: () => void; title?: string }) {
  return (
    <div className="empty error" role="alert">
      <div className="empty-icon" aria-hidden="true"><AlertTriangle size={28} /></div>
      <h3>{title}</h3>
      <p className="muted">{errorMessage(error)}</p>
      {onRetry && <Button onClick={onRetry}>Try again</Button>}
    </div>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warning" | "danger" | "success"; children: ReactNode }) {
  return <div className={`notice notice-${tone}`} role={tone === "danger" ? "alert" : "note"}>{children}</div>;
}

export function formatDate(value: string | null | undefined): string {
  if (!value) return "-";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
}
