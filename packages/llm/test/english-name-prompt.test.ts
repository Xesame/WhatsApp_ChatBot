import { describe, expect, it } from 'vitest';
import { englishNamePrompt } from '../src/index.ts';

describe('English name prompt', () => {
  it('asks for the official English name of one kind and Arabic name, and nothing else', () => {
    expect(englishNamePrompt.userPrompt({ kind: 'city', name: 'العاصمة' })).toBe(
      'Official English name of city or area "العاصمة" in Egypt real estate',
    );
    expect(englishNamePrompt.userPrompt({ kind: 'developer', name: 'ماونتن فيو' })).toBe(
      'Official English name of real estate developer "ماونتن فيو" in Egypt real estate',
    );
    expect(englishNamePrompt.userPrompt({ kind: 'project', name: 'ميفيدا' })).toContain(
      'real estate project',
    );
  });

  it('answers only from the search results, never by translating, as JSON', () => {
    expect(englishNamePrompt.VERSION).toBe('english-name-2026-11-29.1');
    expect(englishNamePrompt.SYSTEM).toMatch(/Search the web/);
    expect(englishNamePrompt.SYSTEM).toMatch(/Answer only from what the search results say/);
    expect(englishNamePrompt.SYSTEM).toMatch(/Do not translate/);
    expect(englishNamePrompt.SYSTEM).toMatch(/"found"/);
    expect(englishNamePrompt.SYSTEM).toMatch(/"english_name"/);
  });

  it('gives no real names as examples the model could repeat', () => {
    expect(englishNamePrompt.SYSTEM).not.toMatch(/Mivida|Mountain View|Capital/);
  });
});
