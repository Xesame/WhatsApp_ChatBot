import { describe, expect, it } from 'vitest';
import {
  estimateTokens,
  LlmClient,
  limitsFor,
  parseModelList,
  TokenBudget,
  type JsonCall,
} from '../src/index.ts';

describe('limitsFor', () => {
  it('knows Groq gpt-oss-120b is paced by tokens and cannot read images', () => {
    expect(limitsFor({ provider: 'groq', model: 'openai/gpt-oss-120b' })).toMatchObject({
      tokensPerMinute: 8_000,
      readsImages: false,
    });
  });

  it('falls back to the provider for unlisted models', () => {
    expect(limitsFor({ provider: 'gemini', model: 'gemini-9-ultra' })).toMatchObject({
      tokensPerMinute: null,
      readsImages: true,
    });
    expect(limitsFor({ provider: 'groq', model: 'some-new-model' }).readsImages).toBe(false);
  });
});

describe('estimateTokens', () => {
  it('counts Arabic more heavily than Latin text and digits', () => {
    expect(estimateTokens('')).toBe(0);
    const arabic = estimateTokens('شقة للبيع في التجمع');
    const latin = estimateTokens('apartment for sale');
    expect(arabic).toBeGreaterThan(latin);
  });
});

describe('TokenBudget', () => {
  it('lets bookings through until the minute is full, then waits for old ones to age out', async () => {
    let now = 0;
    const waits: number[] = [];
    const budget = new TokenBudget({
      now: () => now,
      sleep: (ms) => {
        waits.push(ms);
        now += ms;
        return Promise.resolve();
      },
    });
    await budget.book('groq', 5_000, 8_000);
    now = 10_000;
    await budget.book('other', 7_000, 8_000); // another model: its own budget
    expect(waits).toEqual([]);
    await budget.book('groq', 5_000, 8_000); // 10,000 > 8,000: waits for the first to age out
    expect(waits).toEqual([50_050]);
  });

  it('frees room when a booking is corrected to what was really used', async () => {
    let now = 0;
    const waits: number[] = [];
    const budget = new TokenBudget({
      now: () => now,
      sleep: (ms) => {
        waits.push(ms);
        now += ms;
        return Promise.resolve();
      },
    });
    const first = await budget.book('groq', 7_000, 8_000);
    budget.settle(first, 2_000);
    await budget.book('groq', 5_000, 8_000);
    expect(waits).toEqual([]);
  });
});

const ok = (content: string) =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }),
  );

const call: JsonCall<{ intent: string }> = {
  promptVersion: 'test-1',
  messages: [{ role: 'user', content: 'شقة للبيع 6 مليون' }],
  schemaName: 'classification',
  jsonSchema: { type: 'object' },
  validate: (data) =>
    typeof data === 'object' && data !== null && 'intent' in data && typeof data.intent === 'string'
      ? { ok: true, data: { intent: data.intent } }
      : { ok: false, error: 'missing "intent"' },
};

function client(keys: Record<string, string>) {
  const bodies: Record<string, unknown>[] = [];
  const llm = new LlmClient({
    apiKeys: keys,
    requestsPerMinute: 100,
    timeoutMs: 1000,
    freeTier: true,
    fetch: ((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string) as Record<string, unknown>);
      return Promise.resolve(ok('{"intent":"listing"}'));
    }) as unknown as typeof fetch,
  });
  return { llm, bodies };
}

describe('LlmClient and model limits', () => {
  it('does not send Groq a question too big for its tokens-per-minute limit', async () => {
    const { llm, bodies } = client({ groq: 'k', openrouter: 'k' });
    const big = { ...call, messages: [{ role: 'user' as const, content: 'شقة '.repeat(8_000) }] };
    const result = await llm.callJson(
      parseModelList('groq:openai/gpt-oss-120b,openrouter:openrouter/free'),
      big,
    );
    expect(result.data).toEqual({ intent: 'listing' });
    expect(result.attempts[0]).toMatchObject({ provider: 'groq', status: 'error', latencyMs: 0 });
    expect(result.attempts[0]?.error).toMatch(/Too large for groq/);
    expect(bodies.map((b) => b.model)).toEqual(['openrouter/free']);
  });

  it('keeps the parsed answer on the successful attempt', async () => {
    const { llm } = client({ groq: 'k' });
    const result = await llm.callJson(parseModelList('groq:openai/gpt-oss-120b'), call);
    expect(result.attempts[0]?.parsed).toEqual({ intent: 'listing' });
  });

  it('skips models that cannot read images when the request has one', async () => {
    const { llm, bodies } = client({ groq: 'k', gemini: 'k' });
    const models = parseModelList('groq:openai/gpt-oss-120b,gemini:gemini-flash-latest');
    const image = {
      promptVersion: 't',
      messages: [
        {
          role: 'user' as const,
          content: [
            { type: 'text' as const, text: 'copy the text' },
            { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
      ],
    };
    expect(llm.usable(models, image.messages)).toEqual([models[1]]);
    expect(llm.usable(models)).toEqual(models);
    await llm.callText(models, image);
    expect(bodies.map((b) => b.model)).toEqual(['gemini-flash-latest']);
  });
});
