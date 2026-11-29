import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { api, type EnglishSuggestion, type EntityKind } from '../api.ts';
import { lookupLabel, lookupSourceLinks } from './learning.ts';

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

/**
 * The saved suggestion for an Arabic name. With `ask`, also queues a web
 * search for it (once per name: the server skips names it already has an
 * answer for or is already searching) and checks again every 10 seconds
 * until an answer arrives.
 */
export function useEnglishSuggestion(kind: EntityKind, arabicName: string, ask: boolean) {
  const name = arabicName.trim();
  const queue = useMutation({
    mutationFn: () =>
      api('/api/admin/english-names/search', { method: 'POST', body: { kind, name } }),
  });
  const { mutate } = queue;
  useEffect(() => {
    if (ask && name) mutate();
  }, [ask, name, kind, mutate]);
  const answer = useQuery({
    queryKey: ['english-suggestion', kind, name],
    queryFn: () =>
      api<{ suggestion: EnglishSuggestion | null }>(
        `/api/admin/english-names/suggestion?kind=${kind}&name=${encodeURIComponent(name)}`,
      ),
    enabled: ask && name !== '',
    refetchInterval: (query) => (query.state.data?.suggestion ? false : 10_000),
  });
  return answer.data?.suggestion ?? null;
}
