import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeAll } from "vitest";
import { SUBJECT as STACK_SUBJECT, mintToken, startKey } from "./helpers/stack.js";

/**
 * クロール 1 本を、**production と同じ経路**で通す。
 *
 * ## flow を直接叩かない
 *
 * Windmill のエンドポイント (`/jobs/run/f/...`) を直接叩けば速いが、それでは意味が無い。
 * この試験の目的は **capture-ledger が実際に送る引数**を通すことで、capture-ledger が送るのは
 * `crawl_id` / `depth` / `level_key` / `frontier` / `per_host_delay_ms` / `host_parallelism` /
 * `capture_formats` / `signing` / `scripts` / `variables` / `secrets` / `secret_archive` / `user_agent` /
 * `record_random` と、受け取り先を出している配備では `artifact_sink`、robots.txt の例外を知るバージョンでは `robots_exemptions`。
 * `respect_robots` は**送られない**。
 *
 * ## なぜ単体では代わりにならないか
 *
 * 引数を渡すのは flow.yaml であって TypeScript ではない。だから
 *
 *   - 引数名を camelCase で書いて null が届いた事故
 *   - schema の `default: true` が webhook 実行では埋まらない事実
 *
 * のどちらも、単体試験では**定義上**赤くならない。実測でも、必須の引数だけ渡して
 * 起こすと `host_parallelism` も `respect_robots` も「渡されていない」まま届く。
 *
 * ## なぜ Windmill の flow test 機能では代わりにならない
 *
 * あちらは UI からの実行で、**UI 実行だけは schema の既定値が埋まる**。
 * つまり robots が守られているように見えて、webhook では守られていない、という
 * 食い違いを隠す。CLI も無いので CI にも載らない (`wmill lint` は引数名の綴り違いも
 * 存在しない script path も素通しすることを確認済み)。
 *
 * ## 判定は web-fixtures のリクエストログで採る
 *
 * capture-ledger は「記録したこと」しか言わない。**相手が何を受け取ったか**は相手しか知らない。
 */

const WAGGLE = process.env["E2E_WAGGLE_URL"] ?? "http://127.0.0.1:7070";
/**
 * capture-ledger のスタックの web-fixtures。**宛先が 2 つ要る。**
 *
 * `FIXTURES` は**取り込む側**が引く名前 —— 起点の URL に載り、
 * BrowserHive のコンテナがこれを解決する。`FIXTURES_HOST` は**この試験自身**が叩く宛先で、loopback。
 *
 * 分けるのは macOS 26 の制限のため: Apple 署名でないバイナリ (node) はコンテナの
 * subnet へ TCP を張れず、DNS 名は引けるのに `EHOSTUNREACH` になる
 * (実測 2026-09-20: 同じ URL に curl は 200、node は EHOSTUNREACH)。
 * **1 つの変数では両方を満たせない** —— コンテナの中から 127.0.0.1 は自分自身を指す。
 */
const FIXTURES = process.env["E2E_FIXTURES_URL"] ?? "http://web-fixtures.capture-ledger:8080";
const FIXTURES_HOST = process.env["E2E_FIXTURES_HOST_URL"] ?? "http://127.0.0.1:18085";

/**
 * Windmill のエンドポイント。調べ物の script (`f/waggle/inspect_*`) を走らせるのに使う —— doctor・smoke と同じく、
 * この repo の `.env`・`.env.local` の `WINDMILL_*` で叩く。試験の process にはどちらも読まれていない
 * ので、ここで読む。**`.env.local` が先**: `loadEnvFile` は既に在る値を上書きしないので、先に読んだ
 * 値が勝つ (`--env-file-if-exists=.env --env-file-if-exists=.env.local` と同じ勝ち方)。
 */
for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(fileURLToPath(new URL(`../../${file}`, import.meta.url)));
  } catch {
    // 無ければ素通り。WINDMILL_TOKEN が要る試験だけが、無いと言って落ちる
  }
}
const WINDMILL = process.env["WINDMILL_URL"] ?? "http://127.0.0.1:8000";
const WORKSPACE = process.env["WINDMILL_WORKSPACE"] ?? "crawler";

/** 取り込みを始められる主体 (既定は helpers/stack.ts の 1 か所)。capture-ledger 側でクロールの許可が要る。 */
const SUBJECT = STACK_SUBJECT;

let token = "";

const auth = () => ({ authorization: `Bearer ${token}` });

const json = async (res: Response): Promise<Record<string, unknown>> =>
  (await res.json()) as Record<string, unknown>;

/** 1 本始めて crawlId を返す。202 でなければ、capture-ledger の本文を理由に落とす。 */
const startCrawl = async (body: Record<string, unknown>): Promise<string> => {
  const res = await fetch(`${WAGGLE}/api/crawls`, {
    method: "POST",
    headers: { ...auth(), ...startKey(), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, text).toBe(202);
  return String((JSON.parse(text) as Record<string, unknown>)["crawlId"]);
};

/** 走り終えるまで待ち、`GET /api/crawls/:id` の答えを返す。 */
const finished = async (crawlId: string): Promise<Record<string, unknown>> => {
  let got: Record<string, unknown> = { state: "running" };
  for (let i = 0; i < 100 && got["state"] === "running"; i++) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    got = await json(await fetch(`${WAGGLE}/api/crawls/${crawlId}`, { headers: auth() }));
  }
  return got;
};

/** web-fixtures の要求ログ。**query を含む URL ごと**に数える（404 の道も数える）。 */
const requestCounts = async (): Promise<Record<string, number>> =>
  (await json(await fetch(`${FIXTURES_HOST}/__request-counts`))) as Record<string, number>;

const resetFixtures = async (): Promise<void> => {
  await fetch(`${FIXTURES_HOST}/__reset`, { method: "POST" });
};

/**
 * クロールの最後の段の run (`lastJob`) が終わるまで待ち、その job を返す。
 *
 * **succeeded だけを待たない。** capture-ledger は段の報告の時点でクロールを succeeded にし、flow の合本の段と索引の段は
 * その後に走る —— succeeded の直後に検索すると、索引より先になりうる (CAPTURE-53 の調べ)。合本も同じ。
 * flow の run は最後の段 (index) まで走り終えて初めて CompletedJob になるので、段を足してもここで待てる。
 */
const lastRunFinished = async (crawlId: string): Promise<Record<string, unknown>> => {
  const windmillToken = process.env["WINDMILL_TOKEN"];
  expect(windmillToken, "WINDMILL_TOKEN が無い —— pnpm run windmill:bootstrap").toBeTruthy();
  const crawl = await json(await fetch(`${WAGGLE}/api/crawls/${crawlId}`, { headers: auth() }));
  const lastJob = crawl["lastJob"] as { id?: unknown } | null | undefined;
  expect(typeof lastJob?.id, "capture-ledger が段の run を知らない (lastJob が無い)").toBe(
    "string",
  );
  const headers = { authorization: `Bearer ${String(windmillToken)}` };
  for (let i = 0; i < 60; i++) {
    const job = await json(
      await fetch(`${WINDMILL}/api/w/${WORKSPACE}/jobs_u/get/${String(lastJob?.id)}`, { headers }),
    );
    if (job["type"] === "CompletedJob") return job;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`クロール ${crawlId} の最後の段の run が 60 秒で終わらない`);
};

/** Windmill で script を 1 本走らせ、終わるまで待って結果を返す。失敗した run は、その中身で落とす。 */
const runScript = async (path: string, args: Record<string, unknown>): Promise<unknown> => {
  const token = process.env["WINDMILL_TOKEN"];
  expect(token, "WINDMILL_TOKEN が無い —— pnpm run windmill:bootstrap").toBeTruthy();
  const headers = { authorization: `Bearer ${String(token)}` };
  const run = await fetch(`${WINDMILL}/api/w/${WORKSPACE}/jobs/run/p/${path}`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const id = await run.text();
  expect(
    run.ok,
    `${path} を走らせられない: ${String(run.status)} ${id} (push してありますか)`,
  ).toBe(true);
  for (let i = 0; i < 60; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const job = await json(
      await fetch(`${WINDMILL}/api/w/${WORKSPACE}/jobs_u/get/${id}`, { headers }),
    );
    if (job["type"] === "CompletedJob") {
      expect(job["success"], JSON.stringify(job["result"])).toBe(true);
      return job["result"];
    }
  }
  throw new Error(`${path} の run ${id} が 60 秒で終わらない`);
};

/**
 * 走った phase を、ページの中から印に残す「このクロール専用の script」。`run` は試験ごとの token、`state` は走ったときの
 * `document.readyState` —— 遷移の前に走れば `loading`、読み込みの後なら `complete` になる。
 *
 * **同じ文字列を behavior でも preload でも送れる形にする**（await を使わない IIFE）。読み込みの後なら、
 * BrowserHive が capture scripts の後でネットワークが静まるのを待つので、要求は撮り終える前に届く。
 */
const probe = (run: string): string =>
  `(() => {\n  void fetch("/plain-html?inline=${run}&state=" + document.readyState);\n})();\n`;

/** `probe(run)` が付ける印の URL。 */
const mark = (run: string, state: "loading" | "complete"): string =>
  `/plain-html?inline=${run}&state=${state}`;

beforeAll(async () => {
  // Floci はプールを作り直すと鍵も替わるので、その場で採る (capture-ledger の idp:token)。
  token = await mintToken(SUBJECT);
});

describe("クロールが flow を通って索引まで終わる", () => {
  it("robots が禁じたページに触れず、取り込み、合本に入り、索引に載り、検索が答える", async () => {
    // web-fixtures のリクエストログを白紙に戻す。ここから先に届いたものだけを見る。
    await fetch(`${FIXTURES_HOST}/__reset`, { method: "POST" });

    const started = await fetch(`${WAGGLE}/api/crawls`, {
      method: "POST",
      headers: { ...auth(), ...startKey(), "content-type": "application/json" },
      body: JSON.stringify({
        seeds: [`${FIXTURES}/links/hub`],
        maxDepth: 1,
        maxPages: 5,
        // web-fixtures の robots.txt は Crawl-delay: 3 を宣言している。短い値を渡して、
        // 長いほうが採られること (= robots が実際に読まれていること) も同時に効かせる。
        perHostDelayMs: 500,
      }),
    });
    // **本文は 1 度しか読めない。** expect の第 2 引数は成否によらず評価されるので、
    // そこで `text()` を呼ぶと後段の `json()` が "Body has already been read" で落ちる
    // (実測)。先に文字列で受けて、それを両方に使う。
    const startedBody = await started.text();
    // 404 は「無い」とも「始めてよくない」とも読める —— capture-ledger は列挙を避けるために
    // 両者を区別せずに答える。許可を疑う先をここに書いておく。
    expect(
      started.status,
      startedBody +
        (started.status === 404
          ? ` —— ${SUBJECT} に submitter がありますか` +
            ` (capture-ledger: pnpm run idp:grant --user ${SUBJECT})`
          : started.status === 409
            ? " —— 走行中のクロールが残っています。**この試験が途中で落ちると必ずこうなる**" +
              " (flow は非同期に走り続けるため)。片付けてから: " +
              `UPDATE crawls SET state='failed', stop_reason='failed', finished_at=now() WHERE state='running'`
            : ""),
    ).toBe(202);
    const crawlId = String((JSON.parse(startedBody) as Record<string, unknown>)["crawlId"]);

    // 完了を待つ。取り込みは本物のブラウザなので分単位になりうる。
    let state = "running";
    // ② と ④ で「この回の取り込み」を絞るのに使う。capture-ledger が記録した開始時刻で、この試験の時計ではない。
    let startedAt = Number.NaN;
    for (let i = 0; i < 100 && state === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const got = await json(await fetch(`${WAGGLE}/api/crawls/${crawlId}`, { headers: auth() }));
      state = String(got["state"]);
      startedAt = Date.parse(String(got["startedAt"]));
      if (state !== "running") {
        expect(state, `stopReason=${String(got["stopReason"])}`).toBe("succeeded");
        expect(Number(got["pagesCaptured"]), "1 ページも取り込めていない").toBeGreaterThan(0);
      }
    }
    expect(state, "クロールが終わらなかった").not.toBe("running");

    // ── ① robots が守られたか ──────────────────────────────────────
    // web-fixtures の /robots.txt は /links/hidden を Disallow している。**web-fixtures 自身が
    // 受け取っていないこと**を見る —— capture-ledger を見ても「記録しなかった」としか言えない。
    //
    // これを守っているのは `plan_level.ts` の `?? true` **1 か所だけ**。
    // schema の `default: true` は webhook 実行では埋まらないので効いていない。
    const counts = (await json(await fetch(`${FIXTURES_HOST}/__request-counts`))) as Record<
      string,
      number
    >;
    expect(Object.keys(counts), "robots が禁じたページに触れた").not.toContain("/links/hidden");
    // 相手に届いたことの確認。届いていなければ ① は空振りで通る。
    expect(Object.keys(counts)).toContain("/robots.txt");
    expect(Object.keys(counts)).toContain("/links/hub");

    // ── ② 索引まで flow の中で終わったか ────────────────────────────
    // report の後に合本の段 (replay_bundle) と索引の段 (index) が並んでいる。**capture-ledger は report の時点で
    // succeeded にする**ので、succeeded を見た時点では、最後の段の合本も索引もまだ走っているかもしれない。
    // run の終わりを待つ (③ の合本もこれを待ってから見る)。
    const lastRun = await lastRunFinished(crawlId);
    expect(
      lastRun["success"],
      `最後の段の run が失敗した: ${JSON.stringify(lastRun["result"])}`,
    ).toBe(true);
    // flow の最後の module は索引の段 (index_level) なので、run の答えはその `{ pending, indexed, failed, pages }`。
    // **この回の文書が索引にできたことは、ここで見る。** capture-ledger は WACZ や pages.jsonl が無いアーカイブも
    // 「載せた」(indexed_at を立てる・文書は 0 件) にするので、下の pending が 0 でも文書ができたとは言えない。
    // 最後の段は /links/leaf/* を取り込むので、文書は 1 件以上できる。
    const indexStep = lastRun["result"] as Record<string, unknown> | null | undefined;
    expect(
      Number(indexStep?.["pages"]),
      `最後の段の索引に文書が 1 件もできていない: ${JSON.stringify(indexStep)}`,
    ).toBeGreaterThan(0);
    // この回の取り込みが一覧に出る (見てよい物になった) こと。③ で合本の行の数と比べるのにも使う。
    const listedForSearch = await json(await fetch(`${WAGGLE}/api/archives`, { headers: auth() }));
    const crawlArchives = new Set(
      (listedForSearch["archives"] as { id: string; sourceUrl: string; capturedAt: string }[])
        .filter(
          (archive) =>
            archive.sourceUrl.startsWith(`${FIXTURES}/links/`) &&
            Date.parse(archive.capturedAt) >= startedAt,
        )
        .map((archive) => archive.id),
    );
    expect(crawlArchives.size, "この回の取り込みが capture-ledger の一覧に無い").toBeGreaterThan(0);
    // **この回の文書が検索で当たることを、じかに見る。** 検索を `crawlId` で絞り (capture-ledger の
    // CAPTURE-514。絞りが無いと上の 50 件しか返らず、回を重ねると新しい回が 50 件に入らない)、当たりが
    // 1 件以上・みな /links/ のページ・みなこの回の取り込み、を見る。「この回の取り込みか」は当たりの `capturedAt` で
    // 判じ、上の一覧 (`crawlArchives`) とは比べない —— 見てよいかの権限は capture-ledger が 5 秒ごとに OpenFGA へ
    // 書くので、一覧を引いた時に見えなかったこの回のアーカイブが、後の検索で見えることがある (比べると揺れる)。
    // 絞りが効いたことを見分けられるのは、索引にこの回より前の「hub」の文書が在る時 (前の回を流した stack)。
    // 作り直したばかりの索引では、絞りを無視しても通る。
    // 検索は下の `POST /api/crawls/:id/index` より先に引く: あちらは載せ残しを載せもするので、後に引くと、
    // flow の索引の段が載せたことを検索で見たことにならない。
    let crawlHits: { sourceUrl: string; capturedAt: string }[] = [];
    for (let i = 0; i < 8 && crawlHits.length === 0; i++) {
      if (i > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
      const found = await json(
        await fetch(`${WAGGLE}/api/search?q=hub&crawlId=${crawlId}`, { headers: auth() }),
      );
      expect(
        typeof found["total"],
        `検索の答えの形が違う: ${JSON.stringify(found).slice(0, 200)}`,
      ).toBe("number");
      crawlHits = found["hits"] as { sourceUrl: string; capturedAt: string }[];
    }
    expect(crawlHits.length, "この回で絞った検索が 1 件も当たらない").toBeGreaterThan(0);
    // 当たりの `url` は写しの urn (`urn:browserhive:snapshot:<stage>:<URL>`) で、撮ったページの URL は `sourceUrl`。
    expect(
      crawlHits.filter(
        (hit) =>
          !hit.sourceUrl.startsWith(`${FIXTURES}/links/`) ||
          !(Date.parse(hit.capturedAt) >= startedAt),
      ),
      "この回で絞った検索が、この回の取り込みでない物に当たった (絞りが効いていない)",
    ).toEqual([]);
    // 載せ残しが無いことも見る。索引の段と同じ `POST /api/crawls/:id/index` は、まだ索引に載っていない
    // このクロールのアーカイブを数えて返すので、flow の索引の段が載せ終えていれば `pending` は 0。
    const reindexed = await fetch(`${WAGGLE}/api/crawls/${crawlId}/index`, {
      method: "POST",
      headers: auth(),
    });
    const reindexedBody = await reindexed.text();
    expect(reindexed.status, reindexedBody).toBe(202);
    expect(
      (JSON.parse(reindexedBody) as Record<string, unknown>)["pending"],
      `この回のクロールに、索引の段が載せ残したアーカイブが在る: ${reindexedBody}`,
    ).toBe(0);

    // ── ③ 合本が書かれたか ──────────────────────────────────────────
    // **run が緑でも、合本が書けたとは限らない。** 合本の段は capture-ledger が 200 で返す失敗 (保管庫に書けない・
    // 検められない WACZ・入れる WACZ が無い) では投げない (クロールを止めないため) ので、② の run の成功は
    // その証拠にならない。capture-ledger が指す合本を見る。段ごとにバージョンが増え、capture-ledger が指すのは書き終えたいちばん
    // 大きいバージョン —— 最後の段の run を待った後なので、この回のアーカイブを全部含むバージョンを指している。
    const detail = await json(await fetch(`${WAGGLE}/api/crawls/${crawlId}`, { headers: auth() }));
    const replayBundle = detail["replayBundle"] as
      | { key: unknown; rev: unknown; pages: unknown; error: unknown }
      | null
      | undefined;
    expect(
      replayBundle,
      "capture-ledger がこのクロールの合本を指していない (replayBundle が null か無い) —— " +
        "最後の段の run の replay_bundle の段の log を見る",
    ).toBeTruthy();
    expect(
      replayBundle?.error,
      "合本を保管庫に書けなかった (capture-ledger の replay_bundle_error)",
    ).toBeNull();
    expect(
      Number.isInteger(replayBundle?.rev),
      `バージョンが整数でない: ${String(replayBundle?.rev)}`,
    ).toBe(true);
    expect(Number(replayBundle?.rev)).toBeGreaterThanOrEqual(1);
    // 置き場はバージョンごとに書いたら変えない。鍵が持ち主 (組織) とクロールとバージョンを言う
    expect(replayBundle?.key).toBe(
      `org/acme/crawls/${crawlId}/r${String(replayBundle?.rev)}/replay.json`,
    );
    // 1 本の WACZ の pages.jsonl には、文書の行が 1 つ以上ある
    expect(
      Number(replayBundle?.pages),
      `合本のページの行 (${String(replayBundle?.pages)}) が、この回のアーカイブ (${String(crawlArchives.size)} 本) より少ない`,
    ).toBeGreaterThanOrEqual(crawlArchives.size);

    // ── ④ 成果物が受け取り先を通ったか ──────────────────────────────────
    // **受け取り先の有無は capture-ledger に訊く。** トークン無しの PUT は、受け取り先が在ればトークンの検査で
    // 401、無ければ route ごと無いので 404。走らせる人に env で宣言させる形は採らない ——
    // 宣言を忘れた回が緑で通る。dispatch が受け取り先を載せ忘れていた間 (capture-ledger #226 から)、
    // 受け取り先の値を渡した capture-ledger でもクロールは成功し、成果物は黙って BrowserHive の
    // 自前の保管庫へ置かれていた。
    //
    // **401 と 404 以外は落とす。** 見分けを誤って「受け取り先が無い」側に倒すと、この検査が黙って飛ぶ。
    const probe = await fetch(`${WAGGLE}/api/sink/${crawlId}/probe`, { method: "PUT" });
    expect(
      [401, 404],
      `受け取り先の有無を見分けられない (PUT → ${String(probe.status)})`,
    ).toContain(probe.status);
    if (probe.status === 401) {
      // この回の取り込みを、出発点の下の URL とクロールの開始時刻で絞る。`GET /api/crawls/:id`
      // は取り込んだページを返さないので、一覧 (新しい順に 50 件) から採る。見てよいかの判定は
      // ② の検索と同じなので、② が通っていればここでも見える。
      const listed = await json(await fetch(`${WAGGLE}/api/archives`, { headers: auth() }));
      const ours = (
        listed["archives"] as { sourceUrl: string; capturedAt: string; objectKey: string }[]
      ).filter(
        (archive) =>
          archive.sourceUrl.startsWith(`${FIXTURES}/links/`) &&
          Date.parse(archive.capturedAt) >= startedAt,
      );
      expect(ours.length, "この回の取り込みが capture-ledger の一覧に無い").toBeGreaterThan(0);
      for (const archive of ours) {
        // 受け取り先はクロールを作ったときに決めた `org/<組織>/<YYYY-MM>/` の下に置く。平らな鍵は
        // BrowserHive が自前の保管庫へ書いた印 —— 受け取り先が配られていない。
        expect(archive.objectKey, "受け取り先を通っていない (鍵が平ら)").toMatch(
          /^org\/acme\/\d{4}-\d{2}\//,
        );
      }
    }
  });

  /**
   * **登録した capture scripts が、ページの中で走ったか。**
   *
   * ここまでの検査は「撮れたか」「記録できたか」しか見ていない。登録済みの capture scripts が無くても、flow が
   * `scripts` を落としても、取り込みは成功しアーカイブも出る —— `complete: true` のまま。
   * その差を外から見分ける手が要る。
   *
   * web-fixtures の `/responsive-images` がそのための面で、fixture 自身がこう書いている:
   * 「1280px・DPR 1 の取り込みは要素ごとに 1 候補しか要求しないので、`autofetch` が
   * 無ければ control の `hero.svg` しか届かない」。
   *
   * つまり **`hero-2x.svg` が相手に届いたこと**が、「capture-ledger → flow → BrowserHive → ページ」の
   * 鎖が全部通った証拠になる。判定を相手のリクエストログで採るのは ① と同じ理由 ——
   * capture-ledger は「記録したこと」しか言わない。
   *
   * autofetch は capture-scripts v0.5.0 から既定に入らない（カタログの `default: false`。capture-ledger v0.64.0 は
   * 全てのバージョンを無効にして持つ）ので、名指して頼む。名指せば、capture-ledger は最新バージョンを配る。
   */
  it("登録した capture scripts が、ページの中で走る", async () => {
    await fetch(`${FIXTURES_HOST}/__reset`, { method: "POST" });

    const started = await fetch(`${WAGGLE}/api/crawls`, {
      method: "POST",
      headers: { ...auth(), ...startKey(), "content-type": "application/json" },
      // 起点は 1 枚、辿らない。届いた要求はこの 1 枚のぶんだけになる。
      body: JSON.stringify({
        seeds: [`${FIXTURES}/responsive-images`],
        maxDepth: 0,
        scripts: [{ catalog: "autofetch" }],
      }),
    });
    const startedBody = await started.text();
    expect(
      started.status,
      startedBody +
        (started.status === 400
          ? " —— autofetch は登録されていますか (capture-ledger: pnpm run capture-scripts import .upstream/capture-scripts)"
          : started.status === 409
            ? " —— 走行中のクロールが残っています。**この試験が途中で落ちると必ずこうなる**"
            : ""),
    ).toBe(202);
    const crawlId = String((JSON.parse(startedBody) as Record<string, unknown>)["crawlId"]);

    let state = "running";
    for (let i = 0; i < 100 && state === "running"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const got = await json(await fetch(`${WAGGLE}/api/crawls/${crawlId}`, { headers: auth() }));
      state = String(got["state"]);
      if (state !== "running") {
        expect(state, `stopReason=${String(got["stopReason"])}`).toBe("succeeded");
        // capture-ledger が何を固定したか。**走ったことと、記録したことは別の主張**なので両方見る。
        const scripts = got["scripts"] as {
          id: string;
          sha256: string;
          jsSha256: string | null;
          compiledWith: { typescript: string; hostTypes: string } | null;
        }[];
        expect(
          scripts.map((script) => script.id),
          "capture-ledger が名指した autofetch を配っていない",
        ).toEqual(["autofetch"]);
        // 走った JS の hash と変換の記録が、報告で capture-ledger に戻っている。登録済みの capture scripts の sha256 は TS の物なので、
        // JS の物と同じなら「変換されていない」。
        for (const script of scripts) {
          expect(
            script.jsSha256,
            `${script.id}: JS の hash が capture-ledger に戻っていない`,
          ).toMatch(/^[0-9a-f]{64}$/);
          expect(script.jsSha256, `${script.id}: JS の hash が TS の hash と同じ`).not.toBe(
            script.sha256,
          );
          expect(script.compiledWith?.typescript).toMatch(/^\d+\.\d+\.\d+$/);
          expect(script.compiledWith?.hostTypes).toMatch(/^v\d+\.\d+\.\d+$/);
        }
      }
    }
    expect(state, "クロールが終わらなかった").not.toBe("running");

    const counts = (await json(await fetch(`${FIXTURES_HOST}/__request-counts`))) as Record<
      string,
      number
    >;

    // control —— ブラウザが自分で要求する 1 枚。0 なら取り込み自体が届いていないので、
    // 下の判定は空振りになる。**先にここで落とす。**
    expect(counts["/assets/hero.svg"], "取り込みが届いていない").toBeGreaterThan(0);

    // **ここが本題。** 1280px・DPR 1 のブラウザは -2x を要求しない。届いているなら、
    // 登録済みの autofetch がページの中で走った。
    expect(
      counts["/assets/hero-2x.svg"],
      "autofetch が走っていない —— 登録済みの capture scripts・flow の scripts・BrowserHive の受け皿のどれかで切れている",
    ).toBeGreaterThan(0);
  });

  /**
   * **Capture scripts を空にしたクロールは、何も走らせずに成功する。**
   *
   * 上の試験の対照。同じページ・同じ条件で、capture-ledger に `scripts: []` (「何も走らせない」という意思) を渡す。
   * compile の段は capture scripts が空でも 200 で通し (ts-compile-service v0.2.1 から)、BrowserHive はページの中で
   * 何も走らせない。その証拠は fixtures の request log に在る —— autofetch が居なければ hero-2x.svg は
   * 誰も要求しない。これが無いと、上の試験の hero-2x.svg が本当に autofetch の仕業かを、走らなかった
   * ときの姿と比べて言えない。
   *
   * compile の段が空を断るバージョン (v0.2.0 まで) では、capture-ledger の error に "[compile] compile 400 …" が残って
   * state で落ちる。その文面をそのまま失敗の理由にする。
   */
  it("Capture scripts を空にしたクロールは、何も走らせずに成功する", async () => {
    await fetch(`${FIXTURES_HOST}/__reset`, { method: "POST" });

    const started = await fetch(`${WAGGLE}/api/crawls`, {
      method: "POST",
      headers: { ...auth(), ...startKey(), "content-type": "application/json" },
      body: JSON.stringify({
        seeds: [`${FIXTURES}/responsive-images`],
        maxDepth: 0,
        scripts: [],
      }),
    });
    const startedBody = await started.text();
    expect(started.status, startedBody).toBe(202);
    const crawlId = String((JSON.parse(startedBody) as Record<string, unknown>)["crawlId"]);

    let got: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      got = await json(await fetch(`${WAGGLE}/api/crawls/${crawlId}`, { headers: auth() }));
      if (got["state"] !== "running") break;
    }
    expect(got["state"], String(got["error"])).toBe("succeeded");
    // capture-ledger は capture scripts を空で固定した (省略なら capture-ledger の既定が入る)
    expect(got["scripts"]).toEqual([]);

    const counts = (await json(await fetch(`${FIXTURES_HOST}/__request-counts`))) as Record<
      string,
      number
    >;
    // control —— 取り込みは届いている
    expect(counts["/assets/hero.svg"], "取り込みが届いていない").toBeGreaterThan(0);
    // **ここが本題。** autofetch が居ないので -2x は誰も要求しない。上の試験の hero-2x.svg が
    // autofetch の仕業である証拠は、この 0 と対にして初めて言える
    expect(counts["/assets/hero-2x.svg"] ?? 0, "capture scripts が空なのに何かが走った").toBe(0);
  });

  /**
   * **`scripts` を省いたクロールに、autofetch は入らない。**
   *
   * 上の 2 本のもう 1 つの対照。autofetch は capture-scripts v0.5.0 から既定に入らず、capture-ledger は全てのバージョンを
   * 無効にして持つ。だから何も名指さないクロールは走らせない。
   * capture-ledger が固定した顔ぶれと、相手のリクエストログの両方で見る: 顔ぶれに居なくても、ページの中で
   * 走っていれば hero-2x.svg が届く。
   */
  it("scripts を省いたクロールに、autofetch は入らない", async () => {
    await fetch(`${FIXTURES_HOST}/__reset`, { method: "POST" });

    const started = await fetch(`${WAGGLE}/api/crawls`, {
      method: "POST",
      headers: { ...auth(), ...startKey(), "content-type": "application/json" },
      body: JSON.stringify({ seeds: [`${FIXTURES}/responsive-images`], maxDepth: 0 }),
    });
    const startedBody = await started.text();
    expect(started.status, startedBody).toBe(202);
    const crawlId = String((JSON.parse(startedBody) as Record<string, unknown>)["crawlId"]);

    let got: Record<string, unknown> = {};
    for (let i = 0; i < 100; i++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      got = await json(await fetch(`${WAGGLE}/api/crawls/${crawlId}`, { headers: auth() }));
      if (got["state"] !== "running") break;
    }
    expect(got["state"], String(got["error"])).toBe("succeeded");
    const ids = (got["scripts"] as { id: string }[]).map((script) => script.id);
    // 既定は空ではない（空なら capture-ledger は 400 で断る）。その中に autofetch が居ない
    expect(ids.length, "既定の capture scripts が走っていない").toBeGreaterThan(0);
    expect(
      ids,
      "既定に autofetch が入っている —— capture-ledger は capture-scripts v0.5.0 以降を取り込んだか",
    ).not.toContain("autofetch");

    const counts = (await json(await fetch(`${FIXTURES_HOST}/__request-counts`))) as Record<
      string,
      number
    >;
    // control —— 取り込みは届いている
    expect(counts["/assets/hero.svg"], "取り込みが届いていない").toBeGreaterThan(0);
    expect(
      counts["/assets/hero-2x.svg"] ?? 0,
      "既定の capture scripts の中で autofetch が走った",
    ).toBe(0);
  });

  /**
   * **型が通らない capture script を登録すると、クロールは compile の段で落ちる。**
   *
   * 登録済みの capture scripts は tag を経ずに CLI でも足せる。だから capture-scripts の CI が緑でも、走る前にもう 1 か所の
   * 門番が要る —— flow の `compile` の段 (ts-compile-service)。ここではその門番が本当に段を落とし、
   * capture-ledger の行が failed で締められる (fail_crawl) ことを見る。落ちる理由に型エラーの code が載るのは、
   * Windmill の履歴を開かなくても capture-ledger だけで「なぜ落ちたか」が読めるようにするため。
   *
   * 壊れた 1 本は試験の最後に消す。残すと以後のクロールが全部ここで落ちる。
   */
  it("型が通らない capture script を登録すると、クロールは compile の段で落ちる", async () => {
    const ledgerDir = process.env["E2E_LEDGER_DIR"] ?? resolve(process.cwd(), "../capture-ledger");
    const broken = fileURLToPath(new URL("./fixtures/broken-script.txt", import.meta.url));
    const ledger = (...args: string[]): string =>
      execFileSync("pnpm", ["run", "--silent", "capture-scripts", ...args], {
        cwd: ledgerDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });

    ledger("add", "broken", "--file", broken, "--phase", "behavior");
    try {
      const started = await fetch(`${WAGGLE}/api/crawls`, {
        method: "POST",
        headers: { ...auth(), ...startKey(), "content-type": "application/json" },
        body: JSON.stringify({ seeds: [`${FIXTURES}/responsive-images`], maxDepth: 0 }),
      });
      const startedBody = await started.text();
      expect(started.status, startedBody).toBe(202);
      const crawlId = String((JSON.parse(startedBody) as Record<string, unknown>)["crawlId"]);

      let got: Record<string, unknown> = { state: "running" };
      for (let i = 0; i < 100 && got["state"] === "running"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 3000));
        got = await json(await fetch(`${WAGGLE}/api/crawls/${crawlId}`, { headers: auth() }));
      }
      expect(got["state"], `stopReason=${String(got["stopReason"])}`).toBe("failed");
      // fail_crawl が段の例外の文をそのまま reason に送り、capture-ledger は crawls.error に入れて
      // GET /api/crawls/:id の `error` で返す (stopReason は "failed" の 1 語)。診断の code まで capture-ledger に残る
      const reason = String(got["error"]);
      expect(reason, "落ちた段が compile ではない").toContain("compile 422");
      expect(reason, "型エラーの code が error に無い").toContain("TS2322");
    } finally {
      ledger("rm", "broken");
    }
  });

  /**
   * **このクロール専用の script は、登録済みの capture scripts と同じ道でページの中まで届く。** capture-ledger は capture scripts として登録せずに行の写しを作り
   * (`inline-<name>`・バージョン 1)、flow は区別せずに変換して BrowserHive へ渡す。並びは頼んだとおり。
   */
  it("このクロール専用の script と登録済みの capture scripts を並べると、頼んだ順に写り、どちらもページの中で走る", async () => {
    await resetFixtures();
    const run = randomUUID().slice(0, 8);
    const got = await finished(
      await startCrawl({
        seeds: [`${FIXTURES}/responsive-images`],
        maxDepth: 0,
        scripts: [
          { inline: { name: "probe", phase: "behavior", source: probe(run) } },
          { catalog: "autofetch" },
        ],
      }),
    );
    expect(got["state"], String(got["error"])).toBe("succeeded");
    const scripts = got["scripts"] as {
      id: string;
      jsSha256: string | null;
      inline?: { name: string; phase: string; bytes: number };
    }[];
    // 頼んだ並びのまま写る。そのクロール専用の物にだけ、頼んだ要素が返る（大きさだけ —— source は運ばない）
    expect(scripts.map((script) => script.id)).toEqual(["inline-probe", "autofetch"]);
    expect(scripts[0]?.inline).toEqual({
      name: "probe",
      phase: "behavior",
      bytes: Buffer.byteLength(probe(run)),
    });
    expect(scripts[1]).not.toHaveProperty("inline");
    // 書いた物は、名前で引くエンドポイントから取り戻す（capture-ledger v0.59.0。画面の「欄に戻す」が使う）
    const back = await json(
      await fetch(`${WAGGLE}/api/crawls/${String(got["crawlId"])}/inline/probe`, {
        headers: auth(),
      }),
    );
    expect(back["source"], "名前で引くエンドポイントが、書いた TS を返さない").toBe(probe(run));
    // どちらも変換され、走った JS の hash が報告で capture-ledger に戻っている
    for (const script of scripts) {
      expect(script.jsSha256, `${script.id}: JS の hash が capture-ledger に戻っていない`).toMatch(
        /^[0-9a-f]{64}$/,
      );
    }

    const counts = await requestCounts();
    // control —— 取り込みは届いている。0 なら下の判定は空振り
    expect(counts["/assets/hero.svg"], "取り込みが届いていない").toBeGreaterThan(0);
    expect(
      counts[mark(run, "complete")] ?? 0,
      "このクロール専用の script が、読み込みの後に走っていない",
    ).toBeGreaterThan(0);
    expect(
      counts["/assets/hero-2x.svg"] ?? 0,
      "登録済みの autofetch が走っていない",
    ).toBeGreaterThan(0);
  });

  /**
   * **同じ TS を、遷移の前で頼み直す。** 2 本とも同じ source なので、2 本目は ts-compile-service の
   * cache に当たる。cache が答えごと覚えていたバージョン (v0.2.2 まで) は 1 本目の phase (behavior) を返し、
   * crawl_host は読み込みの後で走らせる —— どこにも誤りが出ないまま、印は complete になる。
   *
   * 印の token は 2 本で 1 つにする。変えると source が変わって cache に当たらず、この試験は何も
   * 言わない。どちらのクロールの印かは、間の `/__reset` で分ける。
   */
  it("同じ TS を遷移の前で頼み直すと、遷移の前に走る", async () => {
    const run = randomUUID().slice(0, 8);
    const crawl = async (phase: "behavior" | "preload") =>
      finished(
        await startCrawl({
          seeds: [`${FIXTURES}/plain-html`],
          maxDepth: 0,
          scripts: [{ inline: { name: "probe", phase, source: probe(run) } }],
        }),
      );

    await resetFixtures();
    const first = await crawl("behavior");
    expect(first["state"], String(first["error"])).toBe("succeeded");
    // control —— 印の仕組みそのものが効いている。0 なら下の判定は空振り
    expect(
      (await requestCounts())[mark(run, "complete")] ?? 0,
      "読み込みの後の印が付かない",
    ).toBeGreaterThan(0);

    await resetFixtures();
    const second = await crawl("preload");
    expect(second["state"], String(second["error"])).toBe("succeeded");
    const counts = await requestCounts();
    expect(counts[mark(run, "loading")] ?? 0, "遷移の前に走っていない").toBeGreaterThan(0);
    expect(
      counts[mark(run, "complete")] ?? 0,
      "読み込みの後に走った —— 変換の cache が phase を取り違えた",
    ).toBe(0);
  });

  /**
   * **型の通らない「このクロール専用の script」は、compile の段でクロールごと落ちる。** 登録した capture scripts の broken の試験と違い、
   * CLI で登録して消す手間が無い —— このクロール専用の script は行の写しにだけ在る。
   */
  it("型の通らない「このクロール専用の script」は、compile の段でクロールごと落ちる", async () => {
    const got = await finished(
      await startCrawl({
        seeds: [`${FIXTURES}/plain-html`],
        maxDepth: 0,
        scripts: [
          {
            inline: {
              name: "broken",
              phase: "behavior",
              source: `(() => {\n  const n: number = "x";\n})();\n`,
            },
          },
        ],
      }),
    );
    expect(got["state"], `stopReason=${String(got["stopReason"])}`).toBe("failed");
    const reason = String(got["error"]);
    expect(reason, "落ちた段が compile ではない").toContain("compile 422");
    expect(reason, "型エラーの code が error に無い").toContain("TS2322");
    expect(reason, "診断が、このクロール専用の script を名指していない").toContain(
      "inline-broken.ts",
    );
  });

  /**
   * **型の誤りがいくつあっても、クロールは failed で締まり、次を塞がない。** 束ねた JS を貼ると
   * 診断は数百件になる。全部を reason に載せると capture-ledger の /failed（2,000 字まで）が 400 で断り、
   * running の行が残って、次のクロールが全部 409 になる（v0.24.2 まで）。
   */
  it("型の誤りが多い TS でも、クロールは failed で締まり、次を塞がない", async () => {
    // 1 行に 1 件（TS2322）。300 件の診断を全部載せると、reason は 2,000 字を大きく超える
    const lines = Array.from({ length: 300 }, (_, i) => `  const v${String(i)}: number = "x";`);
    const got = await finished(
      await startCrawl({
        seeds: [`${FIXTURES}/plain-html`],
        maxDepth: 0,
        scripts: [
          {
            inline: {
              name: "many",
              phase: "behavior",
              source: `(() => {\n${lines.join("\n")}\n})();\n`,
            },
          },
        ],
      }),
    );
    expect(got["state"], "締まらずに running のまま —— 失敗の文を capture-ledger が断った").toBe(
      "failed",
    );
    const reason = String(got["error"]);
    expect(reason, "件数が error に無い").toContain("型の誤り 300 件");
    expect(reason, "最初の診断が、このクロール専用の script の行を名指していない").toContain(
      "inline-many.ts:2:9 TS2322",
    );
    expect(reason.length, "reason が capture-ledger の上限を超えた").toBeLessThanOrEqual(2000);

    // 次を塞がない —— 締まっていなければ、ここは 409 で startCrawl が赤くなる
    const next = await finished(
      await startCrawl({ seeds: [`${FIXTURES}/plain-html`], maxDepth: 0, scripts: [] }),
    );
    expect(next["state"], String(next["error"])).toBe("succeeded");
  });
});

/**
 * **規則の並びで、辿る・撮るだけ・落とすを分ける。** web-fixtures の `/links/rules` は、規則の決め方
 * ごとにリンクを 1 本ずつ持つページ (同じホストのリーフ・暦の罠・落とすドメイン・外のホスト)。
 *
 * 判定は 3 か所で見る。**相手が受け取った物**は web-fixtures のリクエストログ、**取りに行ったが届かな
 * かった物** (外の 2 本はどちらも `.invalid` で、相手のログには来ない) は capture-ledger に載った失敗、**capture-ledger が決めた物**は
 * 判断のエンドポイントと、それを Windmill で描く調べ物の script。
 */
describe("規則の並びで辿る", () => {
  const RULES = [
    { skip: "skipped.invalid" },
    { skip: `${FIXTURES}/links/trap/` },
    { follow: "same-host" },
    { capture: "any" },
  ];

  it("前方一致とドメインで落とし、外は撮るだけにする。capture-ledger の判断と Windmill の調べ物が同じことを言う", async () => {
    await resetFixtures();
    const crawlId = await startCrawl({
      seeds: [`${FIXTURES}/links/rules`],
      maxDepth: 2,
      maxPages: 20,
      rules: RULES,
      // 規則だけを見る。登録済みの capture scripts は走らせない (速く、何が登録されているかに左右されない)
      scripts: [],
    });
    const crawl = await finished(crawlId);
    expect(crawl["state"], `stopReason=${String(crawl["stopReason"])}`).toBe("succeeded");

    // ① 相手が受け取った物。capture-ledger は「記録したこと」しか言わない
    const paths = Object.keys(await requestCounts());
    expect(paths).toContain("/links/rules");
    expect(paths, "同じホストを辿る規則で、リーフを取っていない").toContain("/links/leaf/1");
    expect(
      paths.filter((path) => path.startsWith("/links/trap/")),
      "前方一致で落としたはずの暦に触れた",
    ).toEqual([]);

    // ② 外の 2 本。撮るだけの外へは撮りに行き (届かずに失敗)、落としたドメインへは行かない
    const failures = (crawl["failures"] as { url: string }[]).map((failure) => failure.url);
    expect(failures, "撮るだけの外へ撮りに行っていない").toContain("http://outside.invalid/page");
    expect(failures, "落としたはずのドメインへ撮りに行った").not.toContain(
      "http://skipped.invalid/page",
    );

    // ③ capture-ledger が残した判断。どの規則も別々の URL 1 本ずつ。/links/rules に robots で禁じたページは無い
    const decided = await json(
      await fetch(`${WAGGLE}/api/crawls/${crawlId}/decisions`, { headers: auth() }),
    );
    const byRule: Record<string, number> = {};
    for (const row of decided["decisions"] as { rule: number; links: number }[]) {
      byRule[String(row.rule)] = (byRule[String(row.rule)] ?? 0) + row.links;
    }
    expect(byRule).toEqual({ "1": 1, "2": 1, "3": 1, "4": 1 });
    expect(decided["robots"]).toEqual([]);

    // ④ Windmill で調べ物の script を走らせると、落としたドメインの表にこのクロールが居る
    const result = (await runScript("f/waggle/inspect_domain", {
      domain: "skipped.invalid",
      days: 1,
    })) as { render_all: Record<string, unknown>[] };
    const table = result.render_all.find((item) => "table-row-object" in item)?.[
      "table-row-object"
    ] as Record<string, unknown>[] | undefined;
    expect(
      (table ?? []).slice(1).map((row) => row["クロール"]),
      JSON.stringify(result),
    ).toContain(crawlId.slice(0, 8));
  });

  it("前の規則に覆われた規則で頼むと、400 で名指されてクロールは立たない", async () => {
    const res = await fetch(`${WAGGLE}/api/crawls`, {
      method: "POST",
      headers: { ...auth(), ...startKey(), "content-type": "application/json" },
      body: JSON.stringify({
        seeds: [`${FIXTURES}/links/rules`],
        rules: [{ follow: "any" }, { skip: "skipped.invalid" }],
        scripts: [],
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "rules that can never match",
      rules: [{ rule: 2, coveredBy: 1 }],
    });
    const running = await json(
      await fetch(`${WAGGLE}/api/crawls?state=running`, { headers: auth() }),
    );
    expect(running["crawls"], "断ったのにクロールが立っている").toEqual([]);
  });
});
