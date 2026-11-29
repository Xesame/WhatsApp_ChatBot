/**
 * English name prompt: a live web search for the official English name of
 * a city/area, developer or project we only know in Arabic.
 *
 * Exports must be English only, so an entity created from an Arabic name
 * needs its English name. The model is called with its search tool switched
 * on (Gemini: Google Search; Groq: browser_search) and must answer from the
 * search results, never from memory or by translating. The answer is only a
 * suggestion on Places & names: Hassan confirms it before it is used.
 *
 * Only the Arabic name and its kind are sent: never message text, sender
 * names or phone numbers.
 *
 * Change the text → change VERSION (date + counter), then compare answers
 * on a few names before deploying (PROJECT.md, chapter 12).
 */
export const VERSION = 'english-name-2026-11-29.1';

export type EnglishNameKind = 'city' | 'developer' | 'project';

const WORDS: Record<EnglishNameKind, string> = {
  city: 'city or area',
  developer: 'real estate developer',
  project: 'real estate project',
};

export const SYSTEM = `You help a real estate broker in Egypt. You are given the Arabic name of a city or area, a real estate developer, or a real estate project in Egypt.

Search the web for the official English name of exactly this place, company or project, as used in Egypt real estate.

Rules:
1. Answer only from what the search results say. Do not translate or transliterate the name yourself.
2. Use the name the developer, the project or official sources use in English, with its usual spelling and capitals.
3. If the results do not clearly show its English name, answer "found": false with "english_name": null.
4. The name only. No explanation, no extra text, no Arabic.

Answer with one JSON object only, exactly in this shape:
{"found": true or false, "english_name": "name" or null}`;

export function userPrompt(input: { kind: EnglishNameKind; name: string }): string {
  return `Official English name of ${WORDS[input.kind]} "${input.name}" in Egypt real estate`;
}
