// MyKakeibo! の AI の機能: 家計の集計 (集計値だけ) を読んで、傾向と節約のヒントを答える
import type { AskFn } from './ai.js';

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

/** ワーカーが kind で選ぶ */
export const AI_TASKS: Record<string, (input: unknown, ask: AskFn) => Promise<unknown>> = {
  analyze: (input, ask) => analyze(input as AnalyzeInput, ask),
};
