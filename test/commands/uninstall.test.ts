import { describe, it, expect, vi, beforeEach } from 'vitest';
vi.mock('../../src/hooks/install.js', () => ({ uninstallAutoSync: vi.fn() }));
// Mocked so running the tests never deletes the developer's own cache.
vi.mock('../../src/adapters/claude-code/scan-cache.js', () => ({ clearScanCache: vi.fn() }));
import { runUninstall } from '../../src/commands/uninstall.js';
import { uninstallAutoSync } from '../../src/hooks/install.js';
import { clearScanCache } from '../../src/adapters/claude-code/scan-cache.js';

describe('runUninstall', () => {
  beforeEach(() => vi.clearAllMocks());
  it('removes auto-sync and the local scan cache', async () => {
    await runUninstall();
    expect(uninstallAutoSync).toHaveBeenCalledTimes(1);
    expect(clearScanCache).toHaveBeenCalledTimes(1);
  });
});
