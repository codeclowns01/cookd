import { createReadStream } from 'fs';
import { createInterface } from 'readline';
import type { UsageEvent } from '../types.js';

export interface SessionStats {
  prompts: number;
  yoloPrompts: number;
  toolCounts: Record<string, number>;
  toolErrors: number;
}

interface RawCacheCreation {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
}

interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: RawCacheCreation;
  speed?: 'standard' | 'fast';
}

interface RawMessage {
  role?: string;
  model?: string;
  id?: string;
  usage?: RawUsage;
  content?: unknown;
}

interface RawEntry {
  type?: string;
  timestamp?: string;
  message?: RawMessage;
  requestId?: string;
  isSidechain?: boolean;
  isApiErrorMessage?: boolean;
  permissionMode?: string;
}

function extractText(content: unknown): string | null {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item && typeof item === 'object') {
        const t = (item as Record<string, unknown>).text;
        if (typeof t === 'string') return t;
      }
    }
    return null;
  }
  if (content && typeof content === 'object') {
    const t = (content as Record<string, unknown>).text;
    if (typeof t === 'string') return t;
  }
  return null;
}

function parseLocalResetTime(
  rawH: string, rawM: string, ampm: string, tz: string, entryTs: string | undefined,
): Date {
  let h = parseInt(rawH, 10);
  const m = parseInt(rawM, 10);
  if (ampm.toLowerCase() === 'pm' && h !== 12) h += 12;
  if (ampm.toLowerCase() === 'am' && h === 12) h = 0;

  const ref = entryTs ? new Date(entryTs) : new Date();
  const utcMs = new Date(ref.toLocaleString('en-US', { timeZone: 'UTC' })).getTime();
  const tzMs  = new Date(ref.toLocaleString('en-US', { timeZone: tz })).getTime();
  const offsetMs = tzMs - utcMs;

  const localMs = ref.getTime() + offsetMs;
  const DAY_MS  = 24 * 60 * 60 * 1000;
  const localMidnightMs = localMs - (localMs % DAY_MS);
  const utcMidnightMs   = localMidnightMs - offsetMs;

  const resetMs = utcMidnightMs + (h * 60 + m) * 60_000;
  const result  = new Date(resetMs);
  return result.getTime() >= ref.getTime() ? result : new Date(resetMs + DAY_MS);
}

function extractResetTime(entry: RawEntry): Date | null {
  if (!entry.isApiErrorMessage) return null;
  const text = extractText(entry.message?.content);
  if (!text) return null;

  // Old format: "Claude AI usage limit reached|<unix_seconds>"
  const oldMatch = /Claude AI usage limit reached\|(\d+)/.exec(text);
  if (oldMatch) {
    const seconds = parseInt(oldMatch[1], 10);
    return seconds > 0 ? new Date(seconds * 1000) : null;
  }

  // New format: "You've hit your session limit · resets H:MMpm (Timezone)"
  const newMatch = /resets\s+(\d{1,2}):(\d{2})(am|pm)\s*\(([^)]+)\)/i.exec(text);
  if (newMatch) {
    return parseLocalResetTime(newMatch[1], newMatch[2], newMatch[3], newMatch[4], entry.timestamp);
  }

  // Fallback: detectable RL hit but unparseable time → approximate reset in 5h
  if (/session limit|usage limit/i.test(text)) {
    const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();
    return new Date(ts.getTime() + 5 * 60 * 60 * 1000);
  }

  return null;
}

function parseEntry(entry: RawEntry): UsageEvent | null {
  const isErrorEntry = entry.isApiErrorMessage === true;
  const isAssistant = entry.type === 'assistant' || entry.message?.role === 'assistant';

  if (!isAssistant && !isErrorEntry) return null;

  const usage = entry.message?.usage;
  const ts = entry.timestamp ? new Date(entry.timestamp) : new Date();

  if (isErrorEntry) {
    const limitResetAt = extractResetTime(entry);
    if (!limitResetAt) return null;
    return {
      ts,
      model: entry.message?.model ?? 'unknown',
      inputTokens: usage?.input_tokens ?? 0,
      outputTokens: usage?.output_tokens ?? 0,
      cacheCreationTokens: 0,
      cacheCreation1hTokens: 0,
      cacheReadTokens: usage?.cache_read_input_tokens ?? 0,
      isSidechain: entry.isSidechain ?? false,
      messageId: entry.message?.id,
      limitResetAt,
    };
  }

  if (!usage) return null;

  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  if (inputTokens === 0 && outputTokens === 0) return null;

  const cacheBreakdown = usage.cache_creation;
  const cacheCreationTokens = cacheBreakdown
    ? (cacheBreakdown.ephemeral_5m_input_tokens ?? 0)
    : (usage.cache_creation_input_tokens ?? 0);
  const cacheCreation1hTokens = cacheBreakdown
    ? (cacheBreakdown.ephemeral_1h_input_tokens ?? 0)
    : 0;
  const cacheReadTokens = usage.cache_read_input_tokens ?? 0;

  const baseModel = entry.message?.model ?? 'unknown';
  const model = usage.speed === 'fast' ? `${baseModel}-fast` : baseModel;

  return {
    ts,
    model,
    inputTokens,
    outputTokens,
    cacheCreationTokens,
    cacheCreation1hTokens,
    cacheReadTokens,
    isSidechain: entry.isSidechain ?? false,
    messageId: entry.message?.id,
  };
}

function shouldReplaceDedup(existing: UsageEvent, candidate: UsageEvent): boolean {
  const existingIsSidechain = existing.isSidechain ?? false;
  const candidateIsSidechain = candidate.isSidechain ?? false;
  if (existingIsSidechain && !candidateIsSidechain) return true;
  if (!existingIsSidechain && candidateIsSidechain) return false;
  return (candidate.inputTokens + candidate.outputTokens) > (existing.inputTokens + existing.outputTokens);
}

export function deduplicateEvents(events: UsageEvent[]): UsageEvent[] {
  const byMessageId = new Map<string, UsageEvent>();
  const noId: UsageEvent[] = [];

  for (const event of events) {
    if (!event.messageId) {
      noId.push(event);
      continue;
    }
    const existing = byMessageId.get(event.messageId);
    if (!existing) {
      byMessageId.set(event.messageId, event);
    } else if (shouldReplaceDedup(existing, event)) {
      byMessageId.set(event.messageId, event);
    }
  }

  return [...byMessageId.values(), ...noId];
}

export function emptyStats(): SessionStats {
  return { prompts: 0, yoloPrompts: 0, toolCounts: {}, toolErrors: 0 };
}

/** Add `from` into `into`, in place. */
export function addStats(into: SessionStats, from: SessionStats): void {
  into.prompts += from.prompts;
  into.yoloPrompts += from.yoloPrompts;
  into.toolErrors += from.toolErrors;
  for (const [tool, count] of Object.entries(from.toolCounts)) {
    into.toolCounts[tool] = (into.toolCounts[tool] ?? 0) + count;
  }
}

export interface ParsedTranscript {
  events: UsageEvent[];
  /** Keyed by local date (YYYY-MM-DD); entries without a timestamp are under ''. */
  statsByDay: Record<string, SessionStats>;
  /** False when a result depends on when it was parsed (an event with no usable
   *  timestamp is stamped "now"), so it must not be reused by a later run. */
  stable: boolean;
}

function isStable(entry: RawEntry, event: UsageEvent): boolean {
  return Boolean(entry.timestamp)
    && !Number.isNaN(event.ts.getTime())
    && !(event.limitResetAt && Number.isNaN(event.limitResetAt.getTime()));
}

async function parseTranscriptOnce(filePath: string): Promise<ParsedTranscript> {
  const events: UsageEvent[] = [];
  const statsByDay: Record<string, SessionStats> = {};
  let stable = true;
  let inYolo = false;

  const statsFor = (entry: RawEntry): SessionStats => {
    const day = entry.timestamp ? new Date(entry.timestamp).toLocaleDateString('en-CA') : '';
    return (statsByDay[day] ??= emptyStats());
  };

  const rl = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    let entry: RawEntry;
    try { entry = JSON.parse(trimmed) as RawEntry; } catch { continue; }

    const event = parseEntry(entry);
    if (event) {
      events.push(event);
      if (!isStable(entry, event)) stable = false;
    }

    if (entry.type === 'permission-mode') {
      inYolo = entry.permissionMode === 'bypassPermissions';
    } else if (entry.type === 'user') {
      const sessionStats = statsFor(entry);
      const content = entry.message?.content;
      if (typeof content === 'string' && content.trim().length > 0) {
        sessionStats.prompts++;
        if (inYolo) sessionStats.yoloPrompts++;
      } else if (Array.isArray(content)) {
        for (const item of content as unknown[]) {
          if (item && typeof item === 'object') {
            const i = item as Record<string, unknown>;
            if (i.type === 'tool_result' && i.is_error === true) {
              sessionStats.toolErrors++;
            }
          }
        }
      }
    } else if (entry.type === 'assistant') {
      const sessionStats = statsFor(entry);
      const content = entry.message?.content;
      if (Array.isArray(content)) {
        for (const item of content as unknown[]) {
          if (item && typeof item === 'object') {
            const i = item as Record<string, unknown>;
            if (i.type === 'tool_use' && typeof i.name === 'string') {
              sessionStats.toolCounts[i.name] = (sessionStats.toolCounts[i.name] ?? 0) + 1;
            }
          }
        }
      }
    }
  }

  return { events, statsByDay, stable };
}

export async function parseTranscript(filePath: string): Promise<ParsedTranscript> {
  const maxAttempts = process.platform === 'win32' ? 3 : 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await new Promise<void>(r => setTimeout(r, 200 * attempt));
    try {
      return await parseTranscriptOnce(filePath);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EIO' || code === 'EBUSY' || code === 'EPERM') {
        lastError = e;
        continue;
      }
      throw e;
    }
  }
  throw lastError ?? new Error('parseTranscript: failed after retries');
}

/** One file's events, with stats for `statsDate` only, or for every day if omitted. */
export async function parseJsonl(
  filePath: string,
  statsDate?: string,
): Promise<{ events: UsageEvent[]; sessionStats: SessionStats }> {
  const { events, statsByDay } = await parseTranscript(filePath);
  const sessionStats = emptyStats();
  for (const [day, stats] of Object.entries(statsByDay)) {
    if (!statsDate || day === statsDate) addStats(sessionStats, stats);
  }
  return { events, sessionStats };
}
