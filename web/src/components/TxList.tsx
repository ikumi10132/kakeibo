import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { ownAmount, PAYMENT_LABELS, PAYMENT_METHODS, SKIP_MAX_MONTHS, type PaymentMethod, type Transaction } from '../../../api/src/types';
import { api, txInput } from '../api';
import type { Shared } from '../App';
import { categoryLabel, dateLabel, dayExpense, monthLabel, shiftMonth, shortYen, todayJst, yen } from '../util';
import { monthDiff } from '../../../api/src/logic';
import { callMappy, canBeAdvance, canBeSkipped, canBeSplit, canBeTrip, mappyEnabled, splitOnWaripo, type MyTrip } from '../links';
import { CategorySelect } from './CategorySelect';
import { IconPlus } from './Icons';
import { MonthNav } from './MonthNav';
import { TxRow } from './TxRow';

interface Props extends Shared {
  month: string;
  setMonth: (m: string) => void;
  txs: Transaction[] | null;
}

type View = 'list' | 'calendar';
const VIEW_KEY = 'kb.view';

function loadView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === 'calendar' ? 'calendar' : 'list';
  } catch {
    return 'list';
  }
}

export function TxList({ month, setMonth, txs, categories, edit, changed, toast, handleError }: Props) {
  const [view, setViewState] = useState<View>(loadView);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  // PC の一括操作: チェックした明細の id と、Shift で範囲選択するための最後にチェックした明細
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const lastChecked = useRef<string | null>(null);

  const q = query.trim().toLowerCase();
  // 旅行費用にした明細 (mappy) は一覧・カレンダーに出さない。下の「旅行費用にした明細」にまとめる (開くと戻せる)
  const shown = (txs ?? []).filter((t) => !t.trip);
  const tripTxs = (txs ?? []).filter((t) => t.trip);
  const filtered = shown.filter(
    (t) =>
      !q ||
      t.merchant.toLowerCase().includes(q) ||
      t.memo.toLowerCase().includes(q) ||
      categoryLabel(t.categoryId, categories).toLowerCase().includes(q),
  );
  // 一覧に見えている明細だけを選択の対象にする (検索で絞り込んだら、外れたものは選択から外す)
  const visibleIds = new Set(filtered.map((t) => t.id));
  const picked = filtered.filter((t) => checked.has(t.id));

  const clearChecked = () => {
    setChecked(new Set());
    lastChecked.current = null;
  };
  useEffect(clearChecked, [month, view]);

  // Esc で選択を解除
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && clearChecked();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toggle = (id: string, e: MouseEvent<HTMLInputElement>) => {
    const on = !checked.has(id);
    const next = new Set([...checked].filter((x) => visibleIds.has(x)));
    // Shift を押しながら: 前にチェックした明細からここまでをまとめて同じ状態にする
    const from = lastChecked.current ? filtered.findIndex((t) => t.id === lastChecked.current) : -1;
    const to = filtered.findIndex((t) => t.id === id);
    const range = e.shiftKey && from >= 0 ? filtered.slice(Math.min(from, to), Math.max(from, to) + 1).map((t) => t.id) : [id];
    for (const x of range) {
      if (on) next.add(x);
      else next.delete(x);
    }
    lastChecked.current = id;
    setChecked(next);
  };
  const toggleAll = () => (picked.length === filtered.length ? clearChecked() : setChecked(new Set(filtered.map((t) => t.id))));

  const setView = (v: View) => {
    setViewState(v);
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* 保存できなくても切り替えは動く */
    }
  };

  const changeMonth = (m: string) => {
    setSelected(null);
    setMonth(m);
  };

  const byDate = new Map<string, Transaction[]>();
  for (const t of shown) byDate.set(t.date, [...(byDate.get(t.date) ?? []), t]);

  return (
    <>
      <header className="page-head">
        <MonthNav month={month} setMonth={changeMonth} />
        <div className="head-actions pc-only">
          <button className="btn btn-primary" onClick={() => edit()}>
            <IconPlus /> 記録する
          </button>
        </div>
      </header>
      <div className="segmented" role="group" aria-label="表示の切り替え">
        {([
          ['list', 'リスト'],
          ['calendar', 'カレンダー'],
        ] as const).map(([v, label]) => (
          <button key={v} className={view === v ? 'active' : ''} aria-pressed={view === v} onClick={() => setView(v)}>
            {label}
          </button>
        ))}
      </div>

      {!txs && <p className="muted center-text">読み込み中…</p>}

      {txs && view === 'calendar' && (
        <>
          <Calendar month={month} byDate={byDate} selected={selected} onSelect={(d) => setSelected(d === selected ? null : d)} />
          {selected && (
            <DayGroup date={selected} list={byDate.get(selected) ?? []} categories={categories} edit={edit} emptyText="この日の明細はありません" />
          )}
        </>
      )}

      {txs && view === 'list' && (
        <>
          <input
            className="input"
            type="search"
            placeholder="店名・メモ・カテゴリーで検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          {filtered.length > 0 && (
            <SelectAll count={filtered.length} picked={picked.length} onToggle={toggleAll} />
          )}
          {picked.length > 0 && (
            <BulkBar picked={picked} month={month} categories={categories} onDone={clearChecked} {...{ changed, toast, handleError }} />
          )}
          <ListView filtered={filtered} categories={categories} edit={edit} checked={checked} onCheck={toggle} />
        </>
      )}

      {txs && tripTxs.length > 0 && <TripHidden list={tripTxs} categories={categories} edit={edit} />}
    </>
  );
}

/** 旅行費用にした明細 (家計簿の一覧・集計には入れない。旅行の費用は mappy から最終日に 1 件で入る) */
function TripHidden({ list, categories, edit }: Pick<Shared, 'categories' | 'edit'> & { list: Transaction[] }) {
  const total = list.reduce((s, t) => s + t.amount, 0);
  return (
    <details className="trip-hidden">
      <summary className="muted small">
        旅行費用にした明細 {list.length} 件 ({yen(total)}) — 一覧と集計には入りません
      </summary>
      <p className="muted small">旅行の費用は、mappy の「家計簿に反映」で旅行の最終日に 1 件で入ります。明細を開くと「旅行費用から戻す」ができます。</p>
      <ul className="card list">
        {list.map((t) => (
          <TxRow key={t.id} tx={t} categories={categories} onClick={() => edit(t)} />
        ))}
      </ul>
    </details>
  );
}

type CheckProps = { checked?: Set<string>; onCheck?: (id: string, e: MouseEvent<HTMLInputElement>) => void };

function ListView({ filtered, categories, edit, checked, onCheck }: Pick<Shared, 'categories' | 'edit'> & CheckProps & { filtered: Transaction[] }) {
  if (filtered.length === 0) return <p className="muted center-text">明細はありません</p>;
  const byDate = new Map<string, Transaction[]>();
  for (const t of filtered) byDate.set(t.date, [...(byDate.get(t.date) ?? []), t]);
  return (
    <>
      {[...byDate.entries()].map(([date, list]) => (
        <DayGroup key={date} date={date} list={list} categories={categories} edit={edit} checked={checked} onCheck={onCheck} />
      ))}
    </>
  );
}

/** PC: 一覧の上の「すべて選択」(一部だけ選んでいるときは「－」の表示) */
function SelectAll({ count, picked, onToggle }: { count: number; picked: number; onToggle: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = picked > 0 && picked < count;
  }, [picked, count]);
  return (
    <label className="select-all pc-only">
      <input ref={ref} type="checkbox" checked={picked > 0 && picked === count} onChange={onToggle} />
      <span>{picked > 0 ? `${picked} / ${count} 件を選択中` : `すべて選択 (${count} 件)`}</span>
      <span className="muted small">Shift を押しながらクリックで範囲選択・Esc で解除</span>
    </label>
  );
}

/** PC: 選んだ明細をまとめて操作するバー (選んでいる間だけ上に固定して出す) */
function BulkBar({ picked, month, categories, onDone, changed, toast, handleError }: Pick<Shared, 'categories' | 'changed' | 'toast' | 'handleError'> & {
  picked: Transaction[];
  /** 表示している月 (スキップ払いの移し先は、この月の翌月から選ぶ) */
  month: string;
  onDone: () => void;
}) {
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [payment, setPayment] = useState<PaymentMethod | ''>('');
  const [busy, setBusy] = useState(false);
  const types = new Set(picked.map((t) => t.type));
  const oneType = types.size === 1 ? picked[0]!.type : null;
  const expense = picked.filter((t) => t.type === 'expense').reduce((s, t) => s + ownAmount(t), 0);
  const income = picked.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
  const unconfirmed = picked.filter((t) => !t.confirmed).length;
  // 連携・立て替え: それぞれ対象にできる明細だけを数える (できないものは飛ばす)
  const advanceTargets = picked.filter(canBeAdvance);
  const splitTargets = picked.filter(canBeSplit);
  const tripTargets = mappyEnabled() ? picked.filter(canBeTrip) : [];
  const restoreTargets = picked.filter((t) => t.trip);
  const [trips, setTrips] = useState<MyTrip[] | null>(null);
  // スキップ払い: 支払う月 (各明細の買った月の翌月〜12 か月先に入るものだけ移す)
  const skipMonths = Array.from({ length: SKIP_MAX_MONTHS }, (_, i) => shiftMonth(month, i + 1));
  const [skipMonth, setSkipMonth] = useState(skipMonths[0]!);
  const purchaseMonth = (t: Transaction) => (t.skip?.purchaseDate ?? t.date).slice(0, 7);
  const skipTargets = picked.filter((t) => {
    const d = monthDiff(purchaseMonth(t), skipMonth);
    return canBeSkipped(t) && d >= 1 && d <= SKIP_MAX_MONTHS && t.skip?.month !== skipMonth;
  });
  const unskipTargets = picked.filter((t) => t.skip && canBeSkipped(t));
  const [tripId, setTripId] = useState('');

  useEffect(() => setCategoryId(null), [oneType]);

  /** 1 件ずつ順に保存する (店名ルールの学習などが前の結果を見られるように)。最後にまとめて結果を知らせる */
  const run = async (label: string, targets: Transaction[], fn: (t: Transaction) => Promise<unknown>, skipped = 0) => {
    setBusy(true);
    let done = 0;
    try {
      for (const t of targets) {
        await fn(t);
        done++;
      }
      toast(`${done} 件を${label}${skipped ? ` (${skipped} 件は対象外のため飛ばしました)` : ''}`);
      onDone();
    } catch (e) {
      handleError(e);
      if (done) toast(`${done} 件は${label}。残りはもう一度お試しください`, true);
    } finally {
      setBusy(false);
      changed();
    }
  };

  /** 明細を保存し直すときの中身 (金額や日付などはそのまま) */
  const inputOf = txInput;

  const applyCategory = () =>
    void run('カテゴリー「' + categoryLabel(categoryId, categories) + '」にしました', picked, (t) => api.updateTransaction(t.id, { ...inputOf(t), categoryId }));

  const applyPayment = () => {
    if (!payment) return;
    const targets = picked.filter((t) => t.type === 'expense');
    void run(`支払方法「${PAYMENT_LABELS[payment]}」にしました`, targets, (t) => api.updateTransaction(t.id, { ...inputOf(t), payment }), picked.length - targets.length);
  };

  const confirmAll = () => {
    const targets = picked.filter((t) => !t.confirmed);
    void run('確認済みにしました', targets, (t) => api.updateTransaction(t.id, inputOf(t)));
  };

  const makeAdvance = () =>
    void run(
      '立て替え (未精算) にしました',
      advanceTargets,
      (t) => api.updateTransaction(t.id, { ...inputOf(t), advance: true, received: null }),
      picked.length - advanceTargets.length,
    );

  const split = () => {
    const share = splitTargets.reduce((s, t) => s + Math.floor(t.amount / 2), 0);
    if (!confirm(`${splitTargets.length} 件を waripo で半分ずつ割り勘にしますか？\n相手の負担 (合計 ${yen(share)}) が、相手の MyKakeibo! に入ります。\n負担を半分以外にしたい明細は、1 件ずつ開いて割り勘にしてください。`)) return;
    void run('waripo で割り勘にしました', splitTargets, (t) => splitOnWaripo(t.id, Math.floor(t.amount / 2)), picked.length - splitTargets.length);
  };

  /** 旅行費用: まず連携している旅行の一覧を mappy から読む */
  const openTrips = async () => {
    setBusy(true);
    try {
      const r = await callMappy<{ trips: MyTrip[] }>('GET', '/me/trips');
      setTrips(r.trips);
      setTripId(r.trips[0]?.tripId ?? '');
      if (r.trips.length === 0) toast('連携している旅行がありません。mappy で旅行を開き、割り勘のタブの「家計簿と連携」で連携してください', true);
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(false);
    }
  };

  const toTrip = () => {
    const name = trips?.find((t) => t.tripId === tripId)?.name ?? '旅行';
    void run(
      `「${name}」の旅行費用にしました`,
      tripTargets,
      (t) => callMappy('POST', `/me/trips/${encodeURIComponent(tripId)}/expenses`, { txId: t.id }),
      picked.length - tripTargets.length,
    );
  };

  const restoreTrip = () => {
    if (!confirm(`${restoreTargets.length} 件を旅行費用から戻しますか？\nmappy の旅行からこれらの支出が消え、家計簿の集計に戻ります。`)) return;
    void run('旅行費用から戻しました', restoreTargets, (t) => callMappy('POST', '/me/restore', { txId: t.id }), picked.length - restoreTargets.length);
  };

  const skipAll = () =>
    void run(
      `${monthLabel(skipMonth)}の支払い (スキップ払い) にしました`,
      skipTargets,
      (t) => api.updateTransaction(t.id, { ...inputOf(t), skip: { month: skipMonth } }),
      picked.length - skipTargets.length,
    );
  const unskipAll = () =>
    void run('スキップ払いをやめて、買った日に戻しました', unskipTargets, (t) => api.updateTransaction(t.id, { ...inputOf(t), skip: null }), picked.length - unskipTargets.length);

  const remove = () => {
    // 分割払いの回は 1 件だけ消せない (分割払いの画面で、分割払いごと削除する)
    const targets = picked.filter((t) => !t.installment);
    const skip = picked.length - targets.length;
    if (targets.length === 0) return toast('分割払いの明細は、分割払いの画面から分割払いごと削除してください', true);
    if (!confirm(`${targets.length} 件の明細を削除しますか？${skip ? `\n(分割払いの明細 ${skip} 件は削除しません)` : ''}\nこの操作は元に戻せません。`)) return;
    void run('削除しました', targets, (t) => api.deleteTransaction(t.id), skip);
  };

  return (
    <div className="card bulk-bar active tx-bulk pc-only" role="region" aria-label="選んだ明細の一括操作">
      <div className="tx-bulk-head">
        <strong>{picked.length} 件を選択中</strong>
        <span className="muted small">
          {expense > 0 && `支出 ${yen(expense)}`}
          {expense > 0 && income > 0 && '・'}
          {income > 0 && `収入 ${yen(income)}`}
        </span>
        <button className="btn btn-ghost btn-small" disabled={busy} onClick={onDone}>選択を解除</button>
      </div>
      <div className="tx-bulk-actions">
        <div className="tx-bulk-group" title={oneType ? '' : '支出と収入が混ざっているときは、カテゴリーを変えられません'}>
          <span className="small">カテゴリー</span>
          {oneType ? (
            <CategorySelect categories={categories} type={oneType} value={categoryId} onChange={setCategoryId} allowNone />
          ) : (
            <span className="muted small">支出と収入が混ざっています</span>
          )}
          <button className="btn btn-primary btn-small" disabled={busy || !oneType} onClick={applyCategory}>変更</button>
        </div>
        <div className="tx-bulk-group">
          <span className="small">支払方法</span>
          <select className="input" value={payment} onChange={(e) => setPayment(e.target.value as PaymentMethod | '')} disabled={!types.has('expense')}>
            <option value="">選ぶ</option>
            {PAYMENT_METHODS.map((p) => (
              <option key={p} value={p}>{PAYMENT_LABELS[p]}</option>
            ))}
          </select>
          <button className="btn btn-outline btn-small" disabled={busy || !payment || !types.has('expense')} onClick={applyPayment}>変更</button>
        </div>
        {unconfirmed > 0 && (
          <button className="btn btn-outline btn-small" disabled={busy} onClick={confirmAll}>確認済みにする ({unconfirmed} 件)</button>
        )}
        <button className="btn btn-danger btn-small" disabled={busy} onClick={remove}>削除</button>
      </div>
      <div className="tx-bulk-actions tx-bulk-links">
        <span className="small tx-bulk-label">立て替え・連携</span>
        <button className="btn btn-outline btn-small" disabled={busy || advanceTargets.length === 0} onClick={makeAdvance} title="受け取りはまだの立て替えにします">
          立て替えにする ({advanceTargets.length} 件)
        </button>
        <button className="btn btn-outline btn-small" disabled={busy || splitTargets.length === 0} onClick={split} title="相手の負担を半分にして waripo で割り勘にします">
          waripo で割り勘 ({splitTargets.length} 件)
        </button>
        {mappyEnabled() && !trips && (
          <button className="btn btn-outline btn-small" disabled={busy || tripTargets.length === 0} onClick={() => void openTrips()}>
            旅行費用にする ({tripTargets.length} 件)
          </button>
        )}
        {mappyEnabled() && trips && trips.length > 0 && (
          <span className="tx-bulk-group">
            <select className="input" value={tripId} onChange={(e) => setTripId(e.target.value)} aria-label="旅行">
              {trips.map((t) => (
                <option key={t.tripId} value={t.tripId}>{t.name}（{t.memberName}）</option>
              ))}
            </select>
            <button className="btn btn-primary btn-small" disabled={busy || !tripId || tripTargets.length === 0} onClick={toTrip}>
              旅行費用にする ({tripTargets.length} 件)
            </button>
            <button className="btn btn-ghost btn-small" disabled={busy} onClick={() => setTrips(null)}>やめる</button>
          </span>
        )}
        <span className="tx-bulk-group">
          <select className="input" value={skipMonth} onChange={(e) => setSkipMonth(e.target.value)} aria-label="スキップ払いで支払う月">
            {skipMonths.map((m) => (
              <option key={m} value={m}>{monthLabel(m)}に支払う</option>
            ))}
          </select>
          <button className="btn btn-outline btn-small" disabled={busy || skipTargets.length === 0} onClick={skipAll} title="買った月の翌月から 12 か月先までの明細だけを移します">
            スキップ払い ({skipTargets.length} 件)
          </button>
        </span>
        {unskipTargets.length > 0 && (
          <button className="btn btn-ghost btn-small" disabled={busy} onClick={unskipAll}>スキップ払いをやめる ({unskipTargets.length} 件)</button>
        )}
        {restoreTargets.length > 0 && (
          <button className="btn btn-ghost btn-small" disabled={busy} onClick={restoreTrip}>旅行費用から戻す ({restoreTargets.length} 件)</button>
        )}
      </div>
      <p className="muted small">
        割り勘・分割払い・旅行費用・ほかのアプリが入れた明細など、対象にできない明細は自動で飛ばします。
      </p>
    </div>
  );
}

function DayGroup({ date, list, categories, edit, emptyText, checked, onCheck }: Pick<Shared, 'categories' | 'edit'> & CheckProps & {
  date: string;
  list: Transaction[];
  emptyText?: string;
}) {
  return (
    <section className="day">
      <h3 className="day-head">
        <span>{dateLabel(date)}</span>
        <span className="muted small">{yen(dayExpense(list))}</span>
      </h3>
      {list.length === 0 ? (
        <p className="muted small center-text">{emptyText}</p>
      ) : (
        <ul className="card list">
          {list.map((t) => (
            <TxRow
              key={t.id}
              tx={t}
              categories={categories}
              onClick={() => edit(t)}
              selectable={!!onCheck}
              checked={checked?.has(t.id)}
              onCheck={onCheck ? (e) => onCheck(t.id, e) : undefined}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

const WEEK = ['日', '月', '火', '水', '木', '金', '土'];

function Calendar({ month, byDate, selected, onSelect }: {
  month: string;
  byDate: Map<string, Transaction[]>;
  selected: string | null;
  onSelect: (date: string) => void;
}) {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const today = todayJst();
  const cells: (string | null)[] = [
    ...Array.from({ length: firstDow }, () => null),
    ...Array.from({ length: days }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`),
  ];

  return (
    <div className="card cal" role="grid" aria-label="カレンダー">
      {WEEK.map((w, i) => (
        <div key={w} className={`cal-head${i === 0 ? ' sun' : i === 6 ? ' sat' : ''}`}>{w}</div>
      ))}
      {cells.map((date, i) => {
        if (!date) return <div key={`e${i}`} className="cal-day empty" />;
        const list = byDate.get(date) ?? [];
        const expense = dayExpense(list);
        const income = list.filter((t) => t.type === 'income').reduce((s, t) => s + t.amount, 0);
        const dow = i % 7;
        const cls = [
          'cal-day',
          dow === 0 ? 'sun' : dow === 6 ? 'sat' : '',
          date === today ? 'today' : '',
          date === selected ? 'selected' : '',
        ].filter(Boolean).join(' ');
        return (
          <button
            key={date}
            className={cls}
            aria-pressed={date === selected}
            aria-label={`${dateLabel(date)} 支出 ${yen(expense)}`}
            onClick={() => onSelect(date)}
          >
            <span className="cal-num">{Number(date.slice(8))}</span>
            {expense > 0 && <span className="cal-amt">{shortYen(expense)}</span>}
            {expense === 0 && income > 0 && <span className="cal-amt income">+{shortYen(income)}</span>}
          </button>
        );
      })}
    </div>
  );
}
