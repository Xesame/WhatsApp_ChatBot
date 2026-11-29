import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { hasArabic } from '@reb/schema';
import { api, type EnglishSuggestion, type EntityKind } from '../api.ts';
import { Button } from '../ui.tsx';
import { lookupLabel, lookupSourceLinks, shouldKeepPolling } from './learning.ts';

/**
 * What the web search found as the official English name, in the words and
 * style of Review's lookup hint: who searched, the answer, links to the
 * pages it used. `children` is the button that uses the answer.
 */
export function SuggestionNote({
  suggestion,
  children,
}: {
  suggestion: EnglishSuggestion;
  children?: React.ReactNode;
}) {
  if (!suggestion.found || !suggestion.englishName) {
    return <p className="text-xs text-muted">The web search did not find an English name.</p>;
  }
  return (
    <div className="text-xs text-muted">
      <p>{lookupLabel(suggestion.provider, suggestion.englishName)}</p>
      {suggestion.sources.length > 0 && (
        <p className="flex flex-wrap gap-x-2">
          {lookupSourceLinks(suggestion.sources).map((link) => (
            <a
              key={link.href}
              href={link.href}
              target="_blank"
              rel="noopener noreferrer"
              className="underline hover:text-ink"
            >
              {link.label}
            </a>
          ))}
        </p>
      )}
      {children}
    </div>
  );
}

/** How often to check for an answer. */
const POLL_MS = 10_000;

/**
 * The saved suggestion for an Arabic name, and a way to search for it.
 *
 * One search is queued for `openedWith` (the name the form opened with),
 * once. A name typed later is searched only when `search()` is called (the
 * "Search the web" button), never on a keystroke. Checking for the answer
 * stops once it has arrived (found or not), after 3 minutes, or when no
 * search model is set.
 */
export function useEnglishSuggestion(kind: EntityKind, name: string, openedWith: string | null) {
  const wanted = name.trim();
  const [asked, setAsked] = useState<{ name: string; at: number } | null>(null);
  const [available, setAvailable] = useState(true);
  const queue = useMutation({
    mutationFn: (arabic: string) =>
      api<{ searchAvailable: boolean }>('/api/admin/english-names/search', {
        method: 'POST',
        body: { kind, name: arabic },
      }),
    onSuccess: (result) => setAvailable(result.searchAvailable),
  });
  const { mutate } = queue;
  const search = (arabic: string) => {
    setAsked({ name: arabic, at: Date.now() });
    mutate(arabic);
  };
  // The name the form opened with is searched once, when the form opens.
  const first = openedWith?.trim() ?? '';
  useEffect(() => {
    if (first && hasArabic(first)) {
      setAsked({ name: first, at: Date.now() });
      mutate(first);
    }
  }, [first, kind, mutate]);

  const watching = asked !== null && asked.name === wanted;
  const answer = useQuery({
    queryKey: ['english-suggestion', kind, wanted],
    queryFn: async () => {
      const result = await api<{
        suggestion: EnglishSuggestion | null;
        searchAvailable: boolean;
      }>(`/api/admin/english-names/suggestion?kind=${kind}&name=${encodeURIComponent(wanted)}`);
      setAvailable(result.searchAvailable);
      return result;
    },
    enabled: watching,
    refetchInterval: (query) =>
      shouldKeepPolling({
        answered: Boolean(query.state.data?.suggestion),
        askedAt: asked?.at ?? null,
        now: Date.now(),
        searchAvailable: available,
      })
        ? POLL_MS
        : false,
  });
  const suggestion = watching ? (answer.data?.suggestion ?? null) : null;
  return {
    suggestion,
    /** True while an answer is still awaited. */
    searching:
      watching &&
      !suggestion &&
      shouldKeepPolling({
        answered: false,
        askedAt: asked.at,
        now: Date.now(),
        searchAvailable: available,
      }),
    searchAvailable: available,
    /** The name typed now has not been searched: offer the button. */
    canSearch: hasArabic(wanted) && !watching,
    search: () => search(wanted),
  };
}

/** What the "+ New" forms show under the English name box: the answer, or what is going on. */
export function SearchStatus({ hint }: { hint: ReturnType<typeof useEnglishSuggestion> }) {
  if (hint.suggestion) return <SuggestionNote suggestion={hint.suggestion} />;
  if (!hint.searchAvailable)
    return (
      <p className="text-xs text-muted">
        Web search is not set up on this server: write the English name yourself.
      </p>
    );
  return (
    <div className="text-xs text-muted">
      {hint.searching && <p>Searching the web for its English name…</p>}
      {hint.canSearch && (
        <Button type="button" variant="quiet" size="sm" onClick={hint.search}>
          Search the web
        </Button>
      )}
    </div>
  );
}
