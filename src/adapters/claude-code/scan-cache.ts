import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { stat } from 'fs/promises';
import { basename, dirname, join } from 'path';
import { COOKD_DIR } from '../../auth/credentials.js';
import { COOKD_VERSION } from '../../version.js';
import { parseTranscript, type ParsedTranscript } from './transcript.js';

/**
 * Parsed transcripts, remembered per file between runs (ADR-013).
 *
 * NOT an offset cursor. A changed file is re-read from its first byte, and
 * callers still receive every event of every file, duplicates included, so
 * `message.id` de-duplication and gap calibration see the whole corpus.
 *
 * The cache is disposable: if it is missing, unreadable, or was written by
 * another version or in another timezone, everything is simply parsed again.
 */
const SCHEMA = 1;
const SAVE_EVERY_MS = 5_000;
const STALE_TMP_MS = 60_000;

export const SCAN_CACHE_PATH = join(COOKD_DIR, 'scan-cache.json');

interface CachedFile extends Pick<ParsedTranscript, 'events' | 'statsByDay'> {
  size: number;
  mtimeMs: number;
}

/** Entries are only valid for the parser that wrote them, and `statsByDay` is
 *  keyed by local date, so the timezone is part of the identity too. */
function cacheKey(): string {
  return `${SCHEMA}|${COOKD_VERSION}|${Intl.DateTimeFormat().resolvedOptions().timeZone}`;
}

function load(path: string): Map<string, CachedFile> {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { key: string; files: Record<string, CachedFile> };
    if (raw.key !== cacheKey()) return new Map();
    const files = new Map(Object.entries(raw.files));
    for (const file of files.values()) {
      for (const e of file.events) {
        e.ts = new Date(e.ts);
        if (e.limitResetAt) e.limitResetAt = new Date(e.limitResetAt);
      }
    }
    return files;
  } catch {
    return new Map();
  }
}

export class ScanCache {
  private readonly files: Map<string, CachedFile>;
  private readonly seen = new Set<string>();
  private dirty = false;
  private lastSave = Date.now();

  constructor(private readonly path = SCAN_CACHE_PATH, private readonly saveEveryMs = SAVE_EVERY_MS) {
    this.files = load(path);
  }

  /** Parsed contents of `file`, from the cache when it has not changed. */
  async read(file: string): Promise<Pick<ParsedTranscript, 'events' | 'statsByDay'>> {
    this.seen.add(file);
    // Stat BEFORE parsing: a file that grows mid-parse then mismatches next run.
    const st = await stat(file).catch(() => null);
    const hit = this.files.get(file);
    if (hit && st && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit;

    const parsed = await parseTranscript(file);
    if (st && parsed.stable) {
      this.files.set(file, {
        size: st.size, mtimeMs: st.mtimeMs, events: parsed.events, statsByDay: parsed.statsByDay,
      });
      this.dirty = true;
    } else if (this.files.delete(file)) {
      this.dirty = true;
    }

    // The hook is killed after 30s and a first scan can take longer. Saving as
    // we go lets the next run resume instead of starting over for ever.
    if (this.dirty && Date.now() - this.lastSave >= this.saveEveryMs) this.save();
    return parsed;
  }

  /** Forget files that no longer exist, then persist if anything changed. */
  finish(): void {
    for (const file of this.files.keys()) {
      if (!this.seen.has(file)) {
        this.files.delete(file);
        this.dirty = true;
      }
    }
    if (this.dirty) this.save();
  }

  private save(): void {
    const tmp = `${this.path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const body = JSON.stringify({ key: cacheKey(), files: Object.fromEntries(this.files) });
      writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, this.path);
      this.dirty = false;
      removeTemps(this.path, STALE_TMP_MS);
    } catch {
      // Non-fatal: the scan result is already correct, only the next run is slower.
      rmSync(tmp, { force: true });
    }
    this.lastSave = Date.now();
  }
}

/** Temp files left by runs that were killed mid-write. */
function removeTemps(path: string, olderThanMs: number): void {
  const prefix = `${basename(path)}.`;
  for (const name of readdirSync(dirname(path))) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const full = join(dirname(path), name);
    try {
      if (Date.now() - statSync(full).mtimeMs >= olderThanMs) rmSync(full, { force: true });
    } catch {
      // another run removed it first
    }
  }
}

export function clearScanCache(path = SCAN_CACHE_PATH): void {
  try {
    rmSync(path, { force: true });
    removeTemps(path, 0);
  } catch {
    // nothing there, or in use: it is only a cache
  }
}
