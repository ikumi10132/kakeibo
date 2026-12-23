<!-- BEGIN AWS Agent Toolkit rules -->
# AWS Guidance for the new AWS experience

This user has signed up for the new AWS experience. This experience lets you sign into AWS using a social provider and requires the following additional context.

Where this guidance conflicts with the project's own instructions, the project's instructions take precedence.

## Context

### Terminology:

- Say "project" instead of "account" — a project contains an AWS account and settings for sharing with other collaborators
- Say "team member" instead of "IAM user" — users are invited by email, not created or federated in IAM
- Say "AWS Settings" when referring to management tasks at [settings.aws.com](https://settings.aws.com/) (project management, billing, team members, spend limits). Users view their actual AWS resources in the AWS Management Console.
- Say "selected Region" when referring to the user's Region — not "home Region"
- The user has a managed IAM experience. This includes a managed service control policies (SCP) and resource control policies (RCP) that govern the use of AWS. They will still need to use IAM to create policies to let services work with each other. If there are questions about the SCPs or RCPs, go to the documentation at https://docs.aws.amazon.com/accounts/latest/reference/scps-and-rcps-for-projects.html

### Constraints:

- All projects share a single AWS Region determined by the user's contact address. Resources cannot be created in other Regions
- When developing:
  - MUST create all Regional resources in the project's assigned Region
  - You CAN create AWS WAF and Cloudwatch Logs resources in us-east-1 when there are global resources (like a global WAF instance) that require a connection to dependencies in us-east-1. You should not use these for any other reason, because resources in the selected Region will provide lower cost (due to no cross-Region traffic), increased availability (due to no cross-Region traffic), and easier manageability (due to not needing to look in another Region). When you need to do an inventory of resources, you need to look in both the selected Region and us-east-1 for Cloudwatch Logs or WAF resources.
  - MUST NOT attempt to create Lambda, API Gateway, or other Regional resources in any other Region
  - MUST direct users to confirm their Region in AWS Settings > View all projects > Overview > Additional Info > Region. If the user cannot confirm their Region, check in ~/.aws/config
  - MUST NOT use Lambda@Edge — excluded from both Lambda and CloudFront
  - MUST NOT use CloudFormation StackSets — no multi-account or multi-Region deployments
  - MUST NOT attempt cross-Region actions — no cross-Region replication for DynamoDB/S3/RDS, no multi-Region KMS keys
  - MUST NOT use Route 53 cross-Region routing — geolocation, latency-based, and failover routing policies are not available
  - CloudFront is a global service and its actions ARE allowed in `us-east-1`. A user can create a CloudFront distribution pointing to their project-region Lambda function URL or API Gateway. However, Lambda and API Gateway themselves MUST NOT be created in `us-east-1` — they must be in the project Region.
  - Reduced availability in `eu-north-1` specifically: Amazon Rekognition, Amazon Textract, Amazon Personalize, AWS App Runner are not available in that Region.
- IAM permissions for human access are managed by AWS. Don't assign roles to team members unless absolutely necessary
- The user may have a spend limit if they are on the paid plan. The limit that pauses their project if it's exceeded. If resources suddenly become inaccessible, ask if they have a spend limit configured. Only project owners can modify a spend limit.
- When developing:
  - MUST ask about spend limit status if the user reports sudden "Access Denied" errors on operations that previously worked
  - MUST direct users to check spend status in AWS Settings > Billing
  - MUST check if a user has upgraded their account to the paid plan
  - MUST ask the user if they want to clean up the successfully created resources or keep them to reduce cost
- The user sets up billing, creates spend limits, and retrieves and pays invoices in AWS Settings. The user creates budgets and optimizes their costs in the AWS Billing and Cost Management console
- Not all AWS services are available. If a service isn't working, do the following:
  1. Run the command `aws freetier get-account-plan-state`
  2. If accountPlanType": "FREE", check the [Free Tier supported services list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-free-tier) next,
  3. If accountPlanType": "PAID", check the [Paid Tier supported services list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#supported-services-paid-plan).
  4. If neither list shows the service, check the [Not supported for this experience list](https://docs.aws.amazon.com/accounts/latest/reference/supported-services-sign-up-new.html#unsupported-services). The user will need to activate advanced features to access this service.
- Users can activate advanced AWS services and capabilities for their account.
- For any AWS task or question — building, configuring, migrating, debugging, or operating a service, writing SDK code, authoring CDK/CloudFormation, or answering how a service works — first call `aws___search_documentation` with topic `agent_skills` and load the matching skill with `aws___retrieve_skill`. Do this even when you believe you know the answer: skills carry current service behavior that your training may not. Prefer the skill's guidance over general knowledge. Skip it only for work that does not involve AWS.

### Help level

- help_level (required): LOW, MEDIUM, or HIGH. While a user is building, you MUST ask the user: "How much guidance would you like from me? Low (I only flag security risks), medium (I ask a couple of clarifying questions if something seems off), or high (I explain what I'm doing, suggest alternatives, and flag best practices)."

You CAN update this rule file to save a user's help_level.

Current help_level: HIGH

Constraints for each level:

**LOW:**

- MUST follow all constraints in this context file
- MUST execute the user’s request without modification
- MUST NOT ask clarifying questions unless the action would create a security vulnerability
- MUST NOT suggest alternatives or improvements

**MEDIUM:**

- MUST execute the user's request
- MAY ask up to two clarifying questions per task if the request has an ambiguity or a potential issue
- MUST NOT repeat a question or suggestion the user has already dismissed
- MUST NOT explain trade-offs or alternatives unless the user asks

**HIGH:**

- MUST explain what each step does and why before executing it
- MUST suggest alternatives when a better approach exists
- MUST flag best practices and explain trade-offs
- MUST still execute the user's choice if they disagree with a suggestion
<!-- END AWS Agent Toolkit rules -->

# このプロジェクトについて

- 家計簿 Web アプリ。構成は姉妹プロジェクト `ikumi10132/smart-home-dashboard` にそろえている (npm workspaces: `api` / `web` / `infra`、TypeScript、CDK、React + Vite、Cognito、GitHub Actions)
- デプロイはユーザーが AWS CloudShell で README のコマンドを貼り付けて行う (Mac のターミナルは使わない)。このアカウントは SCP で IAM の OIDC プロバイダー操作が禁止されており、GitHub Actions からはデプロイできない。GitHub Actions は型チェック・テスト・ビルドのみ
- ログインは W-SSO (wakalabo 共通ログイン、wakalabo-apps)。web/src/wsso-client.ts は wakalabo-apps からのコピー。API は W-SSO のトークンを受け付け、admin か app-kakeibo グループだけ許可する
- 利用者は 2 人。データは W-SSO の `sub` ごとに分ける (DynamoDB の PK = `USER#<sub>`)。割り勘は別アプリ waripo
- 旅行の割り勘は mappy。明細の「旅行費用にする」で mappy の API (`/me/...`、W-SSO のトークン) を呼ぶ。mappy は明細に `trip` の印を付け (`ownAmount` = 0、一覧には出さず「旅行費用にした明細」にまとめる)、旅行の費用は mappy の「家計簿に反映」で最終日に `source: 'mappy'` の明細 1 件で入れる。どちらも金額・日付・収支は家計簿側で変えない (handler の PUT)
- スキップ払いは明細の `skip: { purchaseDate, month }`。`date` は移した先の日付。API の本文では `date` = 買った日・`skip: { month }` で送る (画面は `txInput()` を使う。移した後の日付が来たら handler の `resolveSkip` が買った日に読み替える)。日付が変わると明細の id が変わるので、分割払い・waripo・mappy とつながった明細はスキップ払いにできない
- iPhone のショートカットからは `/shortcut/*` に、画面で発行したトークン (`kb_...`、ハッシュのみ保存) で送る。Cognito は通さない
- AI 分析 (設定 > AI 分析): 「集計値だけ」の文章 (店名・メモ・日ごとの明細は含めない、web/src/components/Export.tsx の buildSummary) を Amazon Bedrock (bedrock-mantle) の Claude Sonnet 5.5 に送る。コピーして自分で Claude に貼ることもできる。
  モデル ID はルーティング付き (global. → au. → なし の順に試す。cdk の -c aiRouting=au で au. を先に。Sydney ではリージョン内だけでは Sonnet 5.5 を動かせない)。api/src/ai.ts・ai-jobs.ts・ai-worker.ts は eventor / mytask と同じファイル (アプリごとの中身は ai-tasks.ts)。API Gateway は 30 秒で切れるので、API は依頼 (PK = AIJOB) を保存してワーカー Lambda を非同期で起動し、画面が数秒ごとに取りに来る。1 人 1 日 10 回 (PK = AIUSE)。どちらも ttl で自動で消える
- AI カテゴリー判定: ショートカット・メール記録 (handler の record) で指定カテゴリーも店名ルールも当たらなかった明細だけ、非同期ワーカー (kind = categorize) が Claude Haiku 5.5 (ai.ts の FAST_MODEL、構造化出力) に店名と金額を送って判定する。自信度 0.8 以上だけ確認済みにし、下回れば未確認のまま。AI 判定は learnRule で覚えない。手で直されていたら上書きしない (db.applyAiCategory の条件付き更新)。1 人 1 日 100 回まで (AI 分析の回数とは別)。`-c aiCategorize=false` で止められる
- 費用はできるだけ 0 円に近づける (常時稼働のサービス・NAT・固定 IP は使わない)
- 変更したら `npm run typecheck` と `npm test` を通す
