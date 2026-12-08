import type { MouseEvent } from 'react';
import { isOpenAdvance, ownAmount, PAYMENT_LABELS, type Category, type Transaction } from '../../../api/src/types';
import { categoryLabel, dateLabel, findCategory, yen } from '../util';

/** どこから記録されたか */
export function sourceLabel(tx: Transaction): string {
  if (tx.source === 'mail') return '利用通知メール';
  if (tx.source === 'waripo') return 'waripo';
  if (tx.source === 'mytask') return 'MyTask!';
  if (tx.source === 'mappy') return 'mappy';
  if (tx.source === 'shortcut') return tx.payment === 'applepay' ? 'Apple Pay' : 'ショートカット';
  return '手入力';
}

interface RowProps {
  tx: Transaction;
  categories: Category[];
  onClick: () => void;
  /** PC の一括操作: 行の左にチェックボックスを出す (Shift を押しながらで範囲選択できるよう、クリックのイベントを渡す) */
  selectable?: boolean;
  checked?: boolean;
  onCheck?: (e: MouseEvent<HTMLInputElement>) => void;
}

export function TxRow({ tx, categories, onClick, selectable, checked, onCheck }: RowProps) {
  const c = findCategory(tx.categoryId, categories);
  const open = isOpenAdvance(tx);
  /** 自分の負担が支払額と違う (立て替え精算済み・割り勘で払った・旅行費用にした) */
  const reduced = (tx.advance && !open) || tx.split?.role === 'payer' || !!tx.trip;
  return (
    <li className={selectable ? `tx-li${checked ? ' checked' : ''}` : undefined}>
      {selectable && (
        <input
          type="checkbox"
          className="tx-check"
          checked={!!checked}
          onClick={onCheck}
          onChange={() => undefined}
          aria-label={`${tx.merchant || categoryLabel(tx.categoryId, categories)} (${yen(tx.amount)}) を選ぶ`}
        />
      )}
      <button className="tx-row" onClick={onClick}>
        <span className="tx-icon" style={{ background: c?.color ?? 'var(--surface-2)' }} aria-hidden>
          {c?.icon ?? '？'}
        </span>
        <span className="tx-main">
          <span className="tx-title">
            {tx.merchant || categoryLabel(tx.categoryId, categories)}
          </span>
          <span className="tx-meta">
            {!tx.confirmed && <span className="tag tag-open">未確認</span>}
            {tx.advance && <span className={`tag${open ? ' tag-open' : ''}`}>{open ? '立替・未精算' : '立替'}</span>}
            {tx.split && <span className="tag">割り勘</span>}
            {tx.trip && <span className="tag">旅行費用</span>}
            {tx.skip && <span className="tag">スキップ払い（{dateLabel(tx.skip.purchaseDate)} 購入）</span>}
            {tx.installment && <span className="tag">分割 {tx.installment.index}/{tx.installment.count}{tx.installment.payoff ? '・繰上' : ''}</span>}
            {tx.merchant ? `${categoryLabel(tx.categoryId, categories)}・` : ''}
            {tx.type === 'income' ? '収入' : tx.source === 'manual' ? PAYMENT_LABELS[tx.payment] : sourceLabel(tx)}
            {tx.memo ? `・${tx.memo}` : ''}
          </span>
        </span>
        <span className={`num tx-amount ${tx.type === 'income' ? 'income' : ''}`}>
          {tx.type === 'income' ? '+' : ''}
          {yen(reduced ? ownAmount(tx) : tx.amount)}
          {reduced && <span className="tx-sub">支払 {yen(tx.amount)}</span>}
        </span>
      </button>
    </li>
  );
}
