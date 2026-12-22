import { describe, expect, it } from 'vitest';
import { ActionGuard, blockDomains, parseDomainList } from '@/drivers/action-guard.js';
import { resolveDriverSettings } from '@/drivers/index.js';

describe('resolveDriverSettings', () => {
  it('defaults to attached mode on port 8089', () => {
    expect(resolveDriverSettings({})).toEqual({
      mode: 'attached',
      extensionPort: 8089,
      extensionSecret: undefined,
      blockedDomains: [],
    });
  });

  it('prefers CLI arguments over the environment', () => {
    const env = { BROWSER_MODE: 'attached', EXTENSION_PORT: '9000' };
    const settings = resolveDriverSettings(env, { browserMode: 'new' });
    expect(settings.mode).toBe('new');
    expect(settings.extensionPort).toBe(9000);
  });

  it.each([{ BROWSER_MODE: 'other' }, { EXTENSION_PORT: 'abc' }, { EXTENSION_PORT: '80' }])(
    'rejects %o',
    (env) => {
      expect(() => resolveDriverSettings(env)).toThrow();
    }
  );
});

describe('ActionGuard', () => {
  const guard = new ActionGuard([blockDomains(parseDomainList('bank.example, *.Pay.example'))]);
  const check = (url: string) => guard.check({ action: 'click', url, params: {} });

  it.each(['https://bank.example/', 'https://www.BANK.example./a', 'https://pay.example/'])(
    'blocks %s',
    async (url) => {
      await expect(check(url)).rejects.toThrow('EXTENSION_BLOCKED_DOMAINS');
    }
  );

  it.each(['https://notbank.example/', 'https://example.com/?u=bank.example', 'about:blank'])(
    'lets %s through',
    async (url) => {
      await check(url);
    }
  );
});
