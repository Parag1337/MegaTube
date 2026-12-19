/** Shared VINOVO integration types and status vocabulary. */

export const VINOVO_STATUSES = [
  'NOT_UPLOADED',
  'QUEUED',
  'DOWNLOADING',
  'WAITING_UPLOAD',
  'UPLOADING',
  'PROCESSING',
  'VERIFYING',
  'COMPLETED',
  'FAILED',
  'NEEDS_RETRY',
  'MISSING',
  'HIDDEN',
] as const;

export type VinovoMappingStatus = (typeof VINOVO_STATUSES)[number];

export type VinovoDashboardStatus = VinovoMappingStatus;

export interface VinovoAccountInfo {
  /** Exact values reported by VINOVO `/account/info`, preserved as strings. */
  email: string;
  balance: string;
  storageUsed: string;
}

export interface VinovoUploadResult {
  filecode: string;
  embedUrl: string;
  downloadUrl: string;
  title: string | null;
  canplay: boolean;
}

export interface VinovoFileCheckEntry {
  filecode: string;
  /** Raw status reported by VINOVO, e.g. "Active" or "Not found". */
  status: string;
  active: boolean;
}

export interface VinovoFileInfoEntry {
  filecode: string;
  /** Raw status reported by VINOVO (200, "pending", "working", "error", "removed", ...). */
  status: number | string | null;
  canplay: boolean;
  /** True only when status is 200 AND canplay is truthy. */
  ready: boolean;
  /** True when VINOVO reports a terminal processing failure. */
  failed: boolean;
  title: string | null;
  size: string | null;
  length: string | null;
  singleImg: string | null;
  splashImg: string | null;
}

export interface VinovoRemoteUploadResult {
  filecode: string;
  embedUrl: string;
  downloadUrl: string;
  totalSlots: number | null;
  usedSlots: number | null;
}

export interface VinovoRemoteUploadEntry {
  filecode: string;
  status: string;
  remoteUrl: string | null;
  bytesDownloaded: number | null;
  bytesTotal: number | null;
  downloadUrl: string | null;
  created: string | null;
}

export interface VinovoRemoteSlots {
  totalSlots: number | null;
  usedSlots: number | null;
}

export interface VinovoFileImageEntry {
  filecode: string;
  singleImg: string | null;
  thumbImg: string | null;
  splashImg: string | null;
}

export interface VinovoFileListEntry {
  filecode: string;
  status: number | string | null;
  canplay: boolean;
  title: string | null;
  size: string | null;
  length: string | null;
  views: string | null;
  uploaded: string | null;
  singleImg: string | null;
  splashImg: string | null;
}

export interface VinovoFileListResult {
  files: VinovoFileListEntry[];
  totalPages: number | null;
  resultsTotal: number | null;
}

export interface VinovoFolderEntry {
  id: string;
  name: string;
}

export interface VinovoFolderListResult {
  folders: VinovoFolderEntry[];
  files: VinovoFileListEntry[];
}

export interface VinovoDashboardSnapshot {
  /** True when THIS user has a saved (encrypted) VINOVO API key. */
  configured: boolean;
  connected: boolean;
  /** Masked last-4 hint, e.g. "••••a1b2". Never the key itself. */
  apiKeyHint: string | null;
  connectedAt: string | null;
  lastImportAt: string | null;
  lastImportCount: number | null;
  vinovoReported: {
    account: {
      email: string | null;
      balance: string | null;
      storageUsed: string | null;
      checkedAt: string | null;
      error: string | null;
      errorAt: string | null;
    };
  };
  megatubeCalculated: {
    state: {
      paused: boolean;
      startedAt: string | null;
      lastScanAt: string | null;
      lastSyncAt: string | null;
      lastAutoSyncAt: string | null;
      lastSyncSummary: {
        checked: number;
        differences: number;
        uploadsQueued: number;
        restored: number;
        errors: number;
      } | null;
      lastError: string | null;
      lastErrorAt: string | null;
    };
    counts: {
      discovered: number;
      uploaded: number;
      pending: number;
      failed: number;
      retry: number;
      uploading: number;
      downloading: number;
      waitingUpload: number;
      processing: number;
      verifying: number;
      notUploaded: number;
      queued: number;
      missing: number;
      needsRetry: number;
      completed: number;
      hidden: number;
    };
    /** Sum of source bytes of verified (COMPLETED) mappings. */
    completedBytes: number;
    /** Sum of source bytes of all discovered mappings. */
    totalSourceBytes: number;
    /** Combined measured transfer speed across active transfers (bytes/s). */
    currentBytesPerSec: number;
    /** Overall ETA in seconds, only when speed is reliably measured. */
    overallEtaSeconds: number | null;
    activeUploads: Array<{
      videoId: number;
      title: string;
      megaFilename: string;
      slug: string | null;
      status: string;
      progressBytes: number;
      progressTotal: number | null;
      percent: number | null;
      bytesPerSec: number | null;
      etaSeconds: number | null;
      downloadBytes: number;
      downloadBytesPerSec: number | null;
      uploadAttempts: number;
      maxAttempts: number;
      startedAt: string | null;
      lastError: string | null;
    }>;
  };
}

export interface VinovoMappingRow {
  id: number;
  videoId: number;
  title: string;
  megaFilename: string;
  megaAccountId: number;
  megaAccountLabel: string;
  megaAccountEmail: string;
  fileSize: string | null;
  status: VinovoMappingStatus;
  downloadStatus: string;
  downloadBytes: number;
  downloadBytesPerSec: number | null;
  downloadStartedAt: string | null;
  downloadCompletedAt: string | null;
  uploadStatus: string;
  progressBytes: number;
  progressTotal: number | null;
  uploadPercent: number | null;
  bytesPerSec: number | null;
  etaSeconds: number | null;
  uploadAttempts: number;
  maxAttempts: number;
  lastError: string | null;
  vinovoFilecode: string | null;
  verificationStatus: string;
  lastVerifiedAt: string | null;
  lastUploadCompletedAt: string | null;
  lastSyncAt: string | null;
  updatedAt: string;
}
