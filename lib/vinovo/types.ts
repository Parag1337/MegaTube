/** Shared VINOVO integration types and status vocabulary. */

export const VINOVO_STATUSES = [
  'NOT_UPLOADED',
  'QUEUED',
  'UPLOADING',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
  'NEEDS_RETRY',
  'MISSING',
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

export interface VinovoDashboardSnapshot {
  configured: boolean;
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
      processing: number;
      notUploaded: number;
      queued: number;
      missing: number;
      needsRetry: number;
      completed: number;
    };
    activeUploads: Array<{
      videoId: number;
      title: string;
      slug: string | null;
      status: string;
      progressBytes: number;
      progressTotal: number | null;
      percent: number | null;
      uploadAttempts: number;
      maxAttempts: number;
      startedAt: string | null;
      lastError: string | null;
    }>;
  };
}
