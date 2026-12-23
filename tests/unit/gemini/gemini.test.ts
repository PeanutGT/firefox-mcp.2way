import { describe, expect, it } from 'vitest';
import { resolveGeminiOrigin } from '@/gemini/conversation.js';
import { isQuotaNotice } from '@/gemini/selectors.js';

describe('isQuotaNotice', () => {
  it.each([
    "You've reached your limit for Pro",
    'You have hit the daily usage limit',
    'Your limit resets at 5 PM',
    '你已達到 Pro 的使用上限',
    '今日用量已達上限',
  ])('recognizes "%s"', (text) => expect(isQuotaNotice(text)).toBe(true));

  it.each(['', 'Gemini is typing', 'Conversation copied', '已複製到剪貼簿'])(
    'ignores "%s"',
    (text) => expect(isQuotaNotice(text)).toBe(false)
  );
});

describe('resolveGeminiOrigin', () => {
  it('only accepts loopback as a replacement', () => {
    expect(resolveGeminiOrigin({})).toBe('https://gemini.google.com');
    expect(resolveGeminiOrigin({ GEMINI_WEB_TEST_ORIGIN: 'http://127.0.0.1:81/x' })).toBe(
      'http://127.0.0.1:81'
    );
    for (const origin of ['https://evil.example', 'http://127.0.0.1.evil.example', 'nonsense']) {
      expect(() => resolveGeminiOrigin({ GEMINI_WEB_TEST_ORIGIN: origin })).toThrow('127.0.0.1');
    }
  });
});
