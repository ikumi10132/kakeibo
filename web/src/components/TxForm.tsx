import { useState, type FormEvent } from 'react';
import { PAYMENT_LABELS, PAYMENT_METHODS, SKIP_MAX_MONTHS, type PaymentMethod, type Transaction, type TxType } from '../../../api/src/types';
import { api } from '../api';
import type { Shared } from '../App';
import { installmentAmounts, installmentDates, skipDate } from '../../../api/src/logic';
import { dateLabel, monthLabel, shiftMonth, todayJst, yen } from '../util';
import { getConfig, WARIPO_URL } from '../config';
import { callMappy, canBeInstallment, canBeSkipped, canBeTrip, splitOnWaripo, type MyTrip } from '../links';
import { CategoryPicker } from './CategoryPicker';
import { sourceLabel } from './TxRow';

/** 分割の回数の選択肢 */
const INSTALLMENT_COUNTS = [2, 3, 5, 6, 10, 12, 15, 18, 20, 24, 30, 36, 48, 60];

interface Props extends Shared {
  tx?: Transaction;
  onClose: () => void;
  onSaved: (message: string) => void;
  /** ホーム画面に埋め込む (下から出るシートではなくカードとして表示し、保存後は空に戻す) */
  inline?: boolean;
}

export function TxForm({ tx, categories, onClose, onSaved, handleError, changed, toast, inline, go }: Props) {
  const [type, setType] = useState<TxType>(tx?.type ?? 'expense');
  const [amount, setAmount] = useState(tx ? String(tx.amount) : '');
  // スキップ払いの明細は、買った日を「日付」に出す (保存すると支払う月に移る)
  const [date, setDate] = useState(tx?.skip?.purchaseDate ?? tx?.date ?? todayJst());
  const [skipOn, setSkipOn] = useState(!!tx?.skip);
  const [skipMonth, setSkipMonth] = useState(tx?.skip?.month ?? '');
  const [categoryId, setCategoryId] = useState<string | null>(tx?.categoryId ?? null);
  const [payment, setPayment] = useState<PaymentMethod>(tx?.payment ?? 'applepay');
  const [merchant, setMerchant] = useState(tx?.merchant ?? '');
  const [memo, setMemo] = useState(tx?.memo ?? '');
  const [advance, setAdvance] = useState(tx?.advance ?? false);
  const [received, setReceived] = useState(tx?.received != null ? String(tx.received) : '');
  // 新しく記録するときに、そのまま waripo で割り勘にする
  const [split, setSplit] = useState(false);
  const [splitHalf, setSplitHalf] = useState(true);
  const [splitShare, setSplitShare] = useState('');
  // 新しく記録するときに、分割払いにする (回数分の明細を毎月に作る)
  const [inst, setInst] = useState(false);
  const [instCount, setInstCount] = useState(3);
  const [instStart, setInstStart] = useState<'this' | 'next'>('next');
  const [busy, setBusy] = useState(false);
  const amountNum = Number(amount.replace(/[^\d]/g, '')) || 0;
  const receivedNum = received === '' ? null : Number(received.replace(/[^\d]/g, '')) || 0;
  const otherShare = splitHalf ? Math.floor(amountNum / 2) : Number(splitShare.replace(/[^\d]/g, '')) || 0;
  const willSplit = !tx && type === 'expense' && !advance && !inst && !skipOn && split;
  // 分割払い: 新しく記録するとき、または記録済みの支出 (利用通知メールで入った一括の明細など) をあとから分割にするとき
  const instAllowed = !tx || canBeInstallment(tx);
  const willInstall = instAllowed && type === 'expense' && !advance && !split && !skipOn && inst;
  // スキップ払い: 買った月の翌月〜12 か月先から、支払う月を選ぶ
  const canSkip = type === 'expense' && (tx ? canBeSkipped(tx) && !inst : !inst && !split);
  const skipMonths = Array.from({ length: SKIP_MAX_MONTHS }, (_, i) => shiftMonth(date.slice(0, 7), i + 1));
  const effSkipMonth = skipMonths.includes(skipMonth) ? skipMonth : skipMonths[0]!;
  const willSkip = canSkip && skipOn;
  const instAmounts = willInstall && amountNum >= instCount ? installmentAmounts(amountNum, instCount) : [];
  const instDates = willInstall ? installmentDates(date, instCount, instStart) : [];
  /** 分割払いの回は、金額と日付を分割払いの設定で決める (ここでは変えられない) */
  const locked = !!tx?.installment || !!tx?.trip || tx?.source === 'mappy';
  /** mappy とつながっている明細 (旅行費用にした明細・mappy が入れた負担分) は、収支も変えない */
  const fromMappy = !!tx?.trip || tx?.source === 'mappy';

  const changeType = (t: TxType) => {
    setType(t);
    if (categories.find((c) => c.id === categoryId)?.type !== t) setCategoryId(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const n = Number(amount.replace(/[^\d]/g, ''));
    if (!n) return toast('金額を入力してください', true);
    setBusy(true);
    try {
      if (advance && receivedNum !== null && receivedNum > n) {
        setBusy(false);
        return toast('受け取った額が支払った金額を超えています', true);
      }
      if (willSplit && otherShare > n) {
        setBusy(false);
        return toast('相手の負担が支払った金額を超えています', true);
      }
      if (willInstall && n < instCount) {
        setBusy(false);
        return toast('金額が分割の回数より少ないです', true);
      }
      const isAdvance = type === 'expense' && advance;
      const input = {
        type,
        amount: n,
        date,
        categoryId,
        payment: type === 'income' ? ('other' as const) : payment,
        merchant,
        memo,
        advance: isAdvance,
        received: isAdvance ? receivedNum : null,
        // スキップ払い: 支払う月 (やめるときは null)。分割払いの回など、スキップ払いにできない明細では送らない
        ...(canSkip && { skip: willSkip ? { month: effSkipMonth } : null }),
      };
      if (tx && willInstall) {
        // あとから分割払い: 元の明細は消え、回数分の明細になる
        await api.convertToInstallment(tx.id, { ...input, installment: { count: instCount, start: instStart } });
        onSaved(`${yen(n)} を ${instCount} 回払いにしました (毎月 ${yen(instAmounts[1] ?? 0)})`);
        return;
      }
      if (tx) await api.updateTransaction(tx.id, input);
      else if (willInstall) {
        await api.createTransaction({ ...input, installment: { count: instCount, start: instStart } });
        onSaved(`${yen(n)} を ${instCount} 回払いで記録しました (毎月 ${yen(instAmounts[1] ?? 0)})`);
        return;
      } else {
        const created = await api.createTransaction(input);
        if (willSplit) {
          try {
            await splitOnWaripo(created.id, otherShare);
          } catch (err) {
            // 明細は記録できている。あとから明細を開いて「waripo で割り勘」でやり直せる
            onSaved(`${yen(n)} を記録しました`);
            toast(`記録しましたが、waripo で割り勘にできませんでした (${err instanceof Error ? err.message : String(err)})。明細を開いてやり直せます`, true);
            return;
          }
          onSaved(`${yen(n)} を記録して、waripo で割り勘にしました (相手の負担 ${yen(otherShare)})`);
          return;
        }
      }
      onSaved(willSkip ? `${yen(n)} を ${monthLabel(effSkipMonth)}の支払い (スキップ払い) にしました` : `${yen(n)} を${tx ? '更新' : '記録'}しました`);
    } catch (err) {
      handleError(err);
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!tx || !confirm('この明細を削除しますか？')) return;
    setBusy(true);
    try {
      await api.deleteTransaction(tx.id);
      changed();
      onClose();
      toast('削除しました');
    } catch (err) {
      handleError(err);
      setBusy(false);
    }
  };

  const body = (
    <>

        <div className="segmented" role="group" aria-label="収支">
          {(['expense', 'income'] as const).map((t) => (
            <button key={t} type="button" className={type === t ? 'active' : ''} aria-pressed={type === t} disabled={fromMappy && type !== t} onClick={() => changeType(t)}>
              {t === 'expense' ? '支出' : '収入'}
            </button>
          ))}
        </div>

        <label className="field">
          <span>金額</span>
          <div className="amount-input">
            <span aria-hidden>¥</span>
            <input
              className="input"
              inputMode="numeric"
              autoFocus={!tx && !inline}
              readOnly={locked}
              placeholder="0"
              value={amount ? Number(amount.replace(/[^\d]/g, '') || 0).toLocaleString('ja-JP') : ''}
              onChange={(e) => setAmount(e.target.value.replace(/[^\d]/g, ''))}
            />
          </div>
        </label>

        <CategoryPicker categories={categories} type={type} value={categoryId} onChange={setCategoryId} />

        {/* 支払方法は支出のときだけ (収入は日付だけ) */}
        <div className={type === 'expense' ? 'field-row' : ''}>
          <label className="field">
            <span>{willSkip ? '買った日' : '日付'}</span>
            <input className="input" type="date" value={date} onChange={(e) => setDate(e.target.value)} required readOnly={locked} />
          </label>
          {type === 'expense' && (
            <label className="field">
              <span>支払方法</span>
              <select className="input" value={payment} onChange={(e) => setPayment(e.target.value as PaymentMethod)}>
                {PAYMENT_METHODS.map((p) => (
                  <option key={p} value={p}>{PAYMENT_LABELS[p]}</option>
                ))}
              </select>
            </label>
          )}
        </div>

        {canSkip && (
          <div className="advance-box">
            <label className="switch-row">
              <span>
                <strong>スキップ払い</strong>
                <span className="muted small"> 支払い (支出として数える月) を後ろの月に移します</span>
              </span>
              <input type="checkbox" role="switch" checked={skipOn} onChange={(e) => setSkipOn(e.target.checked)} />
            </label>
            {skipOn && (
              <>
                <label className="field">
                  <span>支払う月</span>
                  <select className="input" value={effSkipMonth} onChange={(e) => setSkipMonth(e.target.value)}>
                    {skipMonths.map((m) => (
                      <option key={m} value={m}>{monthLabel(m)}</option>
                    ))}
                  </select>
                </label>
                <p className="small">
                  {dateLabel(date)} に買った分を、<strong>{dateLabel(skipDate(date, effSkipMonth))}</strong> ({monthLabel(effSkipMonth)}) の支出として数えます。
                  {tx?.skip && <span className="muted"> オフにして保存すると、買った日に戻ります。</span>}
                </p>
              </>
            )}
          </div>
        )}

        {tx?.installment && (
          <div className="advance-box">
            <strong>
              分割払い {tx.installment.index} / {tx.installment.count} 回目{tx.installment.payoff ? '（繰り上げ返済）' : ''}
            </strong>
            <p className="small">
              金額と日付は分割払いの設定で決まります。カテゴリーと店名を変えると、ほかの回にも反映します。繰り上げ返済や削除は分割払いの画面から行えます。
            </p>
            <button type="button" className="btn btn-outline btn-small" onClick={() => { onClose(); go('installments'); }}>分割払いの画面を開く</button>
          </div>
        )}

        {instAllowed && type === 'expense' && !advance && !split && !skipOn && (
          <div className="advance-box">
            <label className="switch-row">
              <span>
                <strong>分割払い</strong>
                <span className="muted small">{tx ? ' この明細を 1 回目にして、2 回目以降の明細を毎月に作ります' : ' 毎月の分を、回数分まとめて記録します'}</span>
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={inst}
                onChange={(e) => {
                  setInst(e.target.checked);
                  if (e.target.checked) setPayment('card'); // 分割払いはふつうカード
                }}
              />
            </label>
            {inst && (
              <>
                <div className="field-row">
                  <label className="field">
                    <span>回数</span>
                    <select className="input" value={instCount} onChange={(e) => setInstCount(Number(e.target.value))}>
                      {INSTALLMENT_COUNTS.map((c) => (
                        <option key={c} value={c}>{c} 回</option>
                      ))}
                    </select>
                  </label>
                  <div className="field">
                    <span>支払いの開始</span>
                    <div className="segmented" role="group" aria-label="支払いの開始">
                      <button type="button" className={instStart === 'this' ? 'active' : ''} aria-pressed={instStart === 'this'} onClick={() => setInstStart('this')}>今月から</button>
                      <button type="button" className={instStart === 'next' ? 'active' : ''} aria-pressed={instStart === 'next'} onClick={() => setInstStart('next')}>来月から</button>
                    </div>
                  </div>
                </div>
                {instAmounts.length > 0 ? (
                  <p className="small">
                    毎月 <strong>{yen(instAmounts[1]!)}</strong> × {instCount} 回
                    {instAmounts[0] !== instAmounts[1] && <span>（1 回目は端数を足して {yen(instAmounts[0]!)}）</span>}
                    <br />
                    <span className="muted">
                      {monthLabel(instDates[0]!.slice(0, 7))} 〜 {monthLabel(instDates.at(-1)!.slice(0, 7))}・毎月 {Number(instDates[0]!.slice(8))} 日ごろ
                    </span>
                  </p>
                ) : (
                  <p className="muted small">金額を入れると、毎月の額が表示されます。</p>
                )}
              </>
            )}
          </div>
        )}

        {tx && (tx.trip || (getConfig().mappyApiUrl && canBeTrip(tx) && type === 'expense' && !advance && !inst)) && (
          <TripBox tx={tx} changed={changed} toast={toast} handleError={handleError} onClose={onClose} />
        )}
        {tx?.source === 'mappy' && (
          <div className="advance-box">
            <strong>mappy の旅行の費用</strong>
            <p className="small">金額と日付は mappy で決まります (mappy の「家計簿に反映」で上書きされます)。カテゴリー・店名・メモは変えられます。</p>
          </div>
        )}

        {tx && type === 'expense' && !tx.advance && !tx.installment && !fromMappy && !inst && <WaripoBox tx={tx} changed={changed} toast={toast} handleError={handleError} onClose={onClose} />}

        {!tx && type === 'expense' && !advance && !inst && !skipOn && (
          <div className="advance-box">
            <label className="switch-row">
              <span>
                <strong>waripo で割り勘</strong>
                <span className="muted small"> 相手の家計簿に相手の負担分が入ります</span>
              </span>
              <input type="checkbox" role="switch" checked={split} onChange={(e) => setSplit(e.target.checked)} />
            </label>
            {split && (
              <>
                <div className="segmented small-seg" role="group" aria-label="分け方">
                  <button type="button" className={splitHalf ? 'active' : ''} aria-pressed={splitHalf} onClick={() => setSplitHalf(true)}>半分ずつ</button>
                  <button type="button" className={!splitHalf ? 'active' : ''} aria-pressed={!splitHalf} onClick={() => setSplitHalf(false)}>相手の負担を指定</button>
                </div>
                {!splitHalf && (
                  <label className="field">
                    <span>相手の負担</span>
                    <div className="amount-input small-amount">
                      <span aria-hidden>¥</span>
                      <input
                        className="input"
                        inputMode="numeric"
                        placeholder="0"
                        value={splitShare === '' ? '' : Number(splitShare.replace(/[^\d]/g, '') || 0).toLocaleString('ja-JP')}
                        onChange={(e) => setSplitShare(e.target.value.replace(/[^\d]/g, ''))}
                      />
                    </div>
                  </label>
                )}
                <p className="small">
                  相手の負担 <strong>{yen(otherShare)}</strong>・あなたの負担 <strong>{yen(Math.max(0, amountNum - otherShare))}</strong>
                  <span className="muted">（家計簿にはあなたの負担だけが支出として入ります）</span>
                </p>
              </>
            )}
          </div>
        )}

        {type === 'expense' && !tx?.split && !tx?.installment && !fromMappy && !willSplit && !willInstall && (
          <div className="advance-box">
            <label className="switch-row">
              <span>
                <strong>立て替え</strong>
                <span className="muted small"> あとで他の人から受け取る支払い</span>
              </span>
              <input type="checkbox" role="switch" checked={advance} onChange={(e) => setAdvance(e.target.checked)} />
            </label>
            {advance && (
              <>
                <label className="field">
                  <span>受け取った額 (まだなら空欄)</span>
                  <div className="amount-input small-amount">
                    <span aria-hidden>¥</span>
                    <input
                      className="input"
                      inputMode="numeric"
                      placeholder="未精算"
                      value={received === '' ? '' : Number(received.replace(/[^\d]/g, '') || 0).toLocaleString('ja-JP')}
                      onChange={(e) => setReceived(e.target.value.replace(/[^\d]/g, ''))}
                    />
                  </div>
                </label>
                <p className="small">
                  自分の負担: <strong>{yen(Math.max(0, amountNum - (receivedNum ?? 0)))}</strong>
                  {receivedNum === null && <span className="muted">（受け取るまでは全額を支出として数えます）</span>}
                </p>
              </>
            )}
          </div>
        )}

        <label className="field">
          <span>{type === 'income' ? '入金元 (会社名など・任意)' : '店名'}</span>
          <input className="input" value={merchant} onChange={(e) => setMerchant(e.target.value)} maxLength={100} />
        </label>
        <label className="field">
          <span>メモ</span>
          <input className="input" value={memo} onChange={(e) => setMemo(e.target.value)} maxLength={300} />
        </label>

        {tx && tx.source !== 'manual' && <p className="muted small">記録元: {sourceLabel(tx)}</p>}
        {tx && !tx.installment && !tx.trip && (
          <button type="button" className="btn btn-danger" onClick={() => void remove()} disabled={busy}>
            この明細を削除
          </button>
        )}
    </>
  );

  if (inline) {
    return (
      <form id="quick-form" className="card quick-form" onSubmit={submit} aria-label="明細の入力">
        <h2 className="card-title">記録する</h2>
        {body}
        <div className="quick-foot">
          <button type="submit" className="btn btn-primary btn-block btn-large" disabled={busy}>記録する</button>
        </div>
      </form>
    );
  }

  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <form className="sheet" onClick={(e) => e.stopPropagation()} onSubmit={submit} aria-label="明細の入力">
        <div className="sheet-head">
          <button type="button" className="btn btn-ghost btn-small" onClick={onClose}>閉じる</button>
          <h2>{tx ? '明細の編集' : '記録する'}</h2>
          <span />
        </div>
        {body}
        <div className="sheet-foot">
          <button type="submit" className="btn btn-primary btn-block btn-large" disabled={busy}>保存する</button>
        </div>
      </form>
    </div>
  );
}

/** waripo (割り勘アプリ) と連動する欄。割り勘済みなら内容を、まだならボタンを出す */
function WaripoBox({ tx, changed, toast, handleError, onClose }: Pick<Shared, 'changed' | 'toast' | 'handleError'> & { tx: Transaction; onClose: () => void }) {
  const [open, setOpen] = useState(false);
  const [half, setHalf] = useState(true);
  const [share, setShare] = useState('');
  const [busy, setBusy] = useState(false);
  const otherShare = half ? Math.floor(tx.amount / 2) : Number(share.replace(/[^\d]/g, '')) || 0;

  if (tx.split) {
    return (
      <div className="advance-box">
        <strong>waripo で割り勘中</strong>
        {tx.split.role === 'payer' ? (
          <p className="small">
            相手の負担 {yen(tx.split.otherShare ?? 0)}・あなたの負担 <strong>{yen(tx.amount - (tx.split.otherShare ?? 0))}</strong>（家計簿にはあなたの負担だけが支出として入ります）
          </p>
        ) : (
          <p className="small">相手が払った割り勘の、あなたの負担分です。</p>
        )}
        <a className="btn btn-outline btn-small" href={WARIPO_URL} target="_blank" rel="noreferrer">waripo で見る・取り消す</a>
      </div>
    );
  }

  const submit = async () => {
    if (otherShare > tx.amount) return toast('相手の負担が支払った金額を超えています', true);
    setBusy(true);
    try {
      await splitOnWaripo(tx.id, otherShare);
      toast(`waripo で割り勘にしました (相手の負担 ${yen(otherShare)})`);
      changed();
      onClose();
    } catch (e) {
      handleError(e);
      setBusy(false);
    }
  };

  return (
    <div className="advance-box">
      {!open ? (
        <button type="button" className="btn btn-outline" onClick={() => setOpen(true)}>waripo で割り勘</button>
      ) : (
        <>
          <strong>waripo で割り勘</strong>
          <div className="segmented small-seg" role="group" aria-label="分け方">
            <button type="button" className={half ? 'active' : ''} aria-pressed={half} onClick={() => setHalf(true)}>半分ずつ</button>
            <button type="button" className={!half ? 'active' : ''} aria-pressed={!half} onClick={() => setHalf(false)}>相手の負担を指定</button>
          </div>
          {!half && (
            <label className="field">
              <span>相手の負担</span>
              <input className="input" inputMode="numeric" value={share} onChange={(e) => setShare(e.target.value.replace(/[^\d]/g, ''))} />
            </label>
          )}
          <p className="small">相手の負担 <strong>{yen(otherShare)}</strong>・あなたの負担 <strong>{yen(Math.max(0, tx.amount - otherShare))}</strong>。相手の家計簿に相手の負担分が「waripoから自動登録」として入ります。</p>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void submit()}>割り勘にする</button>
        </>
      )}
    </div>
  );
}


/**
 * mappy (旅行の割り勘) と連動する欄。
 * 「旅行費用にする」と、この明細は家計簿の集計から外れ (自分の負担 0 円)、mappy の旅行の支出になる。
 * 旅行の費用は、mappy の「家計簿に反映」で旅行の最終日に 1 件 (記録元 mappy) で入る
 */
function TripBox({ tx, changed, toast, handleError, onClose }: Pick<Shared, 'changed' | 'toast' | 'handleError'> & { tx: Transaction; onClose: () => void }) {
  const [trips, setTrips] = useState<MyTrip[] | null>(null);
  const [tripId, setTripId] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async (f: () => Promise<string>) => {
    setBusy(true);
    try {
      toast(await f());
      changed();
      onClose();
    } catch (e) {
      handleError(e);
      setBusy(false);
    }
  };

  if (tx.trip) {
    return (
      <div className="advance-box">
        <strong>旅行費用（mappy「{tx.trip.tripName}」）</strong>
        <p className="small">
          この明細は家計簿の一覧・集計に入りません。旅行の費用は、mappy の「家計簿に反映」で旅行の最終日に 1 件で入ります。金額と日付は変えられません。
        </p>
        <button
          type="button"
          className="btn btn-outline btn-small"
          disabled={busy}
          onClick={() =>
            confirm('旅行費用から戻しますか？\nmappy の旅行からこの支出が消え、家計簿の集計に戻ります') &&
            void run(async () => {
              await callMappy('POST', '/me/restore', { txId: tx.id });
              return '旅行費用から戻しました';
            })
          }
        >
          旅行費用から戻す
        </button>
      </div>
    );
  }

  const open = async () => {
    setBusy(true);
    try {
      const r = await callMappy<{ trips: MyTrip[] }>('GET', '/me/trips');
      setTrips(r.trips);
      setTripId(r.trips[0]?.tripId ?? '');
    } catch (e) {
      handleError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="advance-box">
      {!trips ? (
        <button type="button" className="btn btn-outline" disabled={busy} onClick={() => void open()}>旅行費用にする</button>
      ) : trips.length === 0 ? (
        <p className="small">
          連携している旅行がありません。mappy で旅行を開き、割り勘のタブの「家計簿と連携」で連携してください。
        </p>
      ) : (
        <>
          <strong>旅行費用にする</strong>
          <label className="field">
            <span>旅行</span>
            <select className="input" value={tripId} onChange={(e) => setTripId(e.target.value)}>
              {trips.map((t) => (
                <option key={t.tripId} value={t.tripId}>{t.name}（{t.memberName}）</option>
              ))}
            </select>
          </label>
          <p className="small">
            この明細 ({yen(tx.amount)}) は家計簿の集計から外れ、mappy の旅行の支出 (あなたが払った・全員の分) になります。
            旅行の費用は、mappy の「家計簿に反映」で旅行の最終日に 1 件で入ります。
          </p>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !tripId}
            onClick={() =>
              void run(async () => {
                const r = await callMappy<{ tripName: string }>('POST', `/me/trips/${encodeURIComponent(tripId)}/expenses`, { txId: tx.id });
                return `「${r.tripName}」の旅行費用にしました`;
              })
            }
          >
            旅行費用にする
          </button>
        </>
      )}
    </div>
  );
}
