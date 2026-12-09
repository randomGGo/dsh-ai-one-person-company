export const RECOVERY_SCOPES = [
  'projects',
  'tasks',
  'preferences',
  'agents',
  'agent-instructions',
  'archive-references',
] as const;

export type RecoveryScope = (typeof RECOVERY_SCOPES)[number];
export type RecoveryMode = 'incremental' | 'overwrite';

/** Plain data only. Credentials, grants, tokens and executable actions are excluded. */
export interface RecoveryRecord {
  type: string;
  id: string;
  updatedAt: string;
  value?: unknown;
  relativePath?: string;
}

export interface RecoveryManifest {
  format: 'dsh-workbench-recovery';
  formatVersion: number;
  archiveId: string;
  generatedAt: string;
  coverage: RecoveryScope[];
  records: RecoveryRecord[];
  [optionalField: string]: unknown;
}

export interface RecoverySummary {
  imported: number;
  keptLocal: number;
  conflicts: RecoveryRecord[];
  skipped: number;
  restoredConflictEvidence?: number;
}

/** Implemented by the host against the active persistence services. */
export interface RecoveryDataAdapter {
  listRecords(scopes: RecoveryScope[]): Promise<RecoveryRecord[]>;
  applyRecords(input: {
    mode: RecoveryMode;
    scopes: RecoveryScope[];
    records: RecoveryRecord[];
    expectedLocal?: RecoveryRecord[];
    confirmed: boolean;
    archiveBindingConfirmed?: boolean;
    archiveBindingId?: string;
    sourceManifestDigest?: string;
    sourceArchiveId?: string;
    pendingConflicts?: unknown;
  }): Promise<RecoverySummary>;
}
