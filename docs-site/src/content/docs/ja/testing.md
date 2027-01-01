---
title: 試験
description: 何も要らない単体と、スタック一式が要る e2e。なぜ両方要るのか
---

```sh
pnpm run test        # 単体。スタック不要、数秒
pnpm run test:e2e    # e2e。スタックが要る
pnpm run check       # push の前に走らせる検査の全部（中身は package.json の check）
```

`pretest:e2e` が先に doctor を `--e2e` 付きで走らせ、足りないものを名指しする ——
[クイックスタートの「確かめる」](/quickstart/#確かめる--1-本撮れるまで)の点検に、web-fixtures と、走っている定期の回が
無いことと、試験が名乗る共有の IdP（identity provider）の試験の利用者 `capture-scheduler-e2e` のクロールの許可（capture-ledger の `dev:up` が段 grant で付ける。手なら capture-ledger で `pnpm run idp:grant --user capture-scheduler-e2e`）を足した物。立っているかだけで
なく、クロールが最後まで走る設定かも見る —— どれかが外れていると、クロールは段の報告のところで
初めて落ち、`running` のまま残る。全文検索もその 1 つ —— capture-ledger は OpenSearch
（`CAPTURE_LEDGER_OPENSEARCH_URL`。capture-ledger の `dev:up` が書く）が無ければ起動しない。それでも API が動いたまま
OpenSearch が止まったり、索引ごと作り直されたりはするので、doctor の `search route` が flow の app client のトークンで
検索を引いて言う。vitest の外に置いてあるのは意図的 —— global setup が throw すると
vitest は必ず「No test files found, exiting with code 1」を先に出し、中に書いたどんなメッセージも
その後ろに隠れるため。

相手の宛先は環境変数で差し替えられる（`E2E_WAGGLE_URL`・`E2E_FIXTURES_URL`・
`E2E_FIXTURES_HOST_URL`・`E2E_SUBJECT`・`E2E_LEDGER_DIR`。既定は `test/e2e/helpers/stack.ts` と
`crawl-level.e2e.test.ts` の先頭）。試験はトークンを capture-ledger の
`pnpm run --silent idp:token --user capture-scheduler-e2e --org acme` で取り、capture-ledger の CLI を打つ試験も向こうで打つので、
capture-ledger の checkout が `../capture-ledger` に在る前提になる。git worktree から流すときは
`E2E_LEDGER_DIR=<capture-ledger の checkout>` を付ける（無いと `spawnSync pnpm ENOENT` で落ちる）。
doctor の点検は、同じ場所を `CAPTURE_LEDGER_DIR` から読む。

`pnpm run test:e2e` は画面の試験（`exemptions-screen.e2e.test.ts`。[下](#例外の画面は-authzdesk-に従う)）も走らせる。
Chrome を 1 度入れておくことと、capture-workbench と authzdesk が要り、走るたびに `capture-scheduler-e2e` と
`capture-scheduler-exemptions-check` のパスワードを新しくする。足す環境変数は `E2E_WORKBENCH_URL`（既定 `http://127.0.0.1:7080`）・
`E2E_AUTHZDESK_URL`（既定 `http://127.0.0.1:8805`）・`E2E_EXEMPTIONS_USER`（既定 `capture-scheduler-exemptions-check`）・
`E2E_IDP_URL`（既定 `http://127.0.0.1:8814`。共有の IdP）・`E2E_IDP_POOL_NAME`（既定 `shared-dev`）・`E2E_IDP_POOL`（プールの ID。
既定は `E2E_IDP_POOL_NAME` の名前のプール）。試験の利用者 2 人は、共通の DevOps が共有のプールに作り、群 `acme` に入れる
（[共有の IdP](https://uraitakahito.github.io/capture-ledger/ja/shared-idp/)）。道具は 2 人を作らず、群にも入れない。

## なぜ二層とも要るのか

この repo が実際に出した不具合は、**重ならない 2 つの層**に分かれる。

| 不具合                                                | 単体 | e2e |
| ----------------------------------------------------- | ---- | --- |
| `respect_robots` が `null` で robots が読まれなかった | ○    | ○   |
| 段の境目で間隔が 3000ms → **521ms** に潰れた          | ○    | △   |
| 本文の無い POST に `content-type` を付けて 400        | ○    | ○   |
| `hostParallelism` が camelCase で `null` になった     | ✗    | ○   |
| schema の既定値が webhook 実行では効かない            | ✗    | ○   |

下 2 つは*定義上*単体には見えない —— 引数を渡すのは `flow.yaml` であって TypeScript
ではないから。片方だけを選ぶと、穴の半分がそのまま残る。

## 単体は何も要らない

script が import するのは `windmill-client` で、`plan_level.ts` だけが `robots-parser` も import する。
どちらも devDependency なので、script はそのまま vitest に読み込める。IO は差し替える:
`vi.stubGlobal("fetch", …)` と `vi.mock("windmill-client", …)`。`plan_level` の `fetch` は、robots.txt と、名乗りを解くのに
要る時だけ BrowserHive の `GET /status` に答える（`test/plan-level.test.ts` の `serving`。送った名乗りも記録する）。

`flow.yaml` そのものを読む単体が 1 本ある（`crawl-level-flow.test.ts`）。`plan_level`・`compile_scripts`・`crawl_host`・`report_level`・
`fail_crawl` の引数（`.script.yaml` の schema）は全部、その段の `input_transforms` が運ぶこと（`fail_crawl` は
failure_module）。値の出どころも押さえる —— `secret_archive`・`record_random`・`level_key`・`depth`・`robots_exemptions` は
flow の入力から、ホストの `userAgent` と `robotsOverrides` は `plan_level` の束から、`overridden` は `plan_level` の結果から。
原本を預ける段（`deposit_scripts`）が変換の後・取り込みの前に在ること、`level_key` が必須であることと、report の段が 30 秒の間隔で 5 回再試行することも見る。見るのは形だけで、Windmill が値を
届けるかはいまも e2e の問い。`crawl-host-main.test.ts` は `windmill-client` と `fetch` を差し替えて `crawl_host` の `main` そのものを
呼び、flow から渡された物（`secret_archive`）が BrowserHive の要求まで届くかを見る。

`captureHost` を `crawl_host.ts` から export してあるのは、間隔のループを偽のエンドポイントで
回すため —— `captureHost` は BrowserHive のエンドポイント（`Endpoint`）を引数で受け、`Endpoint.capture` は
答え（`Answer`）を返すだけなので、偽物は名前（`target`）と関数 1 つを持つオブジェクトで足りる。`retry`（全 BrowserHive が busy のときの待ち幅）を引数にして
あるのは、**実タイマーの ms スケール**で書くため。fake timer は、この workspace の
別の場所で capture 系の sleep に対して試して一往復溶かしている。

## e2e は本物のクロールを始める

どの試験も、Windmill の実行のエンドポイント（HTTP の method と path の組）ではなく **capture-ledger の API** でクロールを始める —— 目的が
「capture-ledger が実際に送る引数」を運ぶことだから: `crawl_id` / `depth` / `level_key` / `frontier` /
`per_host_delay_ms` / `host_parallelism` / `capture_formats` / `signing` / `scripts` / `variables` /
`secrets` / `secret_archive` / `user_agent` / `record_random` と、受け取り先を出している配備では `artifact_sink`、
robots.txt の例外を知る capture-ledger では `robots_exemptions` で、**`respect_robots` は入っていない**。

名乗りを指定しないクロール（ほとんどの e2e）は、**BrowserHive v32.3.0 以上**が要る —— `plan_level` が `GET /status` の
`browser.userAgent` で robots.txt を読み、欄が無ければ段を落とす。`user-agent.e2e.test.ts` と `robots-exemptions.e2e.test.ts` は、
robots.txt がページと同じ字で届くことも見る。

最初の試験が見ているのは 5 つ:

1. **web-fixtures が `/links/hidden` を一度も受け取っていない**こと。robots.txt が禁じている
   ページで、判定は**相手のリクエストログ**から採る —— capture-ledger は「記録したこと」しか
   言わない。
2. クロールが成功し、1 ページ以上取り込んでいること
3. 最後の段の run が終わった後に、その run（最後の module は索引の段）が文書を 1 件以上作ったこと（`pages`）、このクロールの
   クロールで絞った検索（`GET /api/search?q=hub&crawlId=<クロール>`）が 1 件以上当たり、当たりがみなこのクロールで取った
   `/links/` のページであること（`capturedAt` がクロールの始まり以後）と、このクロールのアーカイブがみな索引に載っていること
   （`POST /api/crawls/:id/index` の `pending` が 0）。succeeded を待つだけでなく run の
   終わりを待つ —— capture-ledger は段の報告の時点でクロールを succeeded にし、flow の合本の段と索引の段はその後に
   走る。検索をクロールで絞るのは、検索が上の 50 件しか返さず、回を重ねると同じページの文書が 50 を超えて、絞らない
   検索では新しい回に届かなくなるため。`crawlId` の絞りを持つ capture-ledger が要る（CAPTURE-514。古いバージョンは 400 で断る）。
   検索は `POST …/index` より先に引く —— あちらは載せ残しを載せもするので、後に引くと flow の索引の段が載せた物を
   見たことにならない。当たりを `GET /api/archives` の一覧と比べず `capturedAt` で判じるのは、見てよいかの権限が
   5 秒ごとに OpenFGA へ書かれ、先に引いた一覧には、後の検索で見える物が欠けうるため。絞りが効いたことを見分けられる
   のは、索引に前の回の「hub」の文書が在る時だけで、作り直したばかりの索引では、絞りが無くても通る
4. capture-ledger がこのクロールの合本を指していること（`GET /api/crawls/:id` の `replayBundle`）。`error` が無く、バージョンが
   1 以上で、鍵が `org/acme/crawls/<クロール>/r<バージョン>/replay.json`、ページの行がこのクロールのアーカイブの数以上。
   run が緑でもこれは言えない —— 合本の段は、capture-ledger が 200 で返す失敗では投げない（その失敗 1 つでクロールを
   止めないため）
5. capture-ledger が受け取り先（成果物を PUT する先）を出していれば（トークン無しの `PUT /api/sink/…` が 404 でなく
   401 を返す）、そのクロールのアーカイブの `objectKey` が全部 `org/acme/<YYYY-MM>/` の下に
   あること。平らな鍵は、受け取り先が配られず BrowserHive が自前の bucket へ書いた印 ——
   capture-ledger #226 から直るまで実際にそうなっていて、その形のクロールは上の 4 つを通る。

`plan_level.ts` の `?? true` を消して配備すると、**単体と e2e が両方赤くなり**、
e2e のほうは web-fixtures が禁じられたページを受け取ったことを示す。この対は一度わざと
確かめてある: 片方しか赤くならないなら、もう片方は見ているつもりで見ていない。

### ページの中で走るもの

残りの多くは、クロールがページの中で走らせる capture scripts を見る。判定はやはり web-fixtures の
リクエストログで、query を含む URL ごとに全部の要求を数えている。

- **登録済みの capture scripts は、頼んだときだけ走る。** 名指した autofetch が `/assets/hero-2x.svg` を
  取りに行く（1280px・DPR 1 のブラウザは自分では要求しない）。対照は同じページへの 2 本で、
  `scripts: []` を送っても、`scripts` を省いて capture-ledger の既定に任せても、誰も要求しない —— autofetch は
  既定に入らない（capture-scripts v0.5.0 から）。
- **型の通らない capture script は、compile の段でクロールごと落ちる。** 診断の件数と最初の 5 件が、
  クロールの `error` に残る。
  登録済みの capture scripts（capture-ledger の CLI で壊れた capture script を足して消す）と、このクロール専用の script の両方で見る。
- **このクロール専用の script は、頼んだ順に走る。** `/plain-html?inline=<token>&state=<document.readyState>` を
  取りに行き、ログに印を残す。遷移の前に走れば `loading`、読み込みの後なら `complete`。
- **同じ「このクロール専用の script」を `preload` で頼み直すと、遷移の前に走る。** 2 本とも同じ source なので、
  2 本目は ts-compile-service の cache に当たる。答えごと覚えていた cache は 1 本目の `behavior` を
  返し、印は `complete` になった。ts-compile-service v0.2.2 までがその形で、この試験はそれに対して赤い。
- **型の誤りがいくつあっても、クロールは failed で締まり、次を塞がない。** 型の誤りを数百件出す
  このクロール専用の script で始める。`error` が件数を言い、capture-ledger の上限の 2,000 字に収まることと、続けて始めた
  1 本が通ることを見る。v0.24.2 までは診断を全部載せたので capture-ledger が断り、クロールは running のまま残った。
- **クロールごとの変数がページに届く。** `POST /api/crawls` の `variables` で渡した値を、このクロール専用の script が `defineParams` で
  読んで `/plain-html?var=<値>` を取りに行く。同じ値が capture-ledger の `GET /api/crawls/:id` の
  `variables` と、取り込みの WACZ の `datapackage.json` の `browserhive:capture.settings.variables` に在る。
  その WACZ は [BrowserHive WACZ Profile](https://uraitakahito.github.io/browserhive-specs/wacz-profile/1.25.0/ja/)
  に適合する WACZ（BrowserHive WACZ）。
- **必須の変数を渡さなければ、始める前に断る。** `400 missing variables` で、`diagnostics` に `BH0001`。クロールの行は
  立たず、web-fixtures に要求は届かない。宣言の形に合わない値（`.min(1)` に空の字）は `400 invalid variables`。
- **シークレットがページに届き、記録には残らない。** 試験が `f/waggle_secrets/e2e_probe` に無作為の値を置き、
  このクロール専用の script が `__bh.secrets.e2e_probe` の長さだけを `/plain-html?len=<長さ>` で送る。値そのものは WACZ の全 member・
  capture-ledger の答え・Windmill の run の引数のどこにも無く、`settings.secrets` に名前だけ在る。対照は、同じ値を変数で
  渡した取り込み —— そちらでは同じ探し方で WACZ に見つかる。
- **隠すシークレットは、通信に載せても BrowserHive WACZ に残らない**（BrowserHive v29.0.0）。このクロール専用の script が値を
  `/echo/text?v=<値>` で送り、web-fixtures は値を HTML で返す。値は無作為で、`%`・HTML・JSON で綴りが変わる字と、
  乱数の 12 字（16 進）を持つ。証人は要求ログで、値がサイトに届いたことを乱数の字で確かめる。BrowserHive WACZ の
  全 member に、値の綴りも乱数の字も無く（16 進の字はどの符号化でも残るので、綴りの一覧が見落とした形も見つかる）、
  capture-ledger の `archive` は `null`、`settings.secretArchive` は `{}`、
  [BrowserHive WARC](https://uraitakahito.github.io/browserhive-warc-spec/1.4.0/ja/) には `BrowserHive-Redacted` と
  `/echo/text?v=***` が在る。
- **keep と宣言したシークレットは、capture-ledger → flow → crawl_host → BrowserHive と運ばれ、WARC に値のまま残る**（上の対照）。
  同じ送り方で、宣言に `archive: "keep"` と書く。capture-ledger の `archive` は `"keep"`、crawl_host の段の run の引数に
  `secret_archive` が在り、`settings.secretArchive` に名前が在り、乱数の字が WARC に見つかる。flow が `secret_archive` を
  運び忘れると、この試験だけが赤くなる。
- **宣言した required のシークレットが Windmill に無ければ、capture-ledger が 400 で名指し、クロールの行は立たない。**
- **Capture scripts の Zod が、厳しい CSP のページで動く**（`zod.e2e.test.ts`）。起点は web-fixtures の `/csp/strict`
  （`script-src 'self'` で eval を禁じ、違反を `/csp/report` へ報告させる）。このクロール専用の script が `z.object` を同期で定義し、
  `await` の後で `parse` して `/plain-html?zod=<印>` を取りに行く。印が届き、`/csp/report` は 0 回。
  対照は同じページで `await` の後に `new Function` を呼ぶ 1 本で、`/csp/report` が届く。対照も `await` の後なのは、
  `page.evaluate` の同期の間は CDP が eval を許し、CSP に当たらないから。
- **BrowserHive が Zod を読む capture script の終わりを待つ。** `await` で 1.5 秒待つ capture script の後で、ページのログの
  `script … finished after N ms` の N が 1,500 以上。関数で包んだ JS は完了値が Promise でなくなり、数 ms で終わった形になる。
- **走った JS が記録に残る。** BrowserHive WACZ の `behaviors/custom.jsonl` の `source` に `// zod <バージョン> (MIT)` が在り、
  `import` は無い。
- **形が合わないときは成功のまま、項目が残る。** `safeParse` と `__bh.log.error` の capture script で、クロールは succeeded、
  ページのログの error の行に項目の名前が在る。
- **受けない `import` の形は、compile の段でクロールごと落ちる。** `import { z as zod }` で failed、`error` に `BH0003`。
- **ページの JS が受け取った乱数は、頼んだときだけ記録する**（`random-record.e2e.test.ts`。BrowserHive v31.1.0 以上と
  web-fixtures v0.36.0 以上が要る）。起点は web-fixtures の `/random/pick`（`Math.random` を 1 度引く）。
  `recordRandom: true` なら BrowserHive WACZ に `random/values.jsonl` が在り、`browserhive:capture.random` は `recorded: true`
  で乱数の行の数が `draws` と同じ、crawl_host の段の run の引数に `record_random: true` が在る。`false` なら `recorded` は
  `false` で `skipped: "not-requested"`、`random/` は無い。

- **中身をアーカイブに残さない capture scripts は、別名と指紋だけが残り、後から示せる**（`hidden-scripts.e2e.test.ts`。
  BrowserHive v35.1.0 以上と capture-ledger v0.130.0 以上が要る）。1 本のクロールに、隠す「このクロール専用の script」を読み込みの後と遷移の前に
  1 つずつ、隠さない物を 1 つ載せる。どれもコードと名前に無作為の印を持つ。3 つとも走った事を、web-fixtures に届いた要求で先に見る。
  BrowserHive WACZ の全 member に、隠した 2 つの印と名前は無く、行は `profile`・`id`（`hidden-1` など）・`digest` だけを持つ。
  対照の 1 つは、同じ探し方で見つかる。続けて capture-ledger の `pnpm run capture-scripts disclose` で原本と乱数を出し、その 2 つから
  作った SHA-256 が `digest` と同じになる。乱数と、コードだけから作った SHA-256 は、WACZ のどこにも無い。乱数は API の答えにも無い。

### robots.txt の例外

`robots-exemptions.e2e.test.ts` は、capture-ledger の `POST /api/robots-exemptions` で行を登録し、web-fixtures の
`/exempt/hub` からクロールを始める。robots.txt が断るページ（`Disallow: /exempt/`）で、`/exempt/status/1`・
`/exempt/status/2`・`/exempt/likes` に link を持つ（web-fixtures v0.39.0 以上）。

- **行が無ければ、起点は理由 `robots` で見送り**、web-fixtures には届かない。
- **hub の行（`/exempt/hub$`・`seeds`）と status の行（`/exempt/status/*`・`links`）を登録すると**、web-fixtures に
  届くのは hub と status の 2 枚で、`/exempt/likes` には届かない。`/exempt/` の下の要求はみな行の名乗りで届く。
  capture-ledger のページの行に行の番号（`robotsExemptionId`）が残り、hub の WACZ に `browserhive:capture.robotsOverride` が在る。
- **2 つの行を取り消した後のクロールは、また起点を見送る。**

**試験が名乗る主体は、組織の例外を編集できる要がある**。capture-ledger v0.122.0 から、行の登録と取り消しは権限管理の
サービス authzdesk の `can_edit`（区分 `webcapture/acme/robots-exemptions`）で決まる。e2e の利用者の sub を組
`webcapture/acme` の管理者にする（`authzdesk manager add webcapture/acme user:idp/<sub> --by <名>`）か、区分の編集を付ける。
OpenFGA の `admin`（`fga:grant admin`）はもう効かず、無ければ 403 `no permission to edit robots exemptions` になる。capture-ledger が JWT で名乗る経路で動いて
いることと、例外を知る capture-ledger と BrowserHive も要る。試験は作った行を取り消す。途中で落ちた回の行が次の登録を
409 にしないよう、始める前に web-fixtures のホストの効いている行も取り消す。

### 例外の画面は authzdesk に従う

`exemptions-screen.e2e.test.ts` は、本物の Chrome（puppeteer）を本物のサインインのページに通して動かす。capture-workbench の
robots.txt の例外の画面（`/exemptions`）が、authzdesk（区分 `webcapture/acme/robots-exemptions`）で権限を付けたり外したり
するのに合わせて変わることを、別々のブラウザの context に居る 2 人で見る:

- **管理者**は e2e の利用者（`E2E_SUBJECT`）で、組 `webcapture/acme` の管理者。authzdesk の区分のページで付け外しをする。
  authzdesk には `viewer`・`editor` を付ける API も CLI も無く（API は `/api/check` だけ）、「最近の付け外し」はそのページで
  した変更しか記録しないので、試験はそのページのボタンを押す。
- **確かめる人**は `capture-scheduler-exemptions-check`（`E2E_EXEMPTIONS_USER`）で、IdP の群 `acme` に居て、管理者ではない。
  試験はこの人の画面を見る:
  - **権限が無い**: タブが無く、`/exemptions` は見てよくないことだけを言う。Capture scripts の画面（`/capture-scripts`）は
    capture scripts を見てよくないと言い、登録が無いとは言わない（CAPTURE-524）。
  - **viewer**: 表が出て、登録の form の代わりに注記が出る。どの行にも「取り消す」が無い。
  - **editor**: 登録の form と「取り消す」が出る。
  - **両方を外した後**: 権限が無い形に戻り、authzdesk の最近の付け外しに 4 行が出る。
- 管理者の画面には authzdesk の区分のページへの link が出る（CAPTURE-522）。確かめる人の画面には一度も出ない。
- どの状態でも、上の帯（`#trouble`）は隠れたまま。確かめる人はクロールを始められないので、capture-ledger はその人の
  capture scripts の一覧に、登録が無い時と同じに答える（空の 200。v0.124.0 までは 404 `not found`）。capture-workbench は
  「権限が無い」を `/api/me` の `canSubmit` で見分け、帯の失敗としてでなく、一覧の中に出す。

画面の字は試験に写していない。capture-workbench の `/i18n/ja.json` から鍵で読む。

**パスワードは試験が決め、メモリの中にだけ持つ。** 試験は回ごとに、Floci の `AdminSetUserPassword` で 2 人に無作為の新しい
パスワードを付け、すぐにサインインする。ファイルにもログにも書かない。capture-ledger の `idp:token` が試験の利用者に
している事と同じ。なので、誰かが `capture-scheduler-exemptions-check` に手で付けたパスワードは 1 回流すと効かなくなり、
e2e を 2 つ同時に流すと、`capture-scheduler-e2e` のサインインを互いに外しうる（その時、試験はそう言って落ちる）。
ユーザープールは Floci の `ListUserPools` で名前から引く。試験は capture-ledger の `.dev/idp.env` を読まない。

**何も残さない。** 何かを変える前に、確かめる人がどちらの関係も持っていないことを見る。持っていれば、試験の外で誰かが
付けた（か、途中で止めた回が残した）物なので、試験は触らずに止まる —— authzdesk の区分のページで外してから流し直す。
何かを押す前に、確かめる人が authzdesk の「人を足す」の form の一覧に居ることも見る。その一覧は必ず誰かが選ばれて
いるので、居ないまま押すと、一覧の最初の人に付けてしまう。例外の行を足す前に、途中で止めた回が自分のホストに残した行を
取り消す。終わりには、自分が付けてまだ付いている物だけを外し、足した例外の行 1 つを取り消す（ホスト
`exemptions-screen.e2e.invalid` の行で、クロールはしない —— 「取り消す」は効いている行にだけ出る）。試験が落ちた時も、
これは走る。

doctor（`pretest:e2e`）は、この試験が要る物 —— capture-workbench・authzdesk・`acme` に居る確かめる人・管理者である
e2e の利用者 —— を見ない。欠けていれば、試験が訳を言って落ちる。doctor を通さずに、これだけを流すには:

```sh
./node_modules/.bin/puppeteer browsers install chrome   # 1 度だけ。install は Chromium を取らない
pnpm exec vitest run --project e2e test/e2e/exemptions-screen.e2e.test.ts
```

### 定期の回

時計は capture-ledger の中に在り（[定期実行](https://uraitakahito.github.io/capture-ledger/ja/schedules/)）、
この repo は渡された段を撮るだけ。だから `schedule.e2e.test.ts` は端から端を見る —— `POST /api/schedules` で予定を作り、
`POST /api/schedules/:id/run`（いま撮る）で 1 本頼むと、本物の flow を通って撮れ、クロールの行に予定の名前が残る。
同じファイルで、止める・再開する・消すと、読めない cron・短すぎる周期・同じ名前を capture-ledger が断ることも見る。

**試験の中で定期の回を待たない。** 止めるのは入口の doctor で、`--e2e` の**定期の回**が、走っている回があれば ✗ になる。
e2e が走り始めれば直近のクロールが新しいので、周回は静かな時間（既定 10 分）で待つ。

## 覆えていないもの

期限で始まる回は e2e を通らない —— 静かな時間を待つので試験にならず、待たない「いま撮る」を使っている。
周回の判定は capture-ledger の単体と `schedules-smoke` に任せている。

「いま撮る」は e2e の最中でも静かな時間を待たない。別の予定で押すと、試験と試験の間に回が始まり、次の試験が 409 になる。
