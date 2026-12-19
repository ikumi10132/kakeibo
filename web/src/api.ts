import type { ApiToken, Category, CreatedToken, InstallmentsResponse, InstallmentSummary, Rule, Transaction, TransactionInput } from '../../api/src/types';
import { getAccessToken } from './auth';
import { getConfig } from './config';

export class AuthError extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const token = await getAccessToken();
  if (!token) throw new AuthError('ログインが必要です');
  const res = await fetch(`${getConfig().apiUrl}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  if (res.status === 401) throw new AuthError('ログインの有効期限が切れました');
  const body = (await res.json().catch(() => ({}))) as T & { message?: string };
  if (!res.ok) throw new Error(body.message ?? `エラーが発生しました (${res.status})`);
  return body;
}

const send = <T>(method: string, path: string, body?: unknown) =>
  call<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
const enc = encodeURIComponent;

/** AI の依頼 (api/src/ai-jobs.ts の AiJobView と同じ形) */
interface AiJobView { id: string; status: 'pending' | 'done' | 'error'; result?: unknown; message?: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** API Gateway は 30 秒で切れるので、依頼だけ送って結果を数秒ごとに取りに行く */
async function waitJob<R>(job: AiJobView): Promise<R> {
  const started = Date.now();
  let cur = job;
  while (cur.status === 'pending') {
    if (Date.now() - started > 3 * 60_000) throw new Error('AI の答えが返ってきませんでした。もう一度お試しください');
    await sleep(2500);
    cur = await call<AiJobView>(`/ai/jobs/${enc(job.id)}`);
  }
  if (cur.status === 'error') throw new Error(cur.message ?? 'AI でエラーが発生しました');
  return cur.result as R;
}

export const api = {
  categories: () => call<Category[]>('/categories'),
  createCategory: (c: Omit<Category, 'id'>) => send<Category>('POST', '/categories', c),
  updateCategory: (c: Category) => send<Category>('PUT', `/categories/${enc(c.id)}`, c),
  deleteCategory: (id: string, moveTo: string | null) =>
    send<{ ok: true }>('DELETE', `/categories/${enc(id)}${moveTo ? `?moveTo=${enc(moveTo)}` : ''}`),

  transactions: (month: string) => call<Transaction[]>(`/transactions?month=${month}`),
  unconfirmed: () => call<Transaction[]>('/transactions?unconfirmed=1'),
  openAdvances: () => call<Transaction[]>('/transactions?advance=open'),
  /** installment を付けると分割払い (回数分の明細を作り、1 回目を返す) */
  createTransaction: (t: TransactionInput & { installment?: { count: number; start: 'this' | 'next' } }) => send<Transaction>('POST', '/transactions', t),
  /** 記録済みの明細をあとから分割払いにする (元の明細は消え、回数分の明細になる。1 回目を返す) */
  convertToInstallment: (id: string, t: TransactionInput & { installment: { count: number; start: 'this' | 'next' } }) =>
    send<Transaction>('POST', `/transactions/${enc(id)}/installment`, t),
  updateTransaction: (id: string, t: TransactionInput) => send<Transaction>('PUT', `/transactions/${enc(id)}`, t),
  deleteTransaction: (id: string) => send<{ ok: true }>('DELETE', `/transactions/${enc(id)}`),

  rules: () => call<Rule[]>('/rules'),
  createRule: (keyword: string, categoryId: string) => send<Rule>('POST', '/rules', { keyword, categoryId }),
  deleteRule: (id: string) => send<{ ok: true }>('DELETE', `/rules/${enc(id)}`),

  tokens: () => call<ApiToken[]>('/tokens'),
  createToken: (name: string) => send<CreatedToken>('POST', '/tokens', { name }),
  deleteToken: (id: string) => send<{ ok: true }>('DELETE', `/tokens/${enc(id)}`),

  push: () => call<PushInfo>('/push'),
  subscribePush: (subscription: PushSubscriptionJSON, device: string) => send<{ ok: true }>('POST', '/push/subscriptions', { subscription, device }),
  unsubscribePush: (endpoint: string) => send<{ ok: true }>('POST', '/push/unsubscribe', { endpoint }),
  savePushSettings: (s: NotifySettings) => send<NotifySettings>('PUT', '/push/settings', s),
  testPush: () => send<{ sent: number }>('POST', '/push/test'),

  installments: () => call<InstallmentsResponse>('/installments'),
  saveInstallmentThreshold: (threshold: number | null) => send<{ threshold: number | null }>('PUT', '/installments/settings', { threshold }),
  payoffInstallment: (id: string, index: number) => send<InstallmentSummary>('POST', `/installments/${enc(id)}/payoff`, { index }),
  deleteInstallment: (id: string) => send<{ ok: true }>('DELETE', `/installments/${enc(id)}`),

  previewMail: (text: string) => send<MailPreview>('POST', '/mail/preview', { text }),

  /** 集計 (店名・メモなし) を AI に送って、傾向とアドバイスをもらう */
  aiAnalyze: async (summary: string, question: string) =>
    waitJob<{ text: string }>(await send<AiJobView>('POST', '/ai/analyze', { summary, question })),
};

export interface NotifySettings {
  mail: boolean;
  waripo: boolean;
}
export interface PushInfo {
  publicKey: string;
  settings: NotifySettings;
  devices: number;
}
export type MailPreview = { ok: true; date: string; amount: number; merchant: string; card: string } | { ok: false; message: string };

/**
 * 明細を保存し直すときの中身 (金額や日付などはそのまま)。
 * スキップ払いの明細は、date に買った日、skip に支払う月を入れる (移した後の日付を送ると二重にずれるため)
 */
export function txInput(t: Transaction): TransactionInput {
  const { id: _id, createdAt: _c, source: _s, confirmed: _cf, installment: _i, trip: _t, skip, ...rest } = t;
  return { ...rest, date: skip?.purchaseDate ?? t.date, ...(skip && { skip: { month: skip.month } }) };
}

