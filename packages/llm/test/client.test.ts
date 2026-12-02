import { describe, expect, it } from 'vitest';
import {
  apiKeysFrom,
  containsPersonalData,
  LlmClient,
  parseModelList,
  RateLimiter,
  scrubPersonalData,
  type JsonCall,
} from '../src/index.ts';

describe('scrubPersonalData', () => {
  it.each<[string, string]>([
    ['للتواصل 01001234567', 'للتواصل [phone]'],
    ['call 0100 123 4567 now', 'call [phone] now'],
    ['واتس ٠١٠٠١٢٣٤٥٦٧', 'واتس [phone]'],
    ['+20 100 123 4567', '[phone]'],
    ['00201001234567', '[phone]'],
    ['010-0123-4567', '[phone]'],
    ['office 02-2345-6789', 'office [phone]'],
    ['mail sales@broker.com', 'mail [email]'],
    ['@201001234567 شوف ده', '[mention] شوف ده'],
  ])('%s', (input, expected) => {
    expect(scrubPersonalData(input)).toBe(expected);
  });

  it('leaves prices, areas, years and percentages alone', () => {
    const text = 'شقة 150 م بسعر 6,500,000 او 6.5 مليون مقدم 10% استلام 2028 تقسيط 96 شهر 1-5';
    expect(scrubPersonalData(text)).toBe(text);
    expect(containsPersonalData(text)).toBe(false);
  });

  it('keeps Arabic digits elsewhere in the text', () => {
    expect(scrubPersonalData('سعر ٦٫٥ مليون - ٠١٠٠١٢٣٤٥٦٧')).toBe('سعر ٦٫٥ مليون - [phone]');
  });
});

describe('parseModelList', () => {
  it('reads provider:model lists, including model names with slashes', () => {
    expect(parseModelList('cerebras:gpt-oss-120b, openrouter:google/gemma-4-27b')).toEqual([
      { provider: 'cerebras', model: 'gpt-oss-120b' },
      { provider: 'openrouter', model: 'google/gemma-4-27b' },
    ]);
  });

  it('rejects unknown providers', () => {
    expect(() => parseModelList('acme:model')).toThrow(/provider:model/);
  });
});

describe('RateLimiter', () => {
  it('lets N calls through per minute per model, then waits', async () => {
    let now = 0;
    const waits: number[] = [];
    const limiter = new RateLimiter(2, {
      now: () => now,
      sleep: (ms) => {
        waits.push(ms);
        now += ms;
        return Promise.resolve();
      },
    });
    await limiter.acquire('a');
    await limiter.acquire('a');
    await limiter.acquire('b'); // other model: no wait
    expect(waits).toEqual([]);
    await limiter.acquire('a');
    expect(waits).toEqual([60_050]);
  });
});

// --- LlmClient with a fake HTTP API ---

type Reply = { status: number; body: unknown } | 'timeout';

function fakeFetch(replies: Reply[]) {
  const requests: { url: string; body: Record<string, unknown>; auth: string }[] = [];
  const fetchFn = ((url: string, init: RequestInit) => {
    requests.push({
      url,
      body: JSON.parse(init.body as string) as Record<string, unknown>,
      auth: new Headers(init.headers).get('authorization') ?? '',
    });
    const reply = replies.shift();
    if (!reply || reply === 'timeout') {
      throw Object.assign(new Error('The operation was aborted due to timeout'), {
        name: 'TimeoutError',
      });
    }
    return new Response(JSON.stringify(reply.body), { status: reply.status });
  }) as unknown as typeof fetch;
  return { fetchFn, requests };
}

const completion = (content: string) => ({
  status: 200,
  body: {
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 100, completion_tokens: 20 },
  },
});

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

const models = parseModelList('cerebras:gpt-oss-120b,cerebras:qwen-3.8-27b');
const client = (fetchFn: typeof fetch, keys = { cerebras: 'test-key' }) =>
  new LlmClient({
    apiKeys: keys,
    requestsPerMinute: 100,
    timeoutMs: 1000,
    freeTier: true,
    fetch: fetchFn,
  });

describe('LlmClient', () => {
  it('sends a strict json_schema request and returns the validated data', async () => {
    const { fetchFn, requests } = fakeFetch([completion('{"intent":"listing"}')]);
    const result = await client(fetchFn).callJson(models, call);
    expect(result.data).toEqual({ intent: 'listing' });
    expect(requests[0]?.url).toBe('https://api.cerebras.ai/v1/chat/completions');
    expect(requests[0]?.auth).toBe('Bearer test-key');
    expect(requests[0]?.body).toMatchObject({
      model: 'gpt-oss-120b',
      temperature: 0,
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'classification', strict: true },
      },
    });
    expect(result.attempts).toHaveLength(1);
    expect(result.attempts[0]).toMatchObject({
      status: 'ok',
      inputTokens: 100,
      outputTokens: 20,
      costUsd: 0,
      promptVersion: 'test-1',
    });
    expect(JSON.stringify(result.attempts[0]?.request)).not.toContain('test-key');
  });

  it('moves to the next model when rate limited or timed out', async () => {
    const { fetchFn, requests } = fakeFetch([
      { status: 429, body: { error: 'too many requests' } },
      completion('{"intent":"sold"}'),
    ]);
    const result = await client(fetchFn).callJson(models, call);
    expect(result.data).toEqual({ intent: 'sold' });
    expect(requests.map((r) => r.body.model)).toEqual(['gpt-oss-120b', 'qwen-3.8-27b']);
    expect(result.attempts.map((a) => a.status)).toEqual(['rate_limited', 'ok']);

    const timeouts = fakeFetch(['timeout', completion('{"intent":"listing"}')]);
    const second = await client(timeouts.fetchFn).callJson(models, call);
    expect(second.attempts.map((a) => a.status)).toEqual(['timeout', 'ok']);
  });

  it('retries the same model once with the validation error, then moves on', async () => {
    const { fetchFn, requests } = fakeFetch([
      completion('{"wrong":true}'),
      completion('```json\n{"intent":"listing"}\n```'),
    ]);
    const result = await client(fetchFn).callJson(models, call);
    expect(result.data).toEqual({ intent: 'listing' });
    expect(result.attempts.map((a) => [a.model, a.status])).toEqual([
      ['gpt-oss-120b', 'invalid'],
      ['gpt-oss-120b', 'ok'],
    ]);
    const retryMessages = requests[1]?.body.messages as { content: string }[];
    expect(retryMessages.at(-1)?.content).toContain('missing "intent"');
  });

  it('returns null data when every model fails', async () => {
    const { fetchFn } = fakeFetch([
      completion('not json'),
      completion('still not json'),
      { status: 500, body: {} },
    ]);
    const result = await client(fetchFn).callJson(models, call);
    expect(result.data).toBeNull();
    expect(result.attempts.map((a) => a.status)).toEqual(['invalid', 'invalid', 'error']);
  });

  it('skips models whose provider has no API key', async () => {
    const { fetchFn } = fakeFetch([]);
    const c = client(fetchFn, {} as { cerebras: string });
    expect(c.canUse(models)).toBe(false);
    expect(await c.callJson(models, call)).toEqual({ data: null, attempts: [] });
  });

  it('refuses to send a phone number', async () => {
    const { fetchFn, requests } = fakeFetch([completion('{"intent":"listing"}')]);
    await expect(
      client(fetchFn).callJson(models, {
        ...call,
        messages: [{ role: 'user', content: 'كلمني 01001234567' }],
      }),
    ).rejects.toThrow(/personal data/);
    expect(requests).toEqual([]);
  });
});

describe('providers: Gemini → Groq → OpenRouter', () => {
  const chain = parseModelList(
    'gemini:gemini-flash-latest,groq:openai/gpt-oss-120b,openrouter:openrouter/free',
  );
  const keys = { gemini: 'g-key', groq: 'q-key', openrouter: 'o-key' };
  const make = (fetchFn: typeof fetch, apiKeys: Record<string, string> = keys) =>
    new LlmClient({
      apiKeys,
      requestsPerMinute: 100,
      timeoutMs: 1000,
      freeTier: true,
      fetch: fetchFn,
    });

  it('reads the default model lists', () => {
    expect(chain.map((m) => m.provider)).toEqual(['gemini', 'groq', 'openrouter']);
    expect(chain[1]?.model).toBe('openai/gpt-oss-120b');
  });

  it('collects API keys from settings by provider, skipping empty ones', () => {
    expect(
      apiKeysFrom({
        GEMINI_API_KEY: 'g',
        GROQ_API_KEY: '',
        OPENROUTER_API_KEY: undefined,
        OTHER: 'x',
      }),
    ).toEqual({ gemini: 'g' });
  });

  it('calls Gemini first, at its OpenAI-compatible address, with its own key', async () => {
    const { fetchFn, requests } = fakeFetch([completion('{"intent":"listing"}')]);
    expect((await make(fetchFn).callJson(chain, call)).data).toEqual({ intent: 'listing' });
    expect(requests[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );
    expect(requests[0]?.auth).toBe('Bearer g-key');
    expect(requests[0]?.body.model).toBe('gemini-flash-latest');
  });

  it('falls back Gemini → Groq → OpenRouter, each with its own key and address', async () => {
    const { fetchFn, requests } = fakeFetch([
      { status: 429, body: { error: 'quota' } },
      { status: 503, body: {} },
      completion('{"intent":"sold"}'),
    ]);
    const result = await make(fetchFn).callJson(chain, call);
    expect(result.data).toEqual({ intent: 'sold' });
    expect(requests.map((r) => [r.url.split('/chat')[0], r.auth])).toEqual([
      ['https://generativelanguage.googleapis.com/v1beta/openai', 'Bearer g-key'],
      ['https://api.groq.com/openai/v1', 'Bearer q-key'],
      ['https://openrouter.ai/api/v1', 'Bearer o-key'],
    ]);
    expect(result.attempts.map((a) => `${a.provider}:${a.status}`)).toEqual([
      'gemini:rate_limited',
      'groq:error',
      'openrouter:ok',
    ]);
  });

  it('asks OpenRouter to route only to models that honour the JSON schema', async () => {
    const { fetchFn, requests } = fakeFetch([completion('{"intent":"listing"}')]);
    await make(fetchFn, { openrouter: 'o-key' }).callJson(chain, call);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toMatchObject({
      model: 'openrouter/free',
      provider: { require_parameters: true },
      response_format: { type: 'json_schema' },
    });
  });

  it('skips providers without a key', async () => {
    const { fetchFn, requests } = fakeFetch([completion('{"intent":"listing"}')]);
    await make(fetchFn, { groq: 'q-key' }).callJson(chain, call);
    expect(requests.map((r) => r.body.model)).toEqual(['openai/gpt-oss-120b']);
  });
});

describe('answers cut off by the output limit', () => {
  const chain = parseModelList(
    'gemini:gemini-flash-latest,groq:openai/gpt-oss-120b,openrouter:openrouter/free',
  );
  const keys = { gemini: 'g-key', groq: 'q-key', openrouter: 'o-key' };
  const make = (fetchFn: typeof fetch) =>
    new LlmClient({
      apiKeys: keys,
      requestsPerMinute: 100,
      timeoutMs: 1000,
      freeTier: true,
      fetch: fetchFn,
    });
  const cutOff = (content: string) => ({
    status: 200,
    body: {
      choices: [{ message: { content }, finish_reason: 'length' }],
      usage: { prompt_tokens: 100, completion_tokens: 3072 },
    },
  });

  it('treats a Groq answer stopped at the limit as failed and moves on', async () => {
    const { fetchFn, requests } = fakeFetch([
      { status: 429, body: {} },
      // Valid JSON by chance, but cut off: never a result.
      cutOff('{"intent":"listing"}'),
      completion('{"intent":"listing"}'),
    ]);
    const result = await make(fetchFn).callJson(chain, call);
    expect(result.data).toEqual({ intent: 'listing' });
    expect(requests.map((r) => r.body.model)).toEqual([
      'gemini-flash-latest',
      'openai/gpt-oss-120b',
      'openrouter/free',
    ]);
    expect(result.attempts[1]).toMatchObject({
      status: 'error',
      error: 'answer cut off (output limit)',
      rawOutput: '{"intent":"listing"}',
    });
  });

  it('does the same for plain-text answers', async () => {
    const { fetchFn } = fakeFetch([cutOff('half a transcript'), completion('whole transcript')]);
    const result = await make(fetchFn).callText(chain, { promptVersion: 't', messages: [] });
    expect(result.text).toBe('whole transcript');
    expect(result.attempts[0]?.status).toBe('error');
  });

  it('moves on after a request that is too large (413), without retrying it', async () => {
    const { fetchFn, requests } = fakeFetch([
      { status: 413, body: { error: { message: 'Request too large' } } },
      completion('{"intent":"listing"}'),
    ]);
    const result = await make(fetchFn).callJson(chain, call);
    expect(result.data).toEqual({ intent: 'listing' });
    expect(requests.map((r) => r.body.model)).toEqual([
      'gemini-flash-latest',
      'openai/gpt-oss-120b',
    ]);
  });

  it('sends an output limit, and low reasoning effort to gpt-oss models', async () => {
    const { fetchFn, requests } = fakeFetch([
      { status: 429, body: {} },
      { status: 500, body: {} },
      completion('{"intent":"listing"}'),
    ]);
    await make(fetchFn).callJson(chain, call);
    expect(requests[0]?.body.max_completion_tokens).toBeUndefined();
    // Groq's free tier counts the answer limit against its 8,000 tokens a
    // minute, so the limit is lowered to what is left after the question.
    expect(requests[1]?.body).toMatchObject({ reasoning_effort: 'low' });
    expect(requests[1]?.body.max_completion_tokens).toBeGreaterThan(7_000);
    expect(requests[1]?.body.max_completion_tokens).toBeLessThan(8_000);
    expect(requests[2]?.body.max_completion_tokens).toBe(16384);
    expect(requests[2]?.body.reasoning_effort).toBeUndefined();
  });

  it('takes a per-call output limit', async () => {
    const { fetchFn, requests } = fakeFetch([completion('{"intent":"listing"}')]);
    await make(fetchFn).callJson(parseModelList('groq:openai/gpt-oss-120b'), {
      ...call,
      maxOutputTokens: 2000,
    });
    expect(requests[0]?.body.max_completion_tokens).toBe(2000);
  });
});
