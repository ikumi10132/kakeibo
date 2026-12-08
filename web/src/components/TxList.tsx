import { useEffect, useRef, useState, type MouseEvent } from 'react';
import { ownAmount, PAYMENT_LABELS, PAYMENT_METHODS, type PaymentMethod, type Transaction } from '../../../api/src/types';
import { api } from '../api';
import type { Shared } from '../App';
import { categoryLabel, dateLabel, dayExpense, shortYen, todayJst, yen } from '../util';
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
  const filtered = (txs ?? []).filter(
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
  for (const t of txs ?? []) byDate.set(t.date, [...(byDate.get(t.date) ?? []), t]);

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
            <BulkBar picked={picked} categories={categories} onDone={clearChecked} {...{ changed, toast, handleError }} />
          )}
          <ListView filtered={filtered} categories={categories} edit={edit} checked={checked} onCheck={toggle} />
        </>
      )}
    </>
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
function BulkBar({ picked, categories, onDone, changed, toast, handleError }: Pick<Shared, 'categories' | 'changed' | 'toast' | 'handleError'> & {
  picked: Transaction[];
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
  const inputOf = (t: Transaction) => {
    const { id: _id, createdAt: _c, source: _s, confirmed: _cf, ...rest } = t;
    return rest;
  };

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
