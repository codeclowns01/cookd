# ADR-013: Remember each transcript's parsed result between syncs

- **Status**: Proposed
- **Date**: 2026-12-18
- **Relates to**: cookd-app ADR 0009, which kept the full scan and asked to revisit it once p95 scan time passed 5 s

## Context

Every sync re-read every transcript. On a machine with 503 transcripts (2.6 GB) that took 27–37 s, and the hook is killed after 30 s.

ADR 0009 rejected an offset file cursor because `message.id` de-duplication and gap calibration need the whole corpus. That still holds: on the same machine, 320 message ids were repeated across files.

## Decision

Cache the parsed result of each file in `~/.cookd/scan-cache.json`, keyed by path, size and modified time.

- A changed file is re-read in full. There are no offsets.
- Raw events are cached, before de-duplication. De-duplication and calibration run over all events on every sync, exactly as before.
- Daily stats are cached per local date, so "today" stays right after midnight.
- The cache is discarded when the companion version, cache schema or timezone changes, or when it cannot be read.
- Progress is saved about every 5 s, so a first scan that is killed resumes on the next run.
- A file containing an event without a usable timestamp is never cached, because its result depends on when it is parsed.

## Rejected alternatives

- **Offset cursor**: loses whole-corpus visibility (ADR 0009).
- **Longer hook timeout**: the scan keeps growing with history.
- **Reading only recent files**: changes calibration and lifetime stats.

## Consequences

- The payload, server and app are unchanged.
- An edit that keeps both size and modified time is missed. The existing scan signature has a similar blind spot.
- The cache holds token counts, models, message ids, timestamps, tool names and local file paths. It holds no prompt or response text and is never uploaded. `cookd uninstall` deletes it.
