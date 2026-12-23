// DynamoDB をメモリ上の簡易版に差し替えて、API を通しで動かすテスト
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { runJob } from '../src/ai-worker.js';
import type { AiJobView } from '../src/ai-jobs.js';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { handler } from '../src/handler.js';
import type { Category, CreatedToken, Rule, ShortcutResult, Transaction } from '../src/types.js';
import { clearAccessCache } from '../src/access.js';

type Item = Record<string, unknown> & { PK: string; SK: string };
const store = new Map<string, Item>();
const key = (k: { PK: unknown; SK: unknown }) => `${k.PK}|${k.SK}`;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(DynamoDBDocumentClient.prototype as any).send = async function (cmd: { constructor: { name: string }; input: any }) {
  const i = cmd.input;
  switch (cmd.constructor.name) {
    case 'GetCommand':
      return { Item: structuredClone(store.get(key(i.Key))) };
    case 'PutCommand':
      if (i.ConditionExpression?.includes('attribute_not_exists') && store.has(key(i.Item))) {
        const { ConditionalCheckFailedException } = await import('@aws-sdk/client-dynamodb');
        throw new ConditionalCheckFailedException({ message: 'exists', $metadata: {} });
      }
      store.set(key(i.Item), structuredClone(i.Item));
      return {};
    case 'DeleteCommand':
      store.delete(key(i.Key));
      return {};
    case 'UpdateCommand': {
      const it = store.get(key(i.Key));
      const n = i.ExpressionAttributeNames ?? {};
      const v = i.ExpressionAttributeValues ?? {};
      if (i.Key.PK === 'AIUSE') {
        // AI の 1 日の回数
        const count = (it?.count as number | undefined) ?? 0;
        if (count >= v[':limit']) {
          const { ConditionalCheckFailedException } = await import('@aws-sdk/client-dynamodb');
          throw new ConditionalCheckFailedException({ message: 'limit', $metadata: {} });
        }
        store.set(key(i.Key), { ...i.Key, count: count + 1, ttl: v[':ttl'] });
        return {};
      }
      if (i.Key.PK === 'AIJOB') {
        // AI の依頼が終わった
        const next: Item = { ...it!, [n['#s']]: v[':s'], [n['#r']]: v[':r'], [n['#m']]: v[':m'] };
        delete next[n['#i']];
        store.set(key(i.Key), next);
        return {};
      }
      if (typeof i.Key.SK === 'string' && i.Key.SK.startsWith('TX#')) {
        // AI カテゴリー判定の条件付き更新 (未確認・未分類のときだけ入る)
        if (!it || it.confirmed !== false || (it.categoryId !== null && it.categoryId !== undefined)) {
          const { ConditionalCheckFailedException } = await import('@aws-sdk/client-dynamodb');
          throw new ConditionalCheckFailedException({ message: 'condition', $metadata: {} });
        }
        store.set(key(i.Key), { ...it, categoryId: v[':cat'], confirmed: true });
        return {};
      }
      if (it) it.lastUsedAt = v[':t'];
      return {};
    }
    case 'QueryCommand': {
      const pk = i.ExpressionAttributeValues[':pk'];
      const sk = i.ExpressionAttributeValues[':sk'];
      const Items = [...store.values()]
        .filter((x) => x.PK === pk && x.SK.startsWith(sk))
        .sort((a, b) => (a.SK < b.SK ? -1 : 1))
        .map((x) => structuredClone(x));
      return { Items };
    }
    case 'BatchWriteCommand':
      for (const reqs of Object.values(i.RequestItems) as { PutRequest: { Item: Item } }[][]) {
        for (const r of reqs) store.set(key(r.PutRequest.Item), structuredClone(r.PutRequest.Item));
      }
      return {};
    case 'TransactWriteCommand':
      for (const t of i.TransactItems) {
        if (t.Put) store.set(key(t.Put.Item), structuredClone(t.Put.Item));
        if (t.Delete) store.delete(key(t.Delete.Key));
      }
      return {};
    default:
      throw new Error(`未対応: ${cmd.constructor.name}`);
  }
};

const USER = 'user-a';

// ---- AI のワーカー Lambda の起動は記録だけする ----
const invoked: string[] = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(LambdaClient.prototype as any).send = async (cmd: { input: { Payload: Uint8Array } }) => {
  invoked.push((JSON.parse(Buffer.from(cmd.input.Payload).toString()) as { jobId: string }).jobId);
  return {};
};

// ---- Cognito (ショートカットのトークンの持ち主が今も使えるか) ----
/** sub → 状態。ここにない人は「使える」 */
const cognitoUsers = new Map<string, { enabled: boolean; groups: string[] } | 'error'>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(CognitoIdentityProviderClient.prototype as any).send = async (cmd: { constructor: { name: string }; input: { Filter?: string; Username?: string } }) => {
  const sub = cmd.input.Username ?? cmd.input.Filter!.match(/"(.*)"/)![1]!;
  const u = cognitoUsers.get(sub) ?? { enabled: true, groups: ['app-kakeibo'] };
  if (u === 'error') throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' });
  if (cmd.constructor.name === 'AdminListGroupsForUserCommand') return { Groups: u.groups.map((GroupName) => ({ GroupName })) };
  return { Users: [{ Username: sub, Enabled: u.enabled }] };
};

async function call<T>(
  routeKey: string,
  opts: { body?: unknown; path?: Record<string, string>; query?: Record<string, string>; token?: string; user?: string | null } = {},
): Promise<{ status: number; body: T }> {
  const event = {
    routeKey,
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    isBase64Encoded: false,
    pathParameters: opts.path,
    queryStringParameters: opts.query,
    requestContext: opts.user === null ? {} : { authorizer: { jwt: { claims: { sub: opts.user ?? USER, 'cognito:groups': '[app-kakeibo]' } } } },
  } as unknown as APIGatewayProxyEventV2;
  const res = (await handler(event)) as APIGatewayProxyStructuredResultV2;
  return { status: res.statusCode!, body: JSON.parse(res.body as string) as T };
}

async function issueToken(user = USER): Promise<string> {
  const r = await call<CreatedToken>('POST /tokens', { body: { name: 'iPhone' }, user });
  assert.equal(r.status, 201);
  return r.body.token;
}

beforeEach(() => {
  store.clear();
  invoked.length = 0;
  cognitoUsers.clear();
  clearAccessCache();
});

test('初回アクセスで既定のカテゴリーが作られる', async () => {
  const r = await call<Category[]>('GET /categories');
  assert.equal(r.status, 200);
  assert.ok(r.body.some((c) => c.id === 'food-eatout' && c.parentId === 'food'));
  const again = await call<Category[]>('GET /categories');
  assert.equal(again.body.length, r.body.length); // 二重に作られない
});

test('Apple Pay のショートカット: ルールに当たれば確定、当たらなければ未確認', async () => {
  const token = await issueToken();

  const hit = await call<ShortcutResult>('POST /shortcut/transactions', {
    token,
    user: null,
    body: { amount: '¥1,234', merchant: 'セブン-イレブン 渋谷店', card: 'Suica以外のカード' },
  });
  assert.equal(hit.status, 201);
  assert.equal(hit.body.amount, 1234);
  assert.equal(hit.body.category, '食費 > 食料品');
  assert.ok(hit.body.confirmed);
  assert.match(hit.body.message, /¥1,234.*食費 > 食料品/);

  const miss = await call<ShortcutResult>('POST /shortcut/transactions', {
    token,
    user: null,
    body: { amount: '¥880', merchant: '町の定食屋' },
  });
  assert.equal(miss.body.category, '未分類');
  assert.equal(miss.body.confirmed, false);
  assert.equal(miss.body.aiPending, true); // ルールに当たらないので AI 判定を依頼する
  assert.equal(invoked.length, 1); // ルールに当たった 1 件目では依頼していない

  const inbox = await call<Transaction[]>('GET /transactions', { query: { unconfirmed: '1' } });
  assert.deepEqual(inbox.body.map((t) => t.merchant), ['町の定食屋']);
  assert.equal(inbox.body[0]!.payment, 'other');

  // 未確認の明細のカテゴリーを決めると、店名がルールとして記憶される
  const tx = inbox.body[0]!;
  const fixed = await call<Transaction>('PUT /transactions/{id}', {
    path: { id: tx.id },
    body: { ...tx, categoryId: 'food-eatout' },
  });
  assert.equal(fixed.status, 200);
  assert.ok(fixed.body.confirmed);
  const rules = await call<Rule[]>('GET /rules');
  assert.ok(rules.body.some((r) => r.keyword === '町の定食屋' && r.categoryId === 'food-eatout' && r.auto));

  const next = await call<ShortcutResult>('POST /shortcut/transactions', {
    token,
    user: null,
    body: { amount: '¥900', merchant: '町の定食屋' },
  });
  assert.equal(next.body.category, '食費 > 外食');
});

test('手入力用ショートカット: カテゴリー一覧と、名前・支払方法の指定', async () => {
  const token = await issueToken();
  const list = await call<string[]>('GET /shortcut/categories', { token, user: null });
  assert.ok(list.body.includes('食費 > カフェ'));
  assert.ok(!list.body.includes('給与'));

  const r = await call<ShortcutResult>('POST /shortcut/transactions', {
    token,
    user: null,
    body: { amount: 500, category: '食費 > カフェ', payment: 'QR決済' },
  });
  assert.ok(r.body.confirmed);
  const month = (await call<Transaction[]>('GET /transactions', { query: { month: r.body.id.slice(0, 7) } })).body;
  assert.equal(month.find((t) => t.id === r.body.id)?.payment, 'qr');
});

test('トークンがない・無効・削除済みなら記録できない', async () => {
  assert.equal((await call('POST /shortcut/transactions', { user: null, body: { amount: 1 } })).status, 401);
  assert.equal((await call('POST /shortcut/transactions', { token: 'kb_nope', user: null, body: { amount: 1 } })).status, 401);
  const token = await issueToken();
  const [info] = (await call<{ id: string }[]>('GET /tokens')).body;
  assert.ok(!('hash' in info!)); // ハッシュは画面に返さない
  await call('DELETE /tokens/{id}', { path: { id: info!.id } });
  assert.equal((await call('POST /shortcut/transactions', { token, user: null, body: { amount: 1 } })).status, 401);
});

test('ユーザーごとにデータが分かれている', async () => {
  await call('POST /transactions', { body: { amount: 1000, date: '2026-11-01', categoryId: 'daily' } });
  const other = await call<Transaction[]>('GET /transactions', { query: { month: '2026-11' }, user: 'user-b' });
  assert.equal(other.body.length, 0);
  const tokenB = await issueToken('user-b');
  await call('POST /shortcut/transactions', { token: tokenB, user: null, body: { amount: 1, date: '2026-11-02' } });
  const mine = await call<Transaction[]>('GET /transactions', { query: { month: '2026-11' } });
  assert.equal(mine.body.length, 1);
});

test('日付を変えると別の月に移り、カテゴリー削除で明細が付け替わる', async () => {
  const created = await call<Transaction>('POST /transactions', {
    body: { amount: '2,000', date: '2026-10-31', categoryId: 'food-cafe', merchant: 'カフェ' },
  });
  assert.equal(created.body.amount, 2000);
  const moved = await call<Transaction>('PUT /transactions/{id}', {
    path: { id: created.body.id },
    body: { ...created.body, date: '2026-11-01' },
  });
  assert.ok(moved.body.id.startsWith('2026-11-01_'));
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2026-10' } })).body.length, 0);

  assert.equal((await call('DELETE /categories/{id}', { path: { id: 'food' } })).status, 400); // 子があるので不可
  await call('DELETE /categories/{id}', { path: { id: 'food-cafe' }, query: { moveTo: 'food' } });
  const [tx] = (await call<Transaction[]>('GET /transactions', { query: { month: '2026-11' } })).body;
  assert.equal(tx!.categoryId, 'food');
});

test('入力のチェック', async () => {
  assert.equal((await call('POST /transactions', { body: { amount: '' } })).status, 400);
  assert.equal((await call('POST /transactions', { body: { amount: 100, categoryId: 'nope' } })).status, 400);
  assert.equal((await call('GET /transactions', { query: { month: '2026/11' } })).status, 400);
  assert.equal((await call('POST /categories', { body: { name: '孫', parentId: 'food-cafe' } })).status, 400);
  assert.equal((await call('GET /categories', { user: null })).status, 401);
});

test('立て替え: 受け取った額を後から登録し、差額が自分の負担になる', async () => {
  const created = await call<Transaction>('POST /transactions', {
    body: { amount: 6000, date: '2026-11-03', categoryId: 'social', merchant: '居酒屋', advance: true },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.advance, true);
  assert.equal(created.body.received, null);

  const open = await call<Transaction[]>('GET /transactions', { query: { advance: 'open' } });
  assert.deepEqual(open.body.map((t) => t.id), [created.body.id]);

  assert.equal(
    (await call('PUT /transactions/{id}', { path: { id: created.body.id }, body: { ...created.body, received: 7000 } })).status,
    400,
  );
  const settled = await call<Transaction>('PUT /transactions/{id}', {
    path: { id: created.body.id },
    body: { ...created.body, received: '4,000' },
  });
  assert.equal(settled.body.received, 4000);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { advance: 'open' } })).body.length, 0);

  // 収入には立て替えを付けられない
  const income = await call<Transaction>('POST /transactions', { body: { amount: 100, type: 'income', advance: true } });
  assert.equal(income.body.advance, false);
});

test('W-SSO のアカウントのうち、admin か app-kakeibo グループの人だけが使える', async () => {
  const status = async (groups: unknown) =>
    ((await handler({
      routeKey: 'GET /categories',
      headers: {},
      isBase64Encoded: false,
      requestContext: { authorizer: { jwt: { claims: { sub: USER, ...(groups === undefined ? {} : { 'cognito:groups': groups }) } } } },
    } as unknown as APIGatewayProxyEventV2)) as APIGatewayProxyStructuredResultV2).statusCode;
  assert.equal(await status(undefined), 403);
  assert.equal(await status('[app-smart-home]'), 403);
  assert.equal(await status('[app-kakeibo]'), 200);
  assert.equal(await status('[admin]'), 200);
});

test('カード会社の利用通知メールを記録し、同じメールは二重に記録しない', async () => {
  const token = await issueToken();
  const text = '【ご利用日時(日本時間)】　2026/11/16 13:12\n【ご利用金額】　2,060円\n【ご利用先】　スターバツクス　シブヤテン';
  const first = await call<ShortcutResult>('POST /shortcut/mail', { token, user: null, body: { text } });
  assert.equal(first.status, 201);
  assert.equal(first.body.amount, 2060);
  assert.equal(first.body.category, '食費 > カフェ'); // 既定のルール「スターバックス」に当たる
  const again = await call<ShortcutResult>('POST /shortcut/mail', { token, user: null, body: { text } });
  assert.equal(again.status, 200);
  assert.match(again.body.message, /記録済み/);
  const month = await call<Transaction[]>('GET /transactions', { query: { month: '2026-11' } });
  assert.equal(month.body.filter((t) => t.source === 'mail').length, 1);
  assert.equal(month.body[0]!.payment, 'card');

  const notUsage = await call<{ message: string }>('POST /shortcut/mail', { token, user: null, body: { text: 'キャンペーンのお知らせ' } });
  assert.equal(notUsage.status, 200);
  assert.match(notUsage.body.message, /記録しませんでした/);
  const empty = await call<{ message: string }>('POST /shortcut/mail', { token, user: null, body: {} });
  assert.equal(empty.status, 200);
  assert.match(empty.body.message, /本文が空/);
  // 一覧 (複数のメール) の形で届いても読む
  const asList = await call<ShortcutResult>('POST /shortcut/mail', { token, user: null, body: { text: [text.replace('2,060', '1,500')] } });
  assert.equal(asList.body.amount, 1500);
  // 項目名が message でも受け付ける
  const byMessage = await call<ShortcutResult>('POST /shortcut/mail', {
    token,
    user: null,
    body: { message: text.replace('2,060', '980') },
  });
  assert.equal(byMessage.body.amount, 980);
  assert.equal((await call('POST /shortcut/mail', { user: null, body: { text } })).status, 401);
});

test('トークンは本文の token 項目や URL でも渡せる', async () => {
  const token = await issueToken();
  const text = '【ご利用日時(日本時間)】 2026/11/16 13:12\n【ご利用金額】 800円\n【ご利用先】 テスト';
  const inBody = await call<ShortcutResult>('POST /shortcut/mail', { user: null, body: { token, text } });
  assert.equal(inBody.status, 201);
  const res = await handler({
    routeKey: 'GET /shortcut/categories',
    headers: {},
    isBase64Encoded: false,
    queryStringParameters: { token },
    requestContext: {},
  } as unknown as APIGatewayProxyEventV2);
  assert.equal((res as APIGatewayProxyStructuredResultV2).statusCode, 200);
});

test('waripo が作った明細は、カテゴリーを直しても店名ルールとして覚えない', async () => {
  await call('GET /categories'); // 既定のカテゴリーを作る
  store.set(`USER#${USER}|TX#2026-11-14#wp1`, {
    PK: `USER#${USER}`, SK: 'TX#2026-11-14#wp1', id: '2026-11-14_wp1', date: '2026-11-14', type: 'expense', amount: 3000,
    categoryId: 'food-eatout', payment: 'other', merchant: '居酒屋とり吉', memo: 'waripoから自動登録', source: 'waripo',
    confirmed: true, split: { entryId: 'e1', role: 'partner' }, createdAt: '',
  });
  const [tx] = (await call<Transaction[]>('GET /transactions', { query: { month: '2026-11' } })).body;
  const r = await call<Transaction>('PUT /transactions/{id}', { path: { id: tx!.id }, body: { ...tx, categoryId: 'food-cafe' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.categoryId, 'food-cafe');
  assert.deepEqual(r.body.split, { entryId: 'e1', role: 'partner' }); // 割り勘の印は残る
  const rules = await call<Rule[]>('GET /rules');
  assert.ok(!rules.body.some((rule) => rule.keyword === '居酒屋とり吉'));
});

test('旅行費用にした明細 (mappy) は金額・日付を変えられず、削除もできない。mappy の明細は店名ルールにしない', async () => {
  await call('GET /categories');
  const trip = { app: 'mappy', tripId: 't1', tripName: '沖縄', expenseId: 'kb1' };
  store.set(`USER#${USER}|TX#2026-11-20#tr1`, {
    PK: `USER#${USER}`, SK: 'TX#2026-11-20#tr1', id: '2026-11-20_tr1', date: '2026-11-20', type: 'expense', amount: 36000,
    categoryId: 'food-eatout', payment: 'card', merchant: 'ホテル', memo: '', source: 'manual', confirmed: true, trip, createdAt: '',
  });
  store.set(`USER#${USER}|TX#2026-11-20#mp1`, {
    PK: `USER#${USER}`, SK: 'TX#2026-11-20#mp1', id: '2026-11-20_mp1', date: '2026-11-20', type: 'expense', amount: 12000,
    categoryId: null, payment: 'other', merchant: 'ホテル', memo: 'mappy「沖縄」の負担分', source: 'mappy', confirmed: false, createdAt: '',
  });
  const list = (await call<Transaction[]>('GET /transactions', { query: { month: '2026-11' } })).body;
  const original = list.find((t) => t.id === '2026-11-20_tr1')!;
  const r = await call<Transaction>('PUT /transactions/{id}', {
    path: { id: original.id },
    body: { ...original, amount: 1, date: '2026-11-21', advance: true, categoryId: 'food-cafe', merchant: 'ホテルA' },
  });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.amount, r.body.date, r.body.advance, r.body.categoryId, r.body.merchant], [36000, '2026-11-20', false, 'food-cafe', 'ホテルA']);
  assert.deepEqual(r.body.trip, trip);
  // 画面から trip を付けることはできない
  const share = list.find((t) => t.id === '2026-11-20_mp1')!;
  const s = await call<Transaction>('PUT /transactions/{id}', { path: { id: share.id }, body: { ...share, categoryId: 'food-cafe', trip, amount: 1, date: '2026-11-01', type: 'income' } });
  assert.equal(s.body.trip, undefined);
  // mappy が入れた負担分も、金額・日付・収支は mappy で決まる
  assert.deepEqual([s.body.amount, s.body.date, s.body.type, s.body.categoryId], [12000, '2026-11-20', 'expense', 'food-cafe']);
  assert.ok(!(await call<Rule[]>('GET /rules')).body.some((rule) => rule.keyword === 'ホテル'));
  const d = await call<{ message: string }>('DELETE /transactions/{id}', { path: { id: original.id } });
  assert.equal(d.status, 400);
  assert.match(d.body.message, /旅行費用から戻す/);
});

test('通知: 端末を登録すると、メールから記録したときに通知が届く (設定でオフにできる・消えた端末は削除)', async () => {
  const { setSender } = await import('../src/push.js');
  const sent: { endpoint: string; payload: { title: string; body: string; url: string } }[] = [];
  let failWith = 0;
  setSender(async (sub, payload) => {
    if (failWith) throw Object.assign(new Error('gone'), { statusCode: failWith });
    sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    return { statusCode: 201 };
  });

  const info = await call<{ publicKey: string; settings: { mail: boolean; waripo: boolean }; devices: number }>('GET /push');
  assert.ok(info.body.publicKey.length > 40); // 鍵は最初に自動で作られる
  assert.deepEqual(info.body.settings, { mail: true, waripo: true });
  assert.equal((await call<{ publicKey: string }>('GET /push')).body.publicKey, info.body.publicKey); // 作り直さない

  const subscription = { endpoint: 'https://web.push.apple.com/abc', keys: { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) } };
  assert.equal((await call('POST /push/subscriptions', { body: { subscription: { endpoint: 'http://x' } } })).status, 400);
  assert.equal((await call('POST /push/subscriptions', { body: { subscription, device: 'iPhone' } })).status, 201);
  assert.equal((await call<{ devices: number }>('GET /push')).body.devices, 1);
  assert.equal((await call<{ sent: number }>('POST /push/test')).body.sent, 1);

  const token = await issueToken();
  const mail = (amount: string, merchant: string) => `【ご利用日時(日本時間)】 2026/11/16 13:12\n【ご利用金額】 ${amount}円\n【ご利用先】 ${merchant}`;
  sent.length = 0;
  await call('POST /shortcut/mail', { token, user: null, body: { text: mail('2,060', '町の定食屋') } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.payload.title, 'MyKakeibo! に記録しました');
  assert.match(sent[0]!.payload.body, /¥2,060 町の定食屋・カテゴリーは AI が判定中です/);
  assert.equal(sent[0]!.payload.url, '/?tab=inbox');
  // 記録済みのメールが再送されても、通知しない
  await call('POST /shortcut/mail', { token, user: null, body: { text: mail('2,060', '町の定食屋') } });
  assert.equal(sent.length, 1);

  // 設定でオフ
  await call('PUT /push/settings', { body: { mail: false, waripo: true } });
  await call('POST /shortcut/mail', { token, user: null, body: { text: mail('500', 'パン屋') } });
  assert.equal(sent.length, 1);
  await call('PUT /push/settings', { body: { mail: true, waripo: true } });

  // 端末側で通知をやめていた (410) → 登録を消す。記録そのものは成功する
  failWith = 410;
  const r = await call('POST /shortcut/mail', { token, user: null, body: { text: mail('700', '本屋') } });
  assert.equal(r.status, 201);
  assert.equal((await call<{ devices: number }>('GET /push')).body.devices, 0);
});

test('利用通知メールの読み取りテスト (記録はしない)', async () => {
  const ok = await call<{ ok: boolean; amount: number; merchant: string }>('POST /mail/preview', { body: { text: '◇利用日：2026/11/20 19:05\n◇利用先：セブン－イレブン\n◇利用金額：1,280円' } });
  assert.deepEqual([ok.body.ok, ok.body.amount, ok.body.merchant], [true, 1280, 'セブン-イレブン']);
  const ng = await call<{ ok: boolean; message: string }>('POST /mail/preview', { body: { text: 'キャンペーンのお知らせ' } });
  assert.equal(ng.body.ok, false);
  assert.equal((await call('POST /mail/preview', { body: { text: '' } })).status, 400);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2026-11' } })).body.length, 0);
});

test('分割払い: 回数分の明細を作り、カテゴリーはほかの回にも反映、繰り上げ返済、まとめて削除', async () => {
  const created = await call<Transaction>('POST /transactions', {
    body: { type: 'expense', amount: 100_000, date: '2026-11-15', categoryId: 'food', payment: 'card', merchant: 'ヨドバシ', installment: { count: 10, start: 'next' } },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.date, '2026-12-15'); // 来月から
  assert.deepEqual(created.body.installment, { planId: created.body.installment!.planId, index: 1, count: 10 });
  const planId = created.body.installment!.planId;

  const dec = (await call<Transaction[]>('GET /transactions', { query: { month: '2026-12' } })).body;
  const sep = (await call<Transaction[]>('GET /transactions', { query: { month: '2027-09' } })).body;
  assert.deepEqual([dec.length, dec[0]!.amount, sep[0]!.installment!.index], [1, 10_000, 10]);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2026-11' } })).body.length, 0);

  // 1 つの回のカテゴリーを直すと、ほかの回も変わる。金額と日付は変えられない
  const r = await call<Transaction>('PUT /transactions/{id}', { path: { id: dec[0]!.id }, body: { ...dec[0], categoryId: 'daily', amount: 1, date: '2026-12-01' } });
  assert.deepEqual([r.body.categoryId, r.body.amount, r.body.date], ['daily', 10_000, '2026-12-15']);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2027-09' } })).body[0]!.categoryId, 'daily');

  // 1 回分だけは削除できない
  assert.equal((await call('DELETE /transactions/{id}', { path: { id: dec[0]!.id } })).status, 400);

  type Res = { threshold: number | null; plans: { id: string; count: number; schedule: unknown[]; paidOffAt?: number; remainingAmount: number }[] };
  let list = await call<Res>('GET /installments');
  assert.deepEqual([list.body.threshold, list.body.plans.length, list.body.plans[0]!.schedule.length], [null, 1, 10]);

  // 4 回目 (2027-03) で繰り上げ返済: 4 回目が残り 7 回分になり、5 回目以降は消える
  const p = await call<{ schedule: { amount: number }[]; paidOffAt: number }>('POST /installments/{id}/payoff', { path: { id: planId }, body: { index: 4 } });
  assert.equal(p.status, 200);
  assert.deepEqual([p.body.schedule.length, p.body.schedule[3]!.amount, p.body.paidOffAt], [4, 70_000, 4]);
  const mar = (await call<Transaction[]>('GET /transactions', { query: { month: '2027-03' } })).body[0]!;
  assert.deepEqual([mar.amount, mar.installment!.payoff], [70_000, true]);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2027-04' } })).body.length, 0);
  assert.equal((await call('POST /installments/{id}/payoff', { path: { id: planId }, body: { index: 9 } })).status, 400);

  // 目安
  assert.equal((await call<{ threshold: number }>('PUT /installments/settings', { body: { threshold: '¥30,000' } })).body.threshold, 30_000);
  list = await call<Res>('GET /installments');
  assert.equal(list.body.threshold, 30_000);
  assert.equal((await call<{ threshold: null }>('PUT /installments/settings', { body: { threshold: '' } })).body.threshold, null);

  // 入力のチェック
  assert.equal((await call('POST /transactions', { body: { type: 'income', amount: 1000, installment: { count: 3 } } })).status, 400);
  assert.equal((await call('POST /transactions', { body: { type: 'expense', amount: 1000, installment: { count: 61 } } })).status, 400);
  assert.equal((await call('POST /transactions', { body: { type: 'expense', amount: 1000, advance: true, installment: { count: 3 } } })).status, 400);

  // まとめて削除
  assert.equal((await call('DELETE /installments/{id}', { path: { id: planId } })).status, 200);
  assert.equal((await call<Res>('GET /installments')).body.plans.length, 0);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2026-12' } })).body.length, 0);
});

test('ショートカット: 停止・権限を外された人のトークンは使えない。Cognito に聞けないときは通す', async () => {
  const token = await issueToken();
  const send = () => call('GET /shortcut/categories', { token, user: null });
  assert.equal((await send()).status, 200);
  cognitoUsers.set(USER, { enabled: true, groups: ['app-mytask'] }); // MyKakeibo! の権限を外した
  clearAccessCache();
  assert.equal((await send()).status, 403);
  cognitoUsers.set(USER, { enabled: false, groups: ['app-kakeibo'] }); // 停止した
  clearAccessCache();
  assert.equal((await send()).status, 403);
  cognitoUsers.set(USER, { enabled: true, groups: ['admin'] });
  clearAccessCache();
  assert.equal((await send()).status, 200);
  cognitoUsers.set(USER, 'error'); // Cognito の障害: カードのメールなどの記録を落とさないように通す
  clearAccessCache();
  assert.equal((await send()).status, 200);
});

test('スキップ払い: 支払う月に移し、買った日を覚えておく。やめると戻る。二重にずらさない', async () => {
  const base = { type: 'expense', amount: 5000, categoryId: 'food', payment: 'card', merchant: 'ニトリ', memo: '' };
  const c = await call<Transaction>('POST /transactions', { body: { ...base, date: '2026-12-05', skip: { month: '2027-02' } } });
  assert.equal(c.status, 201);
  assert.deepEqual([c.body.date, c.body.skip], ['2027-02-05', { purchaseDate: '2026-12-05', month: '2027-02' }]);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2026-12' } })).body.length, 0);

  // 古い画面のように、明細をそのまま送り返しても (移した後の日付)、二重にずれない
  const kept = await call<Transaction>('PUT /transactions/{id}', { path: { id: c.body.id }, body: { ...c.body, categoryId: 'daily' } });
  assert.deepEqual([kept.body.date, kept.body.skip?.purchaseDate, kept.body.categoryId], ['2027-02-05', '2026-12-05', 'daily']);
  // skip を送らなければ、スキップ払いを続ける
  const { skip: _s, ...noSkip } = kept.body;
  const kept2 = await call<Transaction>('PUT /transactions/{id}', { path: { id: kept.body.id }, body: noSkip });
  assert.equal(kept2.body.date, '2027-02-05');

  // 月を変える (date は買った日)
  const moved = await call<Transaction>('PUT /transactions/{id}', { path: { id: kept2.body.id }, body: { ...base, date: '2026-12-05', skip: { month: '2027-03' } } });
  assert.deepEqual([moved.body.date, moved.body.skip?.month], ['2027-03-05', '2027-03']);

  // やめると買った日に戻る
  const back = await call<Transaction>('PUT /transactions/{id}', { path: { id: moved.body.id }, body: { ...base, date: '2026-12-05', skip: null } });
  assert.deepEqual([back.body.date, back.body.skip], ['2026-12-05', undefined]);

  // 入力のチェック: 同じ月・13 か月先・収入・分割払いと一緒
  assert.equal((await call('POST /transactions', { body: { ...base, date: '2026-12-05', skip: { month: '2026-12' } } })).status, 400);
  assert.equal((await call('POST /transactions', { body: { ...base, date: '2026-12-05', skip: { month: '2028-01' } } })).status, 400);
  assert.equal((await call('POST /transactions', { body: { ...base, type: 'income', date: '2026-12-05', skip: { month: '2027-01' } } })).status, 400);
  assert.equal((await call('POST /transactions', { body: { ...base, date: '2026-12-05', skip: { month: '2027-01' }, installment: { count: 3 } } })).status, 400);

  // waripo で割り勘にした明細は、スキップ払いにできない
  const s = await call<Transaction>('POST /transactions', { body: { ...base, date: '2026-12-06' } });
  store.get(`USER#${USER}|TX#2026-12-06#${s.body.id.split('_')[1]}`)!.split = { entryId: 'e', role: 'payer', otherShare: 2500 };
  assert.equal((await call('PUT /transactions/{id}', { path: { id: s.body.id }, body: { ...base, date: '2026-12-06', skip: { month: '2027-01' } } })).status, 400);
});

test('スキップ払いにした利用通知メールの明細は、同じメールがもう一度届いても二重に記録しない', async () => {
  const token = await issueToken();
  const text = '【ご利用日時(日本時間)】 2026/12/05 13:12\n【ご利用金額】 3,300円\n【ご利用先】 ユニクロ';
  const first = await call<ShortcutResult>('POST /shortcut/mail', { token, user: null, body: { text } });
  const tx = (await call<Transaction[]>('GET /transactions', { query: { month: '2026-12' } })).body.find((t) => t.id === first.body.id)!;
  await call('PUT /transactions/{id}', { path: { id: tx.id }, body: { ...tx, skip: { month: '2027-02' } } });
  const again = await call<ShortcutResult>('POST /shortcut/mail', { token, user: null, body: { text } });
  assert.equal(again.status, 200);
  assert.match(again.body.message, /記録済み/);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2026-12' } })).body.length, 0);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2027-02' } })).body.length, 1);
});

test('AI 分析: 集計だけを送り、結果は本人だけが見られる。1 日 10 回まで', async () => {
  assert.equal((await call('POST /ai/analyze', { body: { summary: '' } })).status, 400);
  assert.equal((await call('POST /ai/analyze', { body: { summary: 'あ'.repeat(8001) } })).status, 400);

  const started = await call<AiJobView>('POST /ai/analyze', { body: { summary: '# 家計の集計\n| 月 | 支出 |', question: '外食を減らすには?' } });
  assert.equal(started.status, 202);
  assert.deepEqual(invoked, [started.body.id]);
  assert.equal((await call('GET /ai/jobs/{id}', { path: { id: started.body.id }, user: 'user-b' })).status, 404);

  let prompt = '';
  await runJob(started.body.id, async (input) => {
    prompt = input.prompt;
    return { text: '■ 全体の傾向\n・外食が多めです', model: 'test', inputTokens: 1, outputTokens: 1 };
  });
  assert.match(prompt, /家計の集計/);
  assert.match(prompt, /外食を減らすには/);
  const done = await call<AiJobView<{ text: string }>>('GET /ai/jobs/{id}', { path: { id: started.body.id } });
  assert.equal(done.body.status, 'done');
  assert.match(done.body.result!.text, /外食が多め/);
  assert.equal(store.get(`AIJOB|${started.body.id}`)?.input, undefined); // 集計は残さない

  for (let i = 1; i < 10; i++) assert.equal((await call('POST /ai/analyze', { body: { summary: 'x' } })).status, 202);
  const over = await call<{ message: string }>('POST /ai/analyze', { body: { summary: 'x' } });
  assert.equal(over.status, 429);
  assert.match(over.body.message, /1 日 10 回/);
});

test('AI カテゴリー判定: 自信があれば確定し、なければ未確認のまま。ルールは覚えない', async () => {
  const token = await issueToken();
  const ask = (categoryId: string | null, confidence: number) => async (input: { prompt: string; model?: string }) => {
    assert.match(input.prompt, /町の定食屋/);
    assert.match(input.prompt, /food-eatout: 食費 > 外食/);
    assert.equal(input.model, 'anthropic.claude-haiku-5-5');
    return { text: JSON.stringify({ categoryId, confidence }), model: 'test', inputTokens: 1, outputTokens: 1 };
  };

  // 自信あり → カテゴリーが入って確認済みになる。ただし店名ルールは作られない
  const r = await call<ShortcutResult>('POST /shortcut/transactions', { token, user: null, body: { amount: 880, merchant: '町の定食屋' } });
  assert.equal(r.body.aiPending, true);
  await runJob(invoked[0]!, ask('food-eatout', 0.92));
  const month = (await call<Transaction[]>('GET /transactions', { query: { month: r.body.id.slice(0, 7) } })).body;
  const tx = month.find((t) => t.id === r.body.id)!;
  assert.equal(tx.categoryId, 'food-eatout');
  assert.equal(tx.confirmed, true);
  assert.ok(!(await call<Rule[]>('GET /rules')).body.some((x) => x.keyword === '町の定食屋'));

  // 自信なし → 未分類・未確認のまま
  const r2 = await call<ShortcutResult>('POST /shortcut/transactions', { token, user: null, body: { amount: 500, merchant: '町の定食屋' } });
  await runJob(invoked[1]!, ask('food-eatout', 0.4));
  const inbox = await call<Transaction[]>('GET /transactions', { query: { unconfirmed: '1' } });
  assert.deepEqual(inbox.body.map((t) => t.id), [r2.body.id]);
  assert.equal(inbox.body[0]!.categoryId, null);

  // 判定を待つ間に手で直されていたら、AI の判定で上書きしない
  const r3 = await call<ShortcutResult>('POST /shortcut/transactions', { token, user: null, body: { amount: 600, merchant: '町の定食屋' } });
  const before = (await call<Transaction[]>('GET /transactions', { query: { unconfirmed: '1' } })).body.find((t) => t.id === r3.body.id)!;
  await call('PUT /transactions/{id}', { path: { id: r3.body.id }, body: { ...before, categoryId: 'daily' } });
  let asked = false;
  await runJob(invoked[2]!, async () => {
    asked = true;
    return { text: JSON.stringify({ categoryId: 'food-eatout', confidence: 0.99 }), model: 'test', inputTokens: 1, outputTokens: 1 };
  });
  assert.equal(asked, false); // 確認済みなら AI 自体を呼ばない
  const after = (await call<Transaction[]>('GET /transactions', { query: { month: r3.body.id.slice(0, 7) } })).body.find((t) => t.id === r3.body.id)!;
  assert.equal(after.categoryId, 'daily');
});

test('記録済みの明細 (利用通知メール) を、あとから分割払いにする。同じメールがもう一度届いても二重に記録しない', async () => {
  const token = await issueToken();
  const text = '【ご利用日時(日本時間)】 2026/12/10 18:00\n【ご利用金額】 90,000円\n【ご利用先】 ビックカメラ';
  const first = await call<ShortcutResult>('POST /shortcut/mail', { token, user: null, body: { text } });
  const tx = (await call<Transaction[]>('GET /transactions', { query: { month: '2026-12' } })).body.find((t) => t.id === first.body.id)!;

  // 画面と同じ中身 (カテゴリーも一緒に決める) + 回数
  const r = await call<Transaction>('POST /transactions/{id}/installment', {
    path: { id: tx.id },
    body: { ...tx, categoryId: 'daily', installment: { count: 3, start: 'next' } },
  });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.date, r.body.amount, r.body.source, r.body.installment?.index, r.body.categoryId], ['2027-01-10', 30_000, 'mail', 1, 'daily']);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2026-12' } })).body.length, 0); // 元の明細は消える
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2027-03' } })).body[0]!.installment?.index, 3);
  const plans = (await call<{ plans: { total: number; count: number; purchaseDate: string }[] }>('GET /installments')).body.plans;
  assert.deepEqual([plans[0]!.total, plans[0]!.count, plans[0]!.purchaseDate], [90_000, 3, '2026-12-10']);

  // 同じメールがもう一度届いても、記録済み
  const again = await call<ShortcutResult>('POST /shortcut/mail', { token, user: null, body: { text } });
  assert.equal(again.status, 200);
  assert.match(again.body.message, /記録済み.*3 回払い/);
  assert.equal((await call<Transaction[]>('GET /transactions', { query: { month: '2026-12' } })).body.length, 0);

  // 分割払いの回・立て替え・回数なしは 400
  assert.equal((await call('POST /transactions/{id}/installment', { path: { id: r.body.id }, body: { ...r.body, installment: { count: 2 } } })).status, 400);
  const m = await call<Transaction>('POST /transactions', { body: { type: 'expense', amount: 1000, date: '2026-12-01', categoryId: 'food', payment: 'card', merchant: 'x', memo: '' } });
  assert.equal((await call('POST /transactions/{id}/installment', { path: { id: m.body.id }, body: { ...m.body, advance: true, installment: { count: 2 } } })).status, 400);
  assert.equal((await call('POST /transactions/{id}/installment', { path: { id: m.body.id }, body: { ...m.body } })).status, 400);
  assert.equal((await call('POST /transactions/{id}/installment', { path: { id: 'nope_x' }, body: { ...m.body, installment: { count: 2 } } })).status, 404);
});
