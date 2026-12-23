// MyKakeibo! の AI の機能:
// - analyze: 家計の集計 (集計値だけ) を読んで、傾向と節約のヒントを答える
// - categorize: 店名のルールに当たらなかった明細のカテゴリーを、店名と金額から判定する。
//   このときだけ店名と金額が Amazon Bedrock (Claude Haiku) に送られる (AI 分析は集計値だけ)。
//   自信があるときだけ明細に入れて確認済みにし、自信がないときは未確認のまま残す。
//   AI の判定は店名ルールとして覚えない (誤判定が固定化しないように)。手で直したときの学習は今まで通り
import { FAST_MODEL, type AskFn } from './ai.js';
import * as db from './db.js';
import { categoryLabel, yen } from './logic.js';

export interface AnalyzeInput {
  /** 画面で作った集計 (月ごと・カテゴリーごとの合計だけ。店名・メモ・日ごとの明細は含まない) */
  summary: string;
  /** 聞きたいこと (空なら、傾向と節約のヒント) */
  question: string;
}

export interface AnalyzeResult {
  text: string;
}

export const SUMMARY_MAX = 8000;
export const QUESTION_MAX = 300;

const SYSTEM = `あなたは家計の相談にのるアドバイザーです。使う人の家計簿アプリの集計 (月ごと・カテゴリーごとの合計) を読んで答えます。

決まり:
- 日本語で、やさしく、短めに (全部で 600 字くらいまで)。見出しは「■」、箇条書きは「・」を使い、Markdown の記号 (#、**、表) は使わない
- 数字は集計にあるものだけを使う。集計にない数字や、店・商品の名前を作らない。計算するときは、どの数字から出したかがわかるように書く
- まず全体の傾向を 2〜3 行で。次に、気になる点と、無理なくできる工夫を 3 つくらいまで
- 責める言い方はしない。投資・保険・ローンなど特定の金融商品はすすめない`;

export async function analyze(input: AnalyzeInput, ask: AskFn): Promise<AnalyzeResult> {
  const question = input.question || 'この集計をもとに、支出の傾向と、無理なく節約できそうなカテゴリーを教えてください。';
  const res = await ask({
    system: SYSTEM,
    prompt: `${input.summary}\n\n---\n聞きたいこと: ${question}`,
    maxTokens: 3000,
  });
  return { text: res.text };
}

// ---------- カテゴリー判定 ----------

export interface CategorizeInput {
  /** 判定する明細の id (店名・金額はワーカーが明細から読むので、依頼には入れない) */
  txId: string;
}

export interface CategorizeResult {
  /** 明細に入れたカテゴリー (入れなかったときは null) */
  categoryId: string | null;
  confidence: number;
  applied: boolean;
}

/** これ以上の自信があるときだけ自動で確定する。下回ったら未確認のまま残して手で決めてもらう */
export const CATEGORIZE_MIN_CONFIDENCE = 0.8;

const CATEGORIZE_SYSTEM = `あなたは家計簿の明細をカテゴリーに振り分ける係です。店名 (カード会社の通知の表記で、カタカナが崩れていることがあります) と金額から、与えられたカテゴリー一覧の中から最も合うものを 1 つ選びます。

決まり:
- 一覧にある id だけを選ぶ。どれにも合わない・店名から分からないときは categoryId を null にする
- 子カテゴリー (「親 > 子」) の方が具体的に合うときは子を選ぶ
- confidence は 0〜1 の自信度。店の種類がはっきり分かるときは 0.9 前後、推測の域を出ないときは 0.5 以下にする`;

export async function categorize(input: CategorizeInput, ask: AskFn, uid: string): Promise<CategorizeResult> {
  const tx = await db.getTransaction(uid, input.txId);
  // 消えた・すでに手で決められた明細は判定しない (お金もかからない)
  if (!tx || tx.confirmed || tx.categoryId || !tx.merchant) return { categoryId: null, confidence: 0, applied: false };
  const categories = (await db.listCategories(uid)).filter((c) => c.type === tx.type);
  if (!categories.length) return { categoryId: null, confidence: 0, applied: false };
  const list = categories.map((c) => `${c.id}: ${categoryLabel(c.id, categories)}`).join('\n');
  const res = await ask({
    system: CATEGORIZE_SYSTEM,
    prompt: `店名: ${tx.merchant}\n金額: ${yen(tx.amount)}\n種別: ${tx.type === 'income' ? '収入' : '支出'}\n\nカテゴリー一覧:\n${list}`,
    schema: {
      type: 'object',
      properties: {
        categoryId: { type: ['string', 'null'], enum: [...categories.map((c) => c.id), null] },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
      },
      required: ['categoryId', 'confidence'],
      additionalProperties: false,
    },
    maxTokens: 200,
    model: FAST_MODEL,
  });
  let parsed: { categoryId?: unknown; confidence?: unknown };
  try {
    parsed = JSON.parse(res.text) as typeof parsed;
  } catch {
    return { categoryId: null, confidence: 0, applied: false };
  }
  const categoryId = typeof parsed.categoryId === 'string' && categories.some((c) => c.id === parsed.categoryId) ? parsed.categoryId : null;
  const confidence = typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence) ? Math.min(1, Math.max(0, parsed.confidence)) : 0;
  if (!categoryId || confidence < CATEGORIZE_MIN_CONFIDENCE) return { categoryId: null, confidence, applied: false };
  // 判定の間に手で直されていたら applyAiCategory が上書きしない
  const applied = await db.applyAiCategory(uid, tx.id, categoryId);
  console.log('AI categorize', { categoryId, confidence, applied });
  return { categoryId: applied ? categoryId : null, confidence, applied };
}

/** ワーカーが kind で選ぶ。owner は依頼した人の sub */
export const AI_TASKS: Record<string, (input: unknown, ask: AskFn, owner: string) => Promise<unknown>> = {
  analyze: (input, ask) => analyze(input as AnalyzeInput, ask),
  categorize: (input, ask, owner) => categorize(input as CategorizeInput, ask, owner),
};
