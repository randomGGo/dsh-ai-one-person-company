import type { ReactNode } from 'react';

import type { ProjectState } from '../../../shared/types';
import { projectStateLabel } from '../lib/format';

type Tone = 'muted' | 'cyan' | 'green' | 'amber' | 'rose' | 'violet';

export function Chip({ tone = 'muted', children }: { tone?: Tone; children: ReactNode }) {
  return <span className={`chip chip-${tone}`}>{children}</span>;
}

export function MetricCard({
  label,
  value,
  hint,
  tone = 'cyan',
}: {
  label: string;
  value: ReactNode;
  hint: string;
  tone?: Tone;
}) {
  return (
    <div className={`metric metric-${tone}`}>
      <div className="metric-label">{label}</div>
      <div className="metric-value">{value}</div>
      <div className="metric-hint">{hint}</div>
    </div>
  );
}

export function SectionCard({
  title,
  subtitle,
  actions,
  children,
  className = '',
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`panel ${className}`}>
      <header className="panel-head">
        <div>
          <h2 className="panel-title">{title}</h2>
          {subtitle && <p className="panel-subtitle">{subtitle}</p>}
        </div>
        {actions && <div className="panel-actions">{actions}</div>}
      </header>
      {children}
    </section>
  );
}

export function StateChip({ state }: { state: ProjectState }) {
  const tone: Tone = state === 'standard' ? 'green' : state === 'partial' ? 'amber' : 'rose';
  return <Chip tone={tone}>{projectStateLabel(state)}</Chip>;
}

export function SourceTag({
  label,
  relPath,
  exists,
}: {
  label: string;
  relPath: string;
  exists: boolean;
}) {
  return (
    <span
      className={`source-tag ${exists ? 'source-ok' : 'source-missing'}`}
      title={exists ? relPath : `缺少：${relPath}`}
    >
      <span className="source-dot" />
      {label}
      {!exists && <span className="source-missing-text">缺失</span>}
    </span>
  );
}

export function EmptyState({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="empty">
      <div className="empty-title">{title}</div>
      <p className="empty-detail">{detail}</p>
    </div>
  );
}

export function PathLine({ relPath }: { relPath: string }) {
  const index = relPath.lastIndexOf('/');
  const dir = index === -1 ? '' : relPath.slice(0, index + 1);
  const file = index === -1 ? relPath : relPath.slice(index + 1);
  return (
    <span className="path-line" title={relPath}>
      {dir && <span className="path-dir">{dir}</span>}
      <span className="path-file">{file}</span>
    </span>
  );
}
