/**
 * Unit tests for the Firefox launch tool (restart_firefox)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { restartFirefoxTool } from '../../../src/tools/firefox-launch.js';

// Create mock functions that will be used in the hoisted mock
const mockUpdateLaunchOptions = vi.hoisted(() => vi.fn());
const mockResetFirefox = vi.hoisted(() => vi.fn());
const mockGetFirefoxIfRunning = vi.hoisted(() => vi.fn());
const mockGetFirefox = vi.hoisted(() => vi.fn());
const mockArgs = vi.hoisted(() => ({
  firefoxPath: undefined as string | undefined,
  profilePath: undefined as string | undefined,
  connectExisting: undefined as boolean | undefined,
}));

vi.mock('../../../src/index.js', () => ({
  args: mockArgs,
  getFirefoxIfRunning: () => mockGetFirefoxIfRunning(),
  getLaunchOptions: () => ({}),
  updateLaunchOptions: (opts: unknown) => mockUpdateLaunchOptions(opts),
  resetFirefox: () => mockResetFirefox(),
  getFirefox: () => mockGetFirefox(),
}));

describe('Firefox Launch Tools', () => {
  describe('restartFirefoxTool schema', () => {
    it('should have profilePath in input schema properties', () => {
      const { properties } = restartFirefoxTool.inputSchema as {
        properties: Record<string, { type: string; description: string }>;
      };
      expect(properties.profilePath).toBeDefined();
      expect(properties.profilePath.type).toBe('string');
      expect(properties.profilePath.description).toContain('profile');
    });

    it('should have prefs in input schema properties', () => {
      const { properties } = restartFirefoxTool.inputSchema as {
        properties: Record<string, { type: string; description: string }>;
      };
      expect(properties.prefs).toBeDefined();
      expect(properties.prefs.type).toBe('object');
      // Startup prefs go through moz:firefoxOptions: no privileged access needed.
      expect(properties.prefs.description).not.toContain('MOZ_REMOTE_ALLOW_SYSTEM_ACCESS');
    });
  });

  describe('handleRestartFirefox', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      mockArgs.firefoxPath = undefined;
      mockArgs.profilePath = undefined;
      mockArgs.connectExisting = undefined;
    });

    describe('when connected to an existing Firefox', () => {
      const mockFirefoxInstance = {
        getOptions: vi.fn(),
        getPagesWithDialogs: vi.fn().mockResolvedValue([]),
        ensureConnected: vi.fn(),
        close: vi.fn(),
      };

      beforeEach(() => {
        mockGetFirefoxIfRunning.mockReturnValue(mockFirefoxInstance);
        mockFirefoxInstance.ensureConnected.mockResolvedValue(true);
        mockFirefoxInstance.close.mockResolvedValue(undefined);
        mockFirefoxInstance.getOptions.mockReturnValue({
          connectExisting: true,
          marionettePort: 2828,
        });
      });

      it('should reject the tool, even without arguments', async () => {
        const { handleRestartFirefox } = await import('../../../src/tools/firefox-launch.js');

        const result = await handleRestartFirefox({});

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('close_firefox_session');
        // A rejected call must leave the existing session untouched.
        expect(mockUpdateLaunchOptions).not.toHaveBeenCalled();
        expect(mockResetFirefox).not.toHaveBeenCalled();
      });

      it('should reject the tool when the session is disconnected', async () => {
        // Without this, the call falls through to the not-running branch and
        // configures a regular launch, leaving connect-existing mode.
        mockArgs.connectExisting = true;
        mockArgs.firefoxPath = '/path/to/firefox';
        mockFirefoxInstance.ensureConnected.mockResolvedValue(false);

        const { handleRestartFirefox } = await import('../../../src/tools/firefox-launch.js');

        const result = await handleRestartFirefox({ prefs: { 'some.pref': true } });

        expect(result.isError).toBe(true);
        expect(mockUpdateLaunchOptions).not.toHaveBeenCalled();
      });
    });
  });
});
