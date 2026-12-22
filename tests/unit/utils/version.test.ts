/**
 * Unit tests for logger utilities
 */

import { describe, it, expect } from 'vitest';
import {
  assertSupportedFirefoxVersion,
  compareVersions,
  getGeckoVersion,
} from '../../../src/utils/version.js';

describe('Version helpers', () => {
  describe('compareVersions', () => {
    it('should return -1 for lower version', () => {
      expect(compareVersions('153.0a1', '154.0')).toBe(-1);
      expect(compareVersions('16.0a1', '154.0')).toBe(-1);
      expect(compareVersions('153.0a1', '154')).toBe(-1);
      expect(compareVersions('153', '154.0')).toBe(-1);
    });
    it('should return 1 for greater version', () => {
      expect(compareVersions('153.0a1', '152.0')).toBe(1);
      expect(compareVersions('153.0a1', '99.0')).toBe(1);
      expect(compareVersions('153', '99.0')).toBe(1);
      expect(compareVersions('153.0a1', '99')).toBe(1);
    });
    it('should return 0 for identical major', () => {
      expect(compareVersions('153.0a1', '153.0')).toBe(0);
      expect(compareVersions('153.0a1', '153.99')).toBe(0);
      expect(compareVersions('153.0a1', '153')).toBe(0);
      expect(compareVersions('153.0a1', '153.xyz')).toBe(0);
    });
    it('should throw on unparseable version string', () => {
      expect(() => compareVersions('', '153.0')).toThrow('Unable to parse Firefox version');
      expect(() => compareVersions('153.0', '')).toThrow('Unable to parse Firefox version');
    });
  });

  describe('getGeckoVersion', () => {
    const zenUserAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:161.0) Gecko/20100101 Firefox/161.0';

    it('should return browserVersion when it matches the rv token', () => {
      expect(
        getGeckoVersion({
          browserVersion: '153.0a1',
          userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:153.0) Gecko/20100101 Firefox/153.0',
        })
      ).toBe('153.0a1');
    });
    it('should return the rv token when browserVersion is the version of a Gecko-based browser', () => {
      expect(getGeckoVersion({ browserVersion: '1.25.1b', userAgent: zenUserAgent })).toBe('161.0');
      expect(getGeckoVersion({ userAgent: zenUserAgent })).toBe('161.0');
    });
    it('should fall back to browserVersion without an rv token', () => {
      expect(getGeckoVersion({ browserVersion: '1.25t', userAgent: 'Custom' })).toBe('1.25t');
      expect(getGeckoVersion({ browserVersion: '1.25t' })).toBe('1.25t');
    });
    it('should return null without any version', () => {
      expect(getGeckoVersion({})).toBeNull();
    });
  });

  describe('assertSupportedFirefoxVersion', () => {
    it('should throw for a version older than 153', () => {
      expect(() => assertSupportedFirefoxVersion('152.0.1')).toThrow(
        'Firefox 152.0.1 is not supported. Firefox MCP requires Firefox 153 or later.'
      );
    });
    it('should accept 153 and later, or an unknown version', () => {
      expect(() => assertSupportedFirefoxVersion('153.0esr')).not.toThrow();
      expect(() => assertSupportedFirefoxVersion('161.0a1')).not.toThrow();
      expect(() => assertSupportedFirefoxVersion(null)).not.toThrow();
    });
  });
});
