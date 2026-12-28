import type { InputHTMLAttributes, ButtonHTMLAttributes, ReactNode } from 'react';

const inputStyle: React.CSSProperties = {
  background: 'var(--panel)',
  border: '1px solid var(--border)',
  borderRadius: 8,
  padding: '8px 12px',
  color: 'var(--text)',
  width: '100%',
  fontSize: 14,
  outline: 'none',
};

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} style={{ ...inputStyle, ...(props.style ?? {}) }} />;
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} style={{ ...inputStyle, minHeight: 80, fontFamily: 'inherit', ...(props.style ?? {}) }} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} style={{ ...inputStyle, ...(props.style ?? {}) }} />;
}

export function Button({ children, variant = 'primary', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' }) {
  const bg = variant === 'danger' ? '#b91c1c' : variant === 'ghost' ? 'transparent' : '#3730a3';
  const border = variant === 'ghost' ? '1px solid var(--border)' : '1px solid transparent';
  return (
    <button
      {...props}
      style={{
        background: bg,
        border,
        color: variant === 'ghost' ? 'var(--text-2)' : '#fff',
        borderRadius: 8,
        padding: '8px 16px',
        fontSize: 14,
        cursor: props.disabled ? 'not-allowed' : 'pointer',
        opacity: props.disabled ? 0.5 : 1,
        ...(props.style ?? {}),
      }}
    >
      {children}
    </button>
  );
}

export function Card({ title, children, actions }: { title?: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 12, background: 'var(--panel)', padding: 16, marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, marginBottom: title ? 12 : 0 }}>
        {title && <h3 style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--text-strong)', minWidth: 0, overflowWrap: 'anywhere' }}>{title}</h3>}
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, flexWrap: 'wrap' }}>{actions}</div>
      </div>
      {children}
    </div>
  );
}

export function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 10, background: 'var(--panel-2)', padding: '12px 16px', minWidth: 140 }}>
      <div style={{ fontSize: 12, color: 'var(--faint)' }}>{label}</div>
      <div style={{ fontSize: 20, fontWeight: 700, color: 'var(--text-strong)', marginTop: 4 }}>{value}</div>
    </div>
  );
}

/** Page title plus one line saying what the page is for. */
export function PageHeader({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
      <div style={{ flex: '1 1 260px' }}>
        <h2 style={{ margin: 0 }}>{title}</h2>
        {children && <div style={{ fontSize: 13, color: 'var(--muted)', marginTop: 4, maxWidth: 760, lineHeight: 1.5 }}>{children}</div>}
      </div>
      {actions && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>{actions}</div>}
    </div>
  );
}

/** Shown when a list has nothing in it yet: what goes here and how to add it. */
export function Empty({ children }: { children: ReactNode }) {
  return <div style={{ border: '1px dashed var(--border)', borderRadius: 10, padding: 20, color: 'var(--faint)', fontSize: 14, textAlign: 'center', marginBottom: 16 }}>{children}</div>;
}
