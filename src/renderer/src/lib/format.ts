import type { ArchiveCategoryId } from '../../../shared/types';

export const CATEGORY_LABEL: Record<ArchiveCategoryId, string> = {
  navigation: '导航与优先级',
  personal: '个人资料',
  experience: '经验总结',
  pitfalls: '踩坑合集',
  projects: '项目管理',
  promotion: '推广素材',
  history: '历史归档',
  blocked: '敏感原始资料',
  other: '其他未分类',
};

export const CATEGORY_ORDER: ArchiveCategoryId[] = [
  'projects',
  'personal',
  'experience',
  'pitfalls',
  'navigation',
  'promotion',
  'history',
  'blocked',
  'other',
];

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '未知';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '未知';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatDateOnly(iso: string | null | undefined): string {
  if (!iso) return '未知';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '未知';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function splitPath(relPath: string): { dir: string; file: string } {
  const index = relPath.lastIndexOf('/');
  if (index === -1) return { dir: '', file: relPath };
  return { dir: relPath.slice(0, index), file: relPath.slice(index + 1) };
}

export function projectStateLabel(state: 'standard' | 'partial' | 'unstandardized'): string {
  if (state === 'standard') return '标准结构';
  if (state === 'partial') return '部分标准';
  return '待识别';
}

export function normalizeQuery(query: string): string {
  return query.trim().slice(0, 60);
}
