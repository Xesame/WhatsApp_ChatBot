import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CASH_DISCOUNT_TYPES,
  CATEGORIES,
  CURRENCIES,
  FINISHING_SPECS,
  INSTALLMENT_FREQUENCIES,
  MAINTENANCE_CURRENCIES,
  UNIT_TYPES,
} from '@reb/schema/enums';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { api, type Entity, type EntityKind, type UnitView } from '../api.ts';
import {
  Badge,
  Button,
  Card,
  ErrorNote,
  formatDate,
  formatMoney,
  Input,
  Label,
  Loading,
  Note,
  PageTitle,
  Select,
} from '../ui.tsx';
import {
  afterReview,
  lookupOffer,
  rememberedSpellings,
  siblingsChoice,
  siblingsLabel,
  siblingsMessage,
  unitStateLabel,
} from './learning.ts';
import { planToRow, plansChanged, rowsToPlans, type PlanRow } from './plans.ts';
import { LearnControls, useEntities } from './ReviewLearning.tsx';
import { ReviewPlans } from './ReviewPlans.tsx';

/**
 * Side-by-side review: the original message (and its flyer or PDF) on the
 * left, the extracted unit on the right. Every change is kept as a
 * correction, and corrections become accuracy test cases
 * (`pnpm eval:from-review`).
 */

type Kind =
  | 'text'
  | 'int'
  | 'number'
  | 'money'
  | 'bool'
  | { options: readonly string[] }
  | { entity: EntityKind };
interface FieldDef {
  key: string;
  label: string;
  kind: Kind;
}

const SECTIONS: { title: string; fields: FieldDef[] }[] = [
  {
    title: 'Where',
    fields: [
      { key: 'projectId', label: 'Project', kind: { entity: 'project' } },
      { key: 'developerId', label: 'Developer', kind: { entity: 'developer' } },
      { key: 'cityId', label: 'City / area', kind: { entity: 'city' } },
    ],
  },
  {
    title: 'Unit',
    fields: [
      { key: 'category', label: 'Category', kind: { options: CATEGORIES } },
      { key: 'unitType', label: 'Unit type', kind: { options: UNIT_TYPES } },
      { key: 'bedrooms', label: 'Bedrooms', kind: 'int' },
      { key: 'bathrooms', label: 'Bathrooms', kind: 'int' },
      { key: 'unitCode', label: 'Unit code', kind: 'text' },
      { key: 'floor', label: 'Floor', kind: 'text' },
      { key: 'building', label: 'Building', kind: 'text' },
      { key: 'finishingSpecs', label: 'Finishing', kind: { options: FINISHING_SPECS } },
    ],
  },
  {
    title: 'Size (m²)',
    fields: [
      { key: 'minArea', label: 'Area from', kind: 'number' },
      { key: 'maxArea', label: 'Area to', kind: 'number' },
      { key: 'landArea', label: 'Land', kind: 'number' },
      { key: 'gardenArea', label: 'Garden', kind: 'number' },
      { key: 'outdoorArea', label: 'Roof / terrace', kind: 'number' },
    ],
  },
  {
    title: 'Price and delivery',
    fields: [
      { key: 'priceCurrency', label: 'Currency', kind: { options: CURRENCIES } },
      { key: 'minPrice', label: 'Price from', kind: 'money' },
      { key: 'maxPrice', label: 'Price to', kind: 'money' },
      { key: 'deliveryYear', label: 'Delivery year', kind: 'int' },
      { key: 'readyToMove', label: 'Ready to move', kind: 'bool' },
    ],
  },
  {
    title: 'Payment plan',
    fields: [
      { key: 'downPayment', label: 'Down payment %', kind: 'number' },
      { key: 'downPaymentAmount', label: 'Down payment amount', kind: 'money' },
      { key: 'installmentYears', label: 'Installment years', kind: 'number' },
      { key: 'installmentsCount', label: 'Number of installments', kind: 'int' },
      { key: 'installmentFrequency', label: 'Paid', kind: { options: INSTALLMENT_FREQUENCIES } },
      { key: 'maintenance', label: 'Maintenance', kind: 'number' },
      {
        key: 'maintenanceCurrency',
        label: 'Maintenance in',
        kind: { options: MAINTENANCE_CURRENCIES },
      },
      { key: 'cashDiscount', label: 'Cash discount', kind: 'number' },
      { key: 'cashDiscountType', label: 'Discount type', kind: { options: CASH_DISCOUNT_TYPES } },
      { key: 'cashDiscountCurrency', label: 'Discount currency', kind: { options: CURRENCIES } },
    ],
  },
  { title: 'Notes', fields: [{ key: 'notes', label: 'Notes', kind: 'text' }] },
];
const FIELDS = SECTIONS.flatMap((s) => s.fields);

/** Stored value → text in the form (money: piastres → pounds). */
function toInput(kind: Kind, value: unknown): string {
  if (value === null || value === undefined) return '';
  if (kind === 'money') return String((value as number) / 100);
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

/** Text in the form → stored value; throws on a value that isn't a number. */
function fromInput(def: FieldDef, text: string): unknown {
  const t = text.trim();
  if (def.kind === 'bool') return t === 'true';
  if (t === '') return def.key === 'priceCurrency' ? 'EGP' : null;
  if (def.kind === 'text' || (typeof def.kind === 'object' && 'options' in def.kind)) return t;
  const n = Number(t.replace(/,/g, ''));
  if (!Number.isFinite(n)) throw new Error(`${def.label}: "${text}" is not a number`);
  if (def.kind === 'money') return Math.round(n * 100);
  return n;
}

export function Review() {
  const queryClient = useQueryClient();
  const [afterId, setAfterId] = useState<number | undefined>(undefined);
  // `/review?unit=123` opens that one unit (linked from Places & names).
  const [params, setParams] = useSearchParams();
  const wanted = Number(params.get('unit')) || undefined;
  // The short "Approved ✓" message lives here, not in the unit, because the
  // unit on screen changes as soon as a decision is saved. It remembers which
  // page (`?unit=` value) it belongs to, so browser back/forward never shows it
  // on the wrong page.
  // `siblings`: "Updated 24 other listings from this message", when the save
  // also gave other listings of the message their names.
  const [noticeState, setNotice] = useState<{
    text: string;
    siblings: string | null;
    unit: number | undefined;
  } | null>(null);
  const shown = noticeState && noticeState.unit === wanted ? noticeState : null;
  const notice = shown?.text ?? null;
  const queue = useQuery({
    queryKey: ['review', afterId, wanted],
    queryFn: async () => {
      if (wanted) {
        const unit = await api<UnitView>(`/api/admin/units/${wanted}`);
        return { items: [unit], remaining: unit.unit.needsReview ? 1 : 0 };
      }
      return api<{ items: UnitView[]; remaining: number }>(
        `/api/admin/review?limit=1${afterId ? `&afterId=${afterId}` : ''}`,
      );
    },
  });
  const item = queue.data?.items[0];

  return (
    <>
      <PageTitle
        title="Review"
        subtitle={
          queue.data && !wanted
            ? `${queue.data.remaining} ${queue.data.remaining === 1 ? 'listing' : 'listings'} waiting, oldest first`
            : undefined
        }
        actions={
          <div className="flex gap-2">
            {wanted && (
              <Button
                variant="secondary"
                onClick={() => {
                  setNotice(null);
                  setParams({});
                }}
              >
                Back to the queue
              </Button>
            )}
            {!wanted && afterId !== undefined && (
              <Button
                variant="secondary"
                onClick={() => {
                  setNotice(null);
                  setAfterId(undefined);
                }}
              >
                Back to first
              </Button>
            )}
          </div>
        }
      />
      {notice && (
        <Note tone="success" className="mb-4">
          {notice}
        </Note>
      )}
      {shown?.siblings && (
        <Note tone="success" className="mb-4">
          {shown.siblings}
        </Note>
      )}
      {queue.isPending && <Loading />}
      <ErrorNote error={queue.error} />
      {queue.data && !item && (
        <Card>
          <p className="text-sm">
            {afterId ? 'No more units after this one.' : 'Nothing to review. 🎉'}
          </p>
        </Card>
      )}
      {item && (
        <ReviewItem
          key={item.unit.id}
          view={item}
          onSkip={
            wanted
              ? undefined
              : () => {
                  setNotice(null);
                  setAfterId(item.unit.id);
                }
          }
          onStart={() => setNotice(null)}
          onDone={(action, siblings) => {
            const next = afterReview(action, Boolean(wanted));
            setNotice({
              text: next.message,
              siblings: siblingsMessage(siblings),
              unit: next.backToQueue ? undefined : wanted,
            });
            if (next.backToQueue) setParams({});
            // The save may have re-checked other waiting units (fresh queue) and
            // learned a spelling (fresh name lists, so it isn't offered again).
            void queryClient.invalidateQueries({ queryKey: ['review'] });
            void queryClient.invalidateQueries({ queryKey: ['stats'] });
            void queryClient.invalidateQueries({ queryKey: ['entities'] });
          }}
        />
      )}
    </>
  );
}

function ReviewItem({
  view,
  onSkip,
  onStart,
  onDone,
}: {
  view: UnitView;
  /** Moves on to the next unit without deciding (not offered when one unit was opened by link). */
  onSkip?: () => void;
  onStart: () => void;
  /** `siblings`: how many other listings from the message the save changed too. */
  onDone: (action: 'save' | 'approve' | 'reject' | 'delete', siblings?: number) => void;
}) {
  const { unit } = view;
  const initial = useMemo(
    () => Object.fromEntries(FIELDS.map((f) => [f.key, toInput(f.kind, unit[f.key])])),
    [unit],
  );
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [formError, setFormError] = useState<string | null>(null);
  useEffect(() => setValues(initial), [initial]);
  // The payment-plans table, edited beside the fields.
  const initialPlans = useMemo(() => view.plans.map(planToRow), [view.plans]);
  const [planRows, setPlanRows] = useState<PlanRow[]>(initialPlans);
  useEffect(() => setPlanRows(initialPlans), [initialPlans]);
  const plansEdited = plansChanged(initialPlans, planRows);
  // The sticky action bar must not hide an input the browser scrolls into view.
  useEffect(() => {
    const root = document.documentElement;
    root.style.scrollPaddingBottom = '8rem';
    return () => {
      root.style.scrollPaddingBottom = '';
    };
  }, []);

  // Spellings offered for remembering are ticked unless the person unticks them.
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const toggle = (key: string) =>
    setUnticked((old) => {
      const next = new Set(old);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const lists = {
    project: useEntities('project').data,
    developer: useEntities('developer').data,
    city: useEntities('city').data,
  };
  /** The id (as text) of the developer / area the web search named, when we already have it. */
  const known = (kind: 'developer' | 'city') => {
    const offer = lookupOffer(view.learning.lookup?.[kind] ?? null, lists[kind]);
    return offer?.kind === 'use' ? String(offer.id) : '';
  };
  // The other listings from this message: their names follow this one's
  // unless unticked; approving them too is opt-in.
  const siblingCount = view.siblings.count;
  const [applySiblings, setApplySiblings] = useState(true);
  const [approveSiblings, setApproveSiblings] = useState(false);

  /** The ticked spellings to send along with the save. */
  const remembered = () =>
    rememberedSpellings({ values, initial, lists, written: view.learning.written, unticked });

  const review = useMutation({
    mutationFn: (action: 'save' | 'approve' | 'reject') => {
      const changes: Record<string, unknown> = {};
      for (const def of FIELDS) {
        if (values[def.key] !== initial[def.key])
          changes[def.key] = fromInput(def, values[def.key] ?? '');
      }
      const remember = remembered();
      // Plans are sent only when the table was touched.
      const paymentPlans = plansEdited ? rowsToPlans(planRows) : undefined;
      const siblings = siblingsChoice(
        { count: siblingCount, apply: applySiblings, approve: approveSiblings },
        action,
      );
      return api<{ siblings?: number }>(`/api/admin/units/${unit.id}/review`, {
        method: 'POST',
        body: {
          action,
          changes,
          ...(paymentPlans ? { paymentPlans } : {}),
          ...(remember.length > 0 ? { remember } : {}),
          ...(siblings ? { siblings } : {}),
        },
      });
    },
    onSuccess: (data, action) => onDone(action, data.siblings),
    onError: (e) => setFormError(e instanceof Error ? e.message : String(e)),
  });
  // "Delete": the listing goes for good (unlike "Not a listing", which hides it).
  const remove = useMutation({
    mutationFn: () => api('/api/admin/units/delete', { method: 'POST', body: { ids: [unit.id] } }),
    onSuccess: () => onDone('delete'),
    onError: (e) => setFormError(e instanceof Error ? e.message : String(e)),
  });
  const run = (action: 'save' | 'approve' | 'reject') => {
    onStart(); // the previous "Approved ✓" must not sit beside a new result or error
    setFormError(null);
    try {
      review.mutate(action);
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e));
    }
  };
  const changed =
    FIELDS.filter((f) => values[f.key] !== initial[f.key]).length + (plansEdited ? 1 : 0);

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]">
      <div className="space-y-4">
        {view.sources.map((s) => (
          <Card
            key={`${s.messageId}-${s.role}`}
            title={<span dir="auto">{s.groupName ?? 'Group'}</span>}
            actions={
              <span className="flex items-center gap-2 text-xs text-muted">
                <Badge tone={s.role === 'listing' ? 'outline' : 'warn'}>
                  {s.role.replace('_', ' ')}
                </Badge>
                {formatDate(s.sentAt)}
              </span>
            }
          >
            {s.media && <MediaPreview media={s.media} />}
            {s.text ? (
              <MessageText text={s.text} />
            ) : (
              !s.media && <p className="text-sm italic text-muted">No text</p>
            )}
          </Card>
        ))}
        {view.prices.length > 0 && (
          <Card title="Price history">
            <ul className="space-y-1 text-sm">
              {view.prices.map((p) => (
                <li key={p.id} className="flex justify-between gap-2">
                  <span className="text-muted">{formatDate(p.observedAt)}</span>
                  <span className="figure">
                    {formatMoney(p.minPrice, p.priceCurrency)}
                    {p.maxPrice !== p.minPrice && ` – ${formatMoney(p.maxPrice, p.priceCurrency)}`}
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </div>

      <Card
        className="min-w-0"
        title={`Unit #${unit.id}`}
        actions={
          <span className="flex items-center gap-2">
            <Badge
              tone={unit.confidence >= 0.8 ? 'outline' : unit.confidence >= 0.5 ? 'warn' : 'danger'}
            >
              confidence {Math.round(unit.confidence * 100)}%
            </Badge>
            <Badge>{unit.status}</Badge>
            {unitStateLabel(unit) && <Badge tone="warn">{unitStateLabel(unit)}</Badge>}
          </span>
        }
      >
        {unit.reviewReasons.length > 0 && (
          <ul className="mb-4 list-disc space-y-1 rounded-control bg-warn py-2.5 ps-8 pe-3 text-sm font-medium text-warn-ink">
            {unit.reviewReasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        )}
        <div className="space-y-4">
          {SECTIONS.map((section) => (
            <fieldset key={section.title}>
              <legend className="mb-2 text-sm font-bold text-graphite">{section.title}</legend>
              <div className="grid grid-cols-2 gap-3 xl:grid-cols-3">
                {section.fields.map((def) => (
                  <Field
                    key={def.key}
                    def={def}
                    value={values[def.key] ?? ''}
                    changed={values[def.key] !== initial[def.key]}
                    onChange={(v) => setValues((old) => ({ ...old, [def.key]: v }))}
                    below={
                      typeof def.kind === 'object' && 'entity' in def.kind ? (
                        <LearnControls
                          kind={def.kind.entity}
                          view={view}
                          value={values[def.key] ?? ''}
                          loadedValue={initial[def.key] ?? ''}
                          entities={lists[def.kind.entity]}
                          unticked={unticked}
                          onToggle={toggle}
                          onPick={(id) => setValues((old) => ({ ...old, [def.key]: String(id) }))}
                          onPickOther={(kind, id) =>
                            setValues((old) => ({
                              ...old,
                              [kind === 'developer' ? 'developerId' : 'cityId']: String(id),
                            }))
                          }
                          defaults={{
                            // An empty developer / area starts as the one the search named, if we know it.
                            developerId: values.developerId || known('developer'),
                            cityId: values.cityId || known('city'),
                          }}
                        />
                      ) : undefined
                    }
                  />
                ))}
              </div>
            </fieldset>
          ))}
        </div>
        <div className="mt-4">
          <ReviewPlans
            rows={planRows}
            initial={initialPlans}
            currency={unit.priceCurrency === 'USD' ? 'USD' : 'EGP'}
            onChange={setPlanRows}
          />
        </div>
        <p className="mt-3 text-xs text-muted">
          Prices and amounts in whole pounds or dollars. Empty means “not stated”.
        </p>
        {/* Sticky: Approve is always in reach while scrolling a long form. */}
        <div className="sticky bottom-0 -mx-5 -mb-5 mt-4 space-y-2 rounded-b-card border-t border-line bg-paper px-5 py-3">
          <ErrorNote error={formError} />
          {siblingCount > 0 && (
            <div className="space-y-1 text-sm">
              <label className="flex items-start gap-1.5 text-muted">
                <input
                  type="checkbox"
                  className="mt-0.5 accent-graphite"
                  checked={applySiblings}
                  onChange={() => setApplySiblings(!applySiblings)}
                />
                <span>
                  {siblingsLabel(siblingCount)}
                  {/* Save passes on only the names changed here; Approve confirms all of them. */}
                  <span className="block text-xs">
                    With Save only, just the names you changed are passed on.
                  </span>
                </span>
              </label>
              <label
                className={`flex items-start gap-1.5 text-muted ${applySiblings ? '' : 'opacity-50'}`}
              >
                <input
                  type="checkbox"
                  className="mt-0.5 accent-graphite"
                  disabled={!applySiblings}
                  checked={approveSiblings}
                  onChange={() => setApproveSiblings(!approveSiblings)}
                />
                <span>Approve them too</span>
              </label>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <Button
              size="lg"
              className="w-full sm:w-auto"
              disabled={review.isPending}
              onClick={() => run('approve')}
            >
              {changed > 0 ? `Save ${changed} change(s) and approve` : 'Approve'}
            </Button>
            <Button
              variant="secondary"
              disabled={review.isPending || changed === 0}
              onClick={() => run('save')}
            >
              Save only
            </Button>
            <Button
              variant="quiet"
              disabled={changed === 0}
              onClick={() => {
                setValues(initial);
                setPlanRows(initialPlans);
              }}
            >
              Undo changes
            </Button>
            {onSkip && (
              <Button variant="quiet" disabled={review.isPending} onClick={onSkip}>
                Skip
              </Button>
            )}
            <Button
              variant="dangerQuiet"
              className="ms-auto"
              disabled={review.isPending}
              onClick={() => run('reject')}
            >
              Not a listing
            </Button>
            <Button
              variant="dangerQuiet"
              disabled={review.isPending || remove.isPending}
              onClick={() => {
                if (
                  window.confirm(
                    'Delete this listing? Its price history and payment plans go too. This cannot be undone.',
                  )
                ) {
                  onStart();
                  setFormError(null);
                  remove.mutate();
                }
              }}
            >
              Delete
            </Button>
          </div>
        </div>
      </Card>
    </div>
  );
}

/**
 * The original message. On phones a long one (a 60-line price list) shows
 * about 8 lines with a toggle, so the fields are not pushed far down.
 */
function MessageText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 400 || text.split(String.fromCharCode(10)).length > 8;
  return (
    <div>
      <p
        dir="auto"
        className={`whitespace-pre-wrap text-sm leading-relaxed ${long && !open ? 'line-clamp-8 lg:line-clamp-none' : ''}`}
      >
        {text}
      </p>
      {long && (
        <Button
          variant="quiet"
          size="sm"
          className="mt-1 lg:hidden"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? 'Show less' : 'Show full message'}
        </Button>
      )}
    </div>
  );
}

function MediaPreview({ media }: { media: NonNullable<UnitView['sources'][number]['media']> }) {
  const url = `/api/admin/media/${media.id}`;
  return (
    <div className="mb-3 space-y-2">
      {media.status !== 'downloaded' ? (
        <p className="text-sm text-muted">File not available ({media.status}).</p>
      ) : media.kind === 'image' ? (
        <a href={url} target="_blank" rel="noreferrer">
          <img
            src={url}
            alt="Flyer from the message"
            className="max-h-[32rem] w-full rounded-control border border-line object-contain"
          />
        </a>
      ) : (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="text-sm font-bold text-graphite underline"
        >
          Open the {media.mimeType?.includes('pdf') ? 'PDF' : 'file'}
        </a>
      )}
      {media.derivedText && (
        <details className="text-sm">
          <summary className="cursor-pointer text-muted">
            Text read from the file ({media.derivedMethod ?? 'unknown method'})
          </summary>
          <pre
            dir="auto"
            className="mt-2 max-h-80 overflow-auto rounded-control bg-bone p-2 text-xs whitespace-pre-wrap"
          >
            {media.derivedText}
          </pre>
        </details>
      )}
    </div>
  );
}

function Field({
  def,
  value,
  changed,
  onChange,
  below,
}: {
  def: FieldDef;
  value: string;
  changed: boolean;
  onChange: (v: string) => void;
  below?: ReactNode;
}) {
  const ring = changed ? 'border-graphite ring-2 ring-graphite/20' : '';
  const wide = def.key === 'notes' || def.key === 'projectId' ? 'col-span-2 xl:col-span-3' : '';
  let control;
  if (def.kind === 'bool') {
    control = (
      <Select className={ring} value={value || 'false'} onChange={(e) => onChange(e.target.value)}>
        <option value="false">No</option>
        <option value="true">Yes</option>
      </Select>
    );
  } else if (typeof def.kind === 'object' && 'options' in def.kind) {
    control = (
      <Select className={ring} value={value} onChange={(e) => onChange(e.target.value)}>
        {def.key !== 'priceCurrency' && <option value="">—</option>}
        {def.kind.options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </Select>
    );
  } else if (typeof def.kind === 'object') {
    control = (
      <EntitySelect kind={def.kind.entity} className={ring} value={value} onChange={onChange} />
    );
  } else {
    control = (
      <Input
        className={ring}
        dir="auto"
        inputMode={def.kind === 'text' ? 'text' : 'decimal'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <div className={wide}>
      <Label text={def.label}>{control}</Label>
      {below}
    </div>
  );
}

function EntitySelect({
  kind,
  value,
  onChange,
  className,
}: {
  kind: EntityKind;
  value: string;
  onChange: (v: string) => void;
  className: string;
}) {
  const list = useQuery({
    queryKey: ['entities', kind, ''],
    queryFn: () => api<Entity[]>(`/api/admin/entities/${kind}`),
    staleTime: 60_000,
  });
  return (
    <Select className={className} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">— unknown —</option>
      {list.data?.map((e) => (
        <option key={e.id} value={e.id}>
          {e.nameEn} – {e.nameAr}
        </option>
      ))}
    </Select>
  );
}
