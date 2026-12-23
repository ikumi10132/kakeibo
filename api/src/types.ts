// API と画面で共有する型

export type TxType = 'expense' | 'income';

export const PAYMENT_METHODS = ['applepay', 'qr', 'cash', 'card', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export const PAYMENT_LABELS: Record<PaymentMethod, string> = {
  applepay: 'Apple Pay',
  qr: 'QR決済',
  cash: '現金',
  card: 'カード',
  other: 'その他',
};

export interface Category {
  id: string;
  name: string;
  type: TxType;
  /** 親カテゴリーの id。親自身は null */
  parentId: string | null;
  /** 絵文字 1 文字 */
  icon: string;
  /** #rrggbb */
  color: string;
  order: number;
}

export interface Transaction {
  /** "YYYY-MM-DD_xxxx" の形。日付を含めて DynamoDB のキーを引けるようにしている */
  id: string;
  date: string;
  type: TxType;
  /** 円 (整数、正の数) */
  amount: number;
  categoryId: string | null;
  payment: PaymentMethod;
  merchant: string;
  memo: string;
  /**
   * shortcut: Apple Pay などショートカット、mail: カード会社の利用通知メール、waripo: 割り勘アプリが作った明細、
   * mytask: MyTask! でタスクを完了したときの支出、mappy: 旅行アプリ mappy が入れた旅行の費用 (旅行の最終日に 1 件)
   */
  source: 'manual' | 'shortcut' | 'mail' | 'waripo' | 'mytask' | 'mappy';
  /** ショートカットからの自動登録はカテゴリーを確認するまで false */
  confirmed: boolean;
  /** 立て替え (あとで他の人からお金を受け取る支出)。古いデータには無いので未定義は false 扱い */
  advance?: boolean;
  /** 立て替えで受け取った額。null / 未定義なら未精算。自分の負担 = amount - received */
  received?: number | null;
  /** waripo (割り勘アプリ) で割り勘にした明細。waripo が書き込む */
  split?: {
    entryId: string;
    /** payer: 自分が払って相手の分を立て替えた。partner: 相手が払った分のうち自分の負担 */
    role: 'payer' | 'partner';
    /** payer のときの相手の負担額 */
    otherShare?: number;
  };
  /**
   * 旅行費用にした明細 (旅行アプリ mappy の旅行の支出になった)。mappy が書き込む。
   * 自分の負担は 0 円として集計から外す (旅行の費用は mappy が最終日に source = 'mappy' の明細 1 件で入れる)。金額と日付は変えられない
   */
  trip?: TripMark;
  /** 分割払いの 1 回分。同じ planId の明細どうしがひも付いている (金額と日付は分割払いの設定で決まる) */
  installment?: { planId: string; index: number; count: number; /** この回で繰り上げ返済した */ payoff?: boolean };
  /** スキップ払い: 支払い (支出として数える月) を後ろの月に移した。date は移した先の日付、purchaseDate が買った日 */
  skip?: { purchaseDate: string; month: string };
  createdAt: string;
}

/** 旅行費用にした印 (mappy の api/src/kakeibo.ts の TripMark と同じ形) */
export interface TripMark {
  app: 'mappy';
  tripId: string;
  tripName: string;
  /** mappy の支出の id */
  expenseId: string;
}

export type TransactionInput = Omit<Transaction, 'id' | 'createdAt' | 'source' | 'confirmed' | 'installment' | 'trip' | 'skip'> & {
  confirmed?: boolean;
  /** スキップ払いにする月 (null でやめる)。このとき date は買った日 */
  skip?: { month: string } | null;
};

/** スキップ払いで、買った月から何か月先まで移せるか */
export const SKIP_MAX_MONTHS = 12;

/**
 * 自分の負担額。立て替えは受け取った額を差し引く (未精算の間は全額)。
 * waripo で割り勘にして自分が払った明細は、相手の負担分を差し引く (相手の家計簿に相手の分が入る)
 * mappy で旅行費用にした明細は 0 (旅行の費用は mappy が最終日に 1 件で入れる)
 */
export const ownAmount = (t: Pick<Transaction, 'amount' | 'advance' | 'received' | 'split' | 'trip'>): number => {
  if (t.trip) return 0;
  if (t.split?.role === 'payer') return t.amount - (t.split.otherShare ?? 0);
  return t.advance ? t.amount - (t.received ?? 0) : t.amount;
};

export const isOpenAdvance = (t: Pick<Transaction, 'advance' | 'received'>): boolean =>
  !!t.advance && (t.received === null || t.received === undefined);

export interface Rule {
  id: string;
  /** 店名にこの文字が含まれていたら categoryId に振り分ける */
  keyword: string;
  categoryId: string;
  /** 手で直したときに自動で作られたものか */
  auto: boolean;
}

export interface ApiToken {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt?: string;
}

/** 作成直後だけトークン本体を返す (保存しているのはハッシュのみ) */
export interface CreatedToken extends ApiToken {
  token: string;
}

export interface ShortcutResult {
  id: string;
  amount: number;
  merchant: string;
  category: string;
  confirmed: boolean;
  /** カテゴリーを AI が判定中か (未確認のまま記録し、後から判定が入ることがある) */
  aiPending?: boolean;
  /** iPhone の通知にそのまま出せる文 */
  message: string;
}

// ---------- 分割払い ----------

/** 分割払いの各回 (明細の id・日付・金額) */
export interface InstallmentPayment {
  txId: string;
  date: string;
  amount: number;
}

export interface InstallmentPlan {
  id: string;
  merchant: string;
  categoryId: string | null;
  /** 買った金額の合計 */
  total: number;
  /** 最初に決めた支払い回数 */
  count: number;
  /** 今月から / 来月から */
  start: 'this' | 'next';
  purchaseDate: string;
  /** 各回。繰り上げ返済すると、その回までになる */
  schedule: InstallmentPayment[];
  /** 繰り上げ返済した回 (1 始まり) */
  paidOffAt?: number;
  createdAt: string;
}

export interface InstallmentSummary extends InstallmentPlan {
  /** 毎月の額 (2 回目以降。1 回目は端数を足した額) */
  monthly: number;
  /** 今日までに支払日が来た回数 */
  paidCount: number;
  /** まだ支払日が来ていない額 */
  remainingAmount: number;
  nextDate: string | null;
  finished: boolean;
}

export interface InstallmentsResponse {
  /** 毎月の分割払いの目安 (未設定は null) */
  threshold: number | null;
  plans: InstallmentSummary[];
}

/** 目安との比べ方: 目安まで 1 万円を切ったら near (黄)、超えたら over (赤) */
export const INSTALLMENT_MARGIN = 10_000;
export function installmentLevel(amount: number, threshold: number | null): 'normal' | 'near' | 'over' {
  if (!threshold || threshold <= 0) return 'normal';
  if (amount > threshold) return 'over';
  if (amount >= threshold - INSTALLMENT_MARGIN) return 'near';
  return 'normal';
}

