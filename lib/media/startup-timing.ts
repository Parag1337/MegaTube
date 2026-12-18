/**
 * P0 playback-startup instrumentation.
 *
 * One monotonic clock per playback request; every pipeline layer (auth/DB,
 * cache lookup, MEGA session, g-URL, container probe, upstream headers/first
 * byte, decryption, ffmpeg spawn/first output, init publication, first
 * response byte/MB, disconnect) marks into the same object. Logged payloads
 * are strictly numeric/identifier-only: never session material, keys, tokens,
 * or signed MEGA storage URLs.
 */

import crypto from 'node:crypto';
import { performance as nodePerformance } from 'node:perf_hooks';

export type StartupPath = 'warm-cache' | 'direct' | 'live' | 'live-spool' | 'unknown';
export type StartupSource = 'cold' | 'warm-cache' | 'unknown';

export interface StartupTimingOptions {
  videoId: number | null;
  range?: string | null;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** Injectable log sink for tests; default console.info. */
  sink?: (line: string) => void;
  /** Disable emission only; marks remain available. */
  enabled?: boolean;
}

interface TimingMeta {
  path?: StartupPath;
  source?: StartupSource;
  jobId?: string | null;
  subscribers?: number;
  status?: number;
  bytes?: number;
}

const FIRST_MB = 1024 * 1024;

/**
 * Derived stage durations. Each pair emits `end - start` when both marks are
 * present, so the summary answers "how long did each stage take?" without
 * forcing callers to maintain separate timers.
 */
const DURATION_PAIRS: Array<[string, string, string]> = [
  ['db', 'db-start', 'db-ready'],
  ['cacheLookup', 'cache-lookup-start', 'cache-lookup-done'],
  ['sessionResume', 'session-start', 'session-ready'],
  ['downloadUrl', 'url-start', 'url-ready'],
  ['containerProbe', 'probe-start', 'probe-done'],
  ['liveJobReady', 'job-start', 'job-ready'],
  ['upstreamHeaders', 'upstream-start', 'upstream-headers'],
  ['upstreamFirstByte', 'upstream-headers', 'upstream-first-byte'],
  ['decryptFirstByte', 'decrypt-start', 'plaintext-first-byte'],
  ['ffmpegSpawn', 'ffmpeg-spawn-start', 'ffmpeg-spawn'],
  ['ffmpegFirstOutput', 'ffmpeg-spawn', 'ffmpeg-first-output'],
  ['ffmpegInit', 'ffmpeg-spawn', 'init-ready'],
  ['headersToFirstByte', 'headers-sent', 'first-byte'],
  ['requestToFirstByte', 'request', 'first-byte'],
  ['requestToFirstMb', 'request', 'first-mb'],
];

export class StartupTiming {
  readonly requestId: string;
  readonly videoId: number | null;
  readonly range: string | null;
  readonly startedAt: number;

  private readonly now: () => number;
  private readonly sink: (line: string) => void;
  private readonly enabled: boolean;
  private readonly marks = new Map<string, number>();

  private path: StartupPath = 'unknown';
  private source: StartupSource = 'unknown';
  private jobId: string | null = null;
  private subscribers: number | null = null;
  private status: number | null = null;
  private bytes = 0;
  private firstByteEmitted = false;
  private firstMbEmitted = false;
  private finalEmitted = false;

  constructor(options: StartupTimingOptions) {
    this.videoId = options.videoId;
    this.range = options.range ? options.range.slice(0, 80) : null;
    this.now = options.now ?? (() => nodePerformance.now());
    this.startedAt = this.now();
    this.sink = options.sink ?? ((line) => console.info(line));
    this.enabled =
      options.enabled !== undefined
        ? options.enabled
        : process.env.MEDIA_STARTUP_TIMING !== '0';
    this.requestId = crypto.randomBytes(4).toString('hex');
  }

  elapsedMs(): number {
    return this.now() - this.startedAt;
  }

  mark(stage: string, meta?: TimingMeta): void {
    if (!this.marks.has(stage)) this.marks.set(stage, this.elapsedMs());
    if (meta) this.applyMeta(meta);
    if (stage === 'first-byte' && !this.firstByteEmitted) {
      this.firstByteEmitted = true;
      this.emit('first-byte', false);
    } else if (stage === 'first-mb' && !this.firstMbEmitted) {
      this.firstMbEmitted = true;
      this.emit('first-mb', false);
    } else if (stage === 'disconnect') {
      this.emit('disconnect', true);
    }
  }

  /** Count bytes delivered to the browser; auto-marks first byte and first MB. */
  recordBytes(count: number): void {
    if (!Number.isFinite(count) || count <= 0) return;
    this.bytes += count;
    if (!this.marks.has('first-byte')) this.mark('first-byte');
    if (this.bytes >= FIRST_MB && !this.marks.has('first-mb')) this.mark('first-mb');
  }

  setPath(path: StartupPath): void {
    this.path = path;
  }

  setSource(source: StartupSource): void {
    this.source = source;
  }

  setJobId(jobId: string | null): void {
    this.jobId = jobId;
  }

  setSubscribers(count: number): void {
    this.subscribers = Number.isFinite(count) ? count : null;
  }

  setStatus(status: number): void {
    this.status = status;
  }

  /** Emit a terminal summary (idempotent). Used for early error exits too. */
  finish(event = 'finish', extra?: { status?: number; errorClass?: string }): void {
    if (extra?.status !== undefined) this.status = extra.status;
    if (extra?.errorClass) this.errorClass = extra.errorClass;
    this.marks.set('finish', this.elapsedMs());
    this.emit(event, true);
  }

  private errorClass: string | null = null;

  private applyMeta(meta: TimingMeta): void {
    if (meta.path) this.path = meta.path;
    if (meta.source) this.source = meta.source;
    if (meta.jobId !== undefined) this.jobId = meta.jobId;
    if (meta.subscribers !== undefined) this.subscribers = meta.subscribers;
    if (meta.status !== undefined) this.status = meta.status;
    if (meta.bytes !== undefined) this.recordBytes(meta.bytes);
  }

  private emit(event: string, final: boolean): void {
    if (!this.enabled) return;
    if (this.finalEmitted) return;
    if (final) this.finalEmitted = true;

    const startMark = this.marks.get('request') ?? 0;
    const marks: Record<string, number> = {};
    for (const [name, at] of this.marks) marks[name] = Math.round(at);
    const durations: Record<string, number> = {};
    for (const [label, from, to] of DURATION_PAIRS) {
      const a = this.marks.get(from);
      const b = this.marks.get(to);
      if (a !== undefined && b !== undefined) durations[label] = Math.round(b - a);
    }

    const payload = {
      type: 'media-startup',
      event,
      requestId: this.requestId,
      videoId: this.videoId,
      jobId: this.jobId,
      path: this.path,
      source: this.source,
      range: this.range,
      subscribers: this.subscribers,
      status: this.status,
      errorClass: this.errorClass,
      totalMs: Math.round(this.elapsedMs()),
      fromRequestMs: Math.round(this.elapsedMs() - startMark),
      bytes: this.bytes,
      durations,
      marks,
    };
    this.sink(`[media-startup] ${JSON.stringify(payload)}`);
  }
}

export function createStartupTiming(options: StartupTimingOptions): StartupTiming {
  return new StartupTiming(options);
}
