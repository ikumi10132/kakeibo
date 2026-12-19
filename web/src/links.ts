// ほかの wakalabo アプリとの連携 (waripo の割り勘・mappy の旅行費用) と、明細を立て替えにする条件。
// 明細の編集画面 (1 件ずつ) と、PC の一括操作 (まとめて) の両方から使う
import type { Transaction } from '../../api/src/types';
import { getAccessToken } from './auth';
import { getConfig, WARIPO_URL } from './config';

/** 家計簿の明細を waripo で割り勘にする (相手の負担 share。相手の家計簿に負担分が入る) */
export async function splitOnWaripo(txId: string, share: number): Promise<void> {
  const token = await getAccessToken();
  if (!token) throw new Error('ログインし直してください');
  const res = await fetch(`${WARIPO_URL}/api/entries`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'split', kakeiboTxId: txId, share }),
  });
  const body = (await res.json().catch(() => ({}))) as { message?: string };
  if (!res.ok) throw new Error(body.message ?? `waripo に記録できませんでした (${res.status})`);
}

/** mappy (旅行の割り勘) の API を W-SSO のトークンで呼ぶ */
export async function callMappy<T>(method: string, path: string, body?: unknown): Promise<T> {
  const base = getConfig().mappyApiUrl;
  if (!base) throw new Error('mappy と連携していません');
  const token = await getAccessToken();
  if (!token) throw new Error('ログインし直してください');
  const res = await fetch(base + path, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(json.message ?? `mappy に記録できませんでした (${res.status})`);
  return json;
}

/** 旅行費用にできる明細か (割り勘・立て替え・分割払い・mappy が入れた負担分はできない) */
export const canBeTrip = (tx: Transaction) =>
  tx.type === 'expense' && !tx.trip && !tx.split && !tx.advance && !tx.installment && tx.source !== 'mappy';

export interface MyTrip {
  tripId: string;
  name: string;
  memberName: string;
}

/** waripo で割り勘にできる明細か (立て替え・分割払い・旅行費用・ほかのアプリが入れた明細はできない) */
export const canBeSplit = (tx: Transaction) =>
  tx.type === 'expense' && !tx.split && !tx.advance && !tx.installment && !tx.trip && tx.source !== 'mappy' && tx.source !== 'waripo';

/** 立て替えにできる明細か (割り勘・分割払い・旅行費用・ほかのアプリが入れた明細はできない) */
export const canBeAdvance = (tx: Transaction) =>
  tx.type === 'expense' && !tx.advance && !tx.split && !tx.installment && !tx.trip && tx.source !== 'mappy' && tx.source !== 'waripo';

/** mappy と連携しているか (デプロイで -c mappy=true を付けたとき) */
export const mappyEnabled = () => !!getConfig().mappyApiUrl;

/** スキップ払いにできる明細か (分割払い・waripo や mappy とつながっている明細はできない。日付を動かすと明細の id が変わるため) */
export const canBeSkipped = (tx: Transaction) =>
  tx.type === 'expense' && !tx.installment && !tx.split && !tx.trip && tx.source !== 'mappy' && tx.source !== 'waripo';

/** あとから分割払いにできる記録済みの明細か (割り勘・立て替え・旅行費用・スキップ払い・ほかのアプリが入れた明細はできない) */
export const canBeInstallment = (tx: Transaction) =>
  tx.type === 'expense' && !tx.installment && !tx.split && !tx.advance && !tx.trip && !tx.skip && tx.source !== 'mappy' && tx.source !== 'waripo';

