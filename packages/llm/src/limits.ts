import type { ChatMessage } from './client.ts';
import type { ModelRef } from './models.ts';

/**
 * What one model can take, so requests are sized to fit before they are
 * sent instead of being refused by the provider.
 *
 * The numbers are the providers' FREE-TIER limits as we understand them on
 * 2 December 2026. They are best guesses (marked GUESS) until checked
 * against each provider's console: Groq shows its limits at
 * console.groq.com/settings/limits, Google at aistudio.google.com (Rate
 * limits). Change them here when a plan changes.
 */
export interface ModelLimits {
  /**
   * Tokens per minute the provider allows this model (question + answer
   * together), or null when the limit is so large that one request never
   * gets near it. Only limited models are paced by tokens.
   */
  tokensPerMinute: number | null;
  /** The longest answer the model can give, in tokens. */
  maxOutputTokens: number;
  /** Whether the model can read images (flyers, scanned PDF pages). */
  readsImages: boolean;
}

const GEMINI: ModelLimits = {
  // GUESS: free tier is about 250,000 tokens a minute; far above any one request.
  tokensPerMinute: null,
  maxOutputTokens: 65_536,
  readsImages: true,
};

/** Per model ("provider:model"), checked before the per-provider default. */
const BY_MODEL: Record<string, ModelLimits> = {
  // GUESS: Groq's free tier for gpt-oss-120b: 8,000 tokens a minute, 30
  // requests a minute, 200,000 tokens a day. Groq counts the answer limit we
  // send (max_completion_tokens) against the 8,000 before it answers, so a
  // request asking for a 16,384-token answer is refused outright.
  'groq:openai/gpt-oss-120b': {
    tokensPerMinute: 8_000,
    maxOutputTokens: 32_768,
    readsImages: false,
  },
  'groq:openai/gpt-oss-20b': {
    tokensPerMinute: 8_000,
    maxOutputTokens: 32_768,
    readsImages: false,
  },
};

const BY_PROVIDER: Record<ModelRef['provider'], ModelLimits> = {
  gemini: GEMINI,
  // GUESS: the smallest free limit among Groq's text models, for models not listed above.
  groq: { tokensPerMinute: 6_000, maxOutputTokens: 8_192, readsImages: false },
  // GUESS: OpenRouter's free router picks a model for us; we cannot know its
  // limits, so no pacing and no images.
  openrouter: { tokensPerMinute: null, maxOutputTokens: 16_384, readsImages: false },
  // Paid; generous limits.
  cerebras: { tokensPerMinute: null, maxOutputTokens: 16_384, readsImages: false },
};

export function limitsFor(ref: ModelRef): ModelLimits {
  return BY_MODEL[`${ref.provider}:${ref.model}`] ?? BY_PROVIDER[ref.provider];
}

const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u0870-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/g;

/**
 * A rough, deliberately generous count of the tokens in a text. No
 * tokenizer is needed: we only have to stay safely under a limit. GUESS:
 * Arabic takes about one token per 2 characters, other text one per 3.5;
 * 10% is added on top.
 */
export function estimateTokens(text: string): number {
  const arabic = text.match(ARABIC)?.length ?? 0;
  const other = text.length - arabic;
  return Math.ceil((arabic / 2 + other / 3.5) * 1.1);
}

/** GUESS: what one image costs in tokens (Gemini counts 258 per tile). */
const IMAGE_TOKENS = 1_500;

/** Estimated tokens of a whole request: messages, plus the JSON schema when one is sent. */
export function estimateRequestTokens(
  messages: ChatMessage[],
  responseFormat?: Record<string, unknown>,
): number {
  let total = responseFormat ? estimateTokens(JSON.stringify(responseFormat)) : 0;
  for (const message of messages) {
    total += 4;
    if (typeof message.content === 'string') total += estimateTokens(message.content);
    else
      for (const part of message.content)
        total += part.type === 'text' ? estimateTokens(part.text) : IMAGE_TOKENS;
  }
  return total;
}

/** True when a request includes an image. */
export const hasImages = (messages: ChatMessage[]) =>
  messages.some((m) => typeof m.content !== 'string' && m.content.some((p) => p.type !== 'text'));
