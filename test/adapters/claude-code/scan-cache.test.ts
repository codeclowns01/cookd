import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

// COOKD_DIR is fixed at import time, so the fake home must exist before imports.
// Nothing here may touch the developer's real ~/.cookd or ~/.claude.
const home = vi.hoisted(() => {
  const { mkdtempSync } = process.getBuiltinModule('fs');
  const { join } = process.getBuiltinModule('path');
  const { tmpdir } = process.getBuiltinModule('os');
  const dir = mkdtempSync(join(tmpdir(), 'cookd-scan-'));
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  return dir;
});

import {
  appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'fs';
import { dirname, join } from 'path';
import { ClaudeCodeAdapter } from '../../../src/adapters/claude-code/index.js';
import { ScanCache, SCAN_CACHE_PATH, clearScanCache } from '../../../src/adapters/claude-code/scan-cache.js';
import * as transcript from '../../../src/adapters/claude-code/transcript.js';

const projects = join(home, '.claude', 'projects');
const file = (name: string) => join(projects, 'proj', name);

function usage(id: string | undefined, tokens: number, ts: string | undefined = new Date().toISOString(), extra = {}) {
  return JSON.stringify({
    type: 'assistant', timestamp: ts, ...extra,
    message: { id, model: 'claude-x', usage: { input_tokens: tokens, output_tokens: 1 }, content: [{ type: 'tool_use', name: 'Read' }] },
  }) + '\n';
}
const prompt = (ts = new Date().toISOString()) =>
  JSON.stringify({ type: 'user', timestamp: ts, message: { content: 'SECRET PROMPT TEXT' } }) + '\n';

function put(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

async function scan() {
  const adapter = new ClaudeCodeAdapter();
  const events = await adapter.events();
  return { events, stats: adapter.getSessionStats() };
}

/** The property everything rests on: a cached scan equals a scan from nothing. */
async function expectSameAsFullScan() {
  const cached = await scan();
  clearScanCache();
  const full = await scan();
  expect(cached).toEqual(full);
  return cached;
}

const parsedFiles = () => readdirSync(dirname(SCAN_CACHE_PATH));

beforeEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(join(home, '.claude'), { recursive: true, force: true });
  rmSync(join(home, '.cookd'), { recursive: true, force: true });
  put(file('a.jsonl'), prompt() + usage('m1', 10) + usage('m2', 20));
  put(file('b.jsonl'), usage('m3', 30));
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

describe('scan cache — cached and full scans are identical', () => {
  it('runs against the fake home, never the real one', () => {
    expect(SCAN_CACHE_PATH.startsWith(home)).toBe(true);
  });

  it('when nothing changed, and serves it from the cache', async () => {
    await scan();
    const before = readFileSync(SCAN_CACHE_PATH, 'utf8');
    // Poison the saved entry: if the file were re-read, 10 would come back.
    writeFileSync(SCAN_CACHE_PATH, before.replace('"inputTokens":10,', '"inputTokens":11,'));
    expect((await scan()).events.map(e => e.inputTokens)).toContain(11);
    writeFileSync(SCAN_CACHE_PATH, before);
    await expectSameAsFullScan();
  });

  it('when a file is added', async () => {
    await scan();
    put(file('c.jsonl'), usage('m4', 40));
    expect((await expectSameAsFullScan()).events).toHaveLength(4);
  });

  it('when a file grows', async () => {
    await scan();
    appendFileSync(file('a.jsonl'), prompt() + usage('m5', 50));
    const { events, stats } = await expectSameAsFullScan();
    expect(events).toHaveLength(4);
    expect(stats.prompts).toBe(2);
  });

  it('when a file is rewritten at the same size', async () => {
    await scan();
    const size = statSync(file('b.jsonl')).size;
    put(file('b.jsonl'), usage('m3', 99));
    expect(statSync(file('b.jsonl')).size).toBe(size);
    utimesSync(file('b.jsonl'), new Date(), new Date(Date.now() + 5_000));
    expect((await expectSameAsFullScan()).events.some(e => e.inputTokens === 99)).toBe(true);
  });

  it('when a file is deleted, and forgets it', async () => {
    await scan();
    rmSync(file('b.jsonl'));
    expect((await scan()).events).toHaveLength(2);
    expect(readFileSync(SCAN_CACHE_PATH, 'utf8')).not.toContain('b.jsonl');
    await expectSameAsFullScan();
  });

  it('when a deleted file held the winning copy of a repeated message id', async () => {
    const ts = new Date().toISOString();
    put(file('b.jsonl'), usage('m1', 500, ts));
    expect((await scan()).events.find(e => e.messageId === 'm1')?.inputTokens).toBe(500);
    rmSync(file('b.jsonl'));
    // The smaller copy must still be in the cache to come back.
    const { events } = await expectSameAsFullScan();
    expect(events.find(e => e.messageId === 'm1')?.inputTokens).toBe(10);
  });

  it('for subagent transcripts and rate-limit events', async () => {
    put(join(projects, 'proj', 's', 'subagents', 'agent.jsonl'), usage('m9', 90));
    const ts = new Date().toISOString();
    appendFileSync(file('b.jsonl'), JSON.stringify({
      type: 'assistant', timestamp: ts, isApiErrorMessage: true,
      message: { id: 'rl', content: [{ type: 'text', text: 'Claude AI usage limit reached|1893456000' }] },
    }) + '\n');
    await scan();
    const { events } = await expectSameAsFullScan();
    expect(events.find(e => e.messageId === 'm9')?.isSidechain).toBe(true);
    expect(events.find(e => e.messageId === 'rl')?.limitResetAt).toEqual(new Date(1893456000 * 1000));
  });

  it('across midnight: cached files stop counting towards today', async () => {
    expect((await scan()).stats).toMatchObject({ prompts: 1, toolCounts: { Read: 3 } });
    vi.useFakeTimers({ now: Date.now() + 24 * 60 * 60 * 1000, toFake: ['Date'] });
    expect((await expectSameAsFullScan()).stats).toMatchObject({ prompts: 0, toolCounts: {} });
  });
});

describe('scan cache — never trusted when it should not be', () => {
  it.each([
    ['truncated', (s: string) => s.slice(0, s.length / 2)],
    ['empty', () => ''],
    ['valid JSON of the wrong shape', () => '{"files":5}'],
    ['written by another version', (s: string) => s.replace(/"key":"[^"]*"/, '"key":"1|0.0.1|UTC"')],
  ])('falls back to a full scan when %s', async (_name, damage) => {
    const good = await scan();
    const poisoned = readFileSync(SCAN_CACHE_PATH, 'utf8').replace('"inputTokens":10,', '"inputTokens":11,');
    writeFileSync(SCAN_CACHE_PATH, damage(poisoned));
    expect(await scan()).toEqual(good);
  });

  it('does not cache a file whose events have no timestamp', async () => {
    put(file('b.jsonl'), JSON.stringify({ type: 'assistant', message: { id: 'x', usage: { input_tokens: 1, output_tokens: 1 } } }) + '\n');
    await scan();
    expect(readFileSync(SCAN_CACHE_PATH, 'utf8')).not.toContain('b.jsonl');
  });

  it('still returns a correct scan when the cache cannot be written', async () => {
    const good = await scan();
    rmSync(SCAN_CACHE_PATH);
    mkdirSync(join(SCAN_CACHE_PATH, 'in-the-way'), { recursive: true });
    expect(await scan()).toEqual(good);
    expect(parsedFiles().filter(f => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('scan cache — killed runs', () => {
  it('keeps the progress of a run that never finished', async () => {
    const killed = new ScanCache(SCAN_CACHE_PATH, 0);
    await killed.read(file('a.jsonl')); // no finish(): the hook timed out here
    expect(readFileSync(SCAN_CACHE_PATH, 'utf8')).toContain('a.jsonl');
    expect((await expectSameAsFullScan()).events).toHaveLength(3);
  });

  it('clears temp files left by a run killed mid-write, but not a live one', async () => {
    const dir = dirname(SCAN_CACHE_PATH);
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${SCAN_CACHE_PATH}.111.tmp`, 'x');
    writeFileSync(`${SCAN_CACHE_PATH}.222.tmp`, 'x');
    utimesSync(`${SCAN_CACHE_PATH}.111.tmp`, new Date(0), new Date(0));
    await scan();
    expect(existsSync(`${SCAN_CACHE_PATH}.111.tmp`)).toBe(false);
    expect(existsSync(`${SCAN_CACHE_PATH}.222.tmp`)).toBe(true);
  });
});

it('stores counts, never prompt text', async () => {
  await scan();
  expect(readFileSync(SCAN_CACHE_PATH, 'utf8')).not.toContain('SECRET');
});

it('parseJsonl without a date still counts every day', async () => {
  put(file('c.jsonl'), prompt('2026-01-01T12:00:00Z') + prompt('2026-01-03T12:00:00Z'));
  expect((await transcript.parseJsonl(file('c.jsonl'))).sessionStats.prompts).toBe(2);
});
