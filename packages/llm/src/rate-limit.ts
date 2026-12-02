/**
 * Keeps each model under its requests-per-minute limit (Cerebras' free tier
 * allows about 5 per minute per model). Callers wait for a free slot instead
 * of being rejected, so jobs slow down rather than fail.
 */
export class RateLimiter {
  private readonly calls = new Map<string, number[]>();
  private readonly perMinute: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    perMinute: number,
    clock: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
  ) {
    this.perMinute = perMinute;
    this.now = clock.now ?? Date.now;
    this.sleep = clock.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async acquire(key: string): Promise<void> {
    for (;;) {
      const now = this.now();
      const recent = (this.calls.get(key) ?? []).filter((t) => now - t < 60_000);
      if (recent.length < this.perMinute) {
        recent.push(now);
        this.calls.set(key, recent);
        return;
      }
      this.calls.set(key, recent);
      await this.sleep(60_000 - (now - (recent[0] ?? now)) + 50);
    }
  }
}

/** Tokens booked for one request, to be corrected once the answer says how many it used. */
export interface TokenBooking {
  key: string;
  at: number;
  tokens: number;
}

/**
 * Keeps a model under its tokens-per-minute limit (Groq's free tier allows
 * about 8,000 a minute for gpt-oss-120b). Before a request is sent, its
 * estimated size (question plus the longest answer allowed) is booked; a
 * request that would go over the limit waits until older bookings are more
 * than a minute old. When the answer comes back, the booking is corrected
 * to the tokens really used.
 */
export class TokenBudget {
  private readonly booked = new Map<string, TokenBooking[]>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(clock: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
    this.now = clock.now ?? Date.now;
    this.sleep = clock.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** Waits until `tokens` fit in the last minute's budget, then books them. */
  async book(key: string, tokens: number, perMinute: number): Promise<TokenBooking> {
    for (;;) {
      const now = this.now();
      const recent = (this.booked.get(key) ?? []).filter((b) => now - b.at < 60_000);
      this.booked.set(key, recent);
      const used = recent.reduce((sum, b) => sum + b.tokens, 0);
      // A request bigger than the whole budget goes when the minute is empty
      // (the caller refuses those before booking; this only avoids waiting forever).
      if (used + tokens <= perMinute || recent.length === 0) {
        const booking = { key, at: now, tokens };
        recent.push(booking);
        return booking;
      }
      // Wait until enough of the oldest bookings have aged out.
      let freed = used + tokens - perMinute;
      let until = now;
      for (const b of recent) {
        freed -= b.tokens;
        until = b.at + 60_000;
        if (freed <= 0) break;
      }
      await this.sleep(Math.max(until - now, 0) + 50);
    }
  }

  /** Corrects a booking to the tokens the request really used. */
  settle(booking: TokenBooking, tokens: number): void {
    booking.tokens = tokens;
  }
}
