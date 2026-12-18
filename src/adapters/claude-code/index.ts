import { basename } from 'path';
import chokidar from 'chokidar';
import type { AgentAdapter, UsageEvent } from '../types.js';
import { claudeProjectsRoot, discoverProjectDirs, jsonlFilesIn, exists } from './paths.js';
import { addStats, deduplicateEvents, emptyStats, type SessionStats } from './transcript.js';
import { ScanCache } from './scan-cache.js';
import { computeWeightedTokens } from './window.js';
import { loadCalibration } from './calibration-store.js';

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly name = 'claude-code';
  readonly displayName = 'Claude Code';

  private _lastSessionStats: SessionStats = emptyStats();

  async detect(): Promise<boolean> {
    return exists(claudeProjectsRoot());
  }

  async events(): Promise<UsageEvent[]> {
    const today = new Date().toLocaleDateString('en-CA');
    const dirs = await discoverProjectDirs();
    const allEvents: UsageEvent[] = [];
    const agg = emptyStats();
    const cache = new ScanCache();

    for (const dir of dirs) {
      const projectName = basename(dir);
      const files = await jsonlFilesIn(dir);
      for (const { path: file, depth } of files) {
        const sessionId = basename(file, '.jsonl');
        const parsed = await cache.read(file);
        for (const cached of parsed.events) {
          // Copied, so the labels below never leak into the saved cache.
          const e: UsageEvent = { ...cached, sessionId: cached.sessionId ?? sessionId };
          e.projectName = projectName;
          // A transcript nested below the project directory is a subagent run.
          // Trust the entry's own isSidechain flag when it is set, and fall back
          // to file position otherwise — subagent transcripts do not reliably
          // carry the flag, and agentRuns/agentHeavyPct are derived from it.
          if (depth > 0) e.isSidechain = true;
          allEvents.push(e);
        }
        const todayStats = parsed.statsByDay[today];
        if (todayStats) addStats(agg, todayStats);
      }
    }
    cache.finish();

    this._lastSessionStats = agg;
    return deduplicateEvents(allEvents).sort((a, b) => a.ts.getTime() - b.ts.getTime());
  }

  getSessionStats(): SessionStats {
    return this._lastSessionStats;
  }

  watch(cb: () => void): () => void {
    const root = claudeProjectsRoot();
    const watcher = chokidar.watch(`${root}/**/*.jsonl`, {
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
    });

    watcher.on('add', cb).on('change', cb);

    return () => { watcher.close(); };
  }

  weightEvent(e: UsageEvent): number {
    return computeWeightedTokens(e);
  }

  estimatedLimit(): number | null {
    return loadCalibration()?.cpLimit ?? null;
  }
}
