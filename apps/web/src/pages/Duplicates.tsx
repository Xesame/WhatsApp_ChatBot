import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, type DuplicatePair, type DuplicateSide, type Duplicates } from '../api.ts';
import {
  Badge,
  Button,
  buttonClass,
  Card,
  ErrorNote,
  formatDate,
  Loading,
  Note,
  PageTitle,
} from '../ui.tsx';
import { mergeLabel, placeText, priceText, recentLine, sizeText } from './duplicates.ts';

/**
 * Possible duplicates: pairs the daily sweep was not sure about. Sure ones
 * it merges by itself, listed at the bottom so Hassan can see what it did.
 */
export function DuplicatesPage() {
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ['duplicates'],
    queryFn: () => api<Duplicates>('/api/admin/duplicates?limit=30'),
  });
  const [done, setDone] = useState<string | null>(null);
  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['duplicates'] });
    await queryClient.invalidateQueries({ queryKey: ['stats'] });
  };
  const merge = useMutation({
    mutationFn: (input: { id: number; keepId: number }) =>
      api<{ keepId: number; dropId: number }>(`/api/admin/duplicates/${input.id}/merge`, {
        method: 'POST',
        body: { keepId: input.keepId },
      }),
    onSuccess: async (result) => {
      setDone(`Merged: unit ${result.dropId} is now part of unit ${result.keepId}.`);
      await refresh();
    },
  });
  const dismiss = useMutation({
    mutationFn: (id: number) =>
      api(`/api/admin/duplicates/${id}/dismiss`, { method: 'POST', body: {} }),
    onSuccess: async () => {
      setDone('Marked as not duplicates. This pair will not be listed again.');
      await refresh();
    },
  });
  const busy = merge.isPending || dismiss.isPending;

  return (
    <>
      <PageTitle
        title="Possible duplicates"
        subtitle="Every night the bot compares all listings. Ones it is sure are the same it merges by itself; these pairs it is not sure about. Merge keeps one unit with the history of both."
      />
      <div className="space-y-4">
        {done && <Note tone="success">{done}</Note>}
        <ErrorNote error={list.error ?? merge.error ?? dismiss.error} />
        {list.isPending && <Loading />}
        {list.data?.items.length === 0 && (
          <Card>
            <p className="text-sm text-muted">
              No possible duplicates waiting. Nothing to do here.
            </p>
          </Card>
        )}
        {list.data && list.data.total > list.data.items.length && (
          <p className="text-sm text-muted">
            Showing {list.data.items.length} of {list.data.total}. Decide these to see more.
          </p>
        )}
        {list.data?.items.map((pair) => (
          <PairCard
            key={pair.id}
            pair={pair}
            busy={busy}
            onMerge={(keepId) => merge.mutate({ id: pair.id, keepId })}
            onDismiss={() => dismiss.mutate(pair.id)}
          />
        ))}
        <Card title="Merged automatically in the last 7 days">
          {list.data?.recent.length === 0 && (
            <p className="text-sm text-muted">Nothing merged automatically this week.</p>
          )}
          <ul className="space-y-1.5 text-sm">
            {list.data?.recent.map((m) => (
              <li key={`${m.keepId}-${m.dropId}`} className="flex flex-wrap gap-x-3">
                <Link to={`/review?unit=${m.keepId}`} className="font-bold underline">
                  {recentLine(m)}
                </Link>
                <span className="text-muted">{formatDate(m.mergedAt)}</span>
              </li>
            ))}
          </ul>
        </Card>
      </div>
    </>
  );
}

function PairCard({
  pair,
  busy,
  onMerge,
  onDismiss,
}: {
  pair: DuplicatePair;
  busy: boolean;
  onMerge: (keepId: number) => void;
  onDismiss: () => void;
}) {
  const [keepId, setKeepId] = useState(pair.suggestedKeepId);
  const [a, b] = pair.units;
  const drop = keepId === a.id ? b.id : a.id;
  return (
    <Card title={pair.reason}>
      <div className="grid gap-4 md:grid-cols-2">
        {[a, b].map((side) => (
          <Side
            key={side.id}
            side={side}
            kept={side.id === keepId}
            suggested={side.id === pair.suggestedKeepId}
            onKeep={() => setKeepId(side.id)}
            pairId={pair.id}
          />
        ))}
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <Button disabled={busy} onClick={() => onMerge(keepId)}>
          {mergeLabel(keepId, drop)}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={onDismiss}>
          Not duplicates
        </Button>
        <span className="text-xs text-muted">Found {formatDate(pair.foundAt)}</span>
      </div>
    </Card>
  );
}

function Side({
  side,
  kept,
  suggested,
  onKeep,
  pairId,
}: {
  side: DuplicateSide;
  kept: boolean;
  suggested: boolean;
  onKeep: () => void;
  pairId: number;
}) {
  const rows: [string, string][] = [
    ['Project', side.project ?? '—'],
    ['Developer', side.developer ?? '—'],
    [
      'Type',
      [side.unitType, side.bedrooms !== null ? `${side.bedrooms} bed` : null]
        .filter(Boolean)
        .join(', ') || '—',
    ],
    ['Size', sizeText(side)],
    ['Price', priceText(side)],
    ['Floor and building', placeText(side)],
    ['Unit code', side.unitCode ?? '—'],
    ['First posted', formatDate(side.firstSeenAt)],
    ['Last posted', formatDate(side.lastSeenAt)],
    ['Groups', side.groups.join(', ') || '—'],
  ];
  return (
    <div className="rounded-control border border-line p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-sm font-bold">
          <input type="radio" name={`keep-${pairId}`} checked={kept} onChange={onKeep} />
          Keep unit {side.id}
        </label>
        <div className="flex flex-wrap gap-1.5">
          {side.approved && <Badge tone="lime">Approved</Badge>}
          {side.needsReview && <Badge tone="warn">Waiting for review</Badge>}
          {suggested && <Badge tone="outline">Suggested to keep</Badge>}
        </div>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted">{label}</dt>
            <dd className="break-words">{value}</dd>
          </div>
        ))}
      </dl>
      <Link to={`/review?unit=${side.id}`} className={`${buttonClass('secondary', 'sm')} mt-3`}>
        Open unit {side.id}
      </Link>
    </div>
  );
}
