import { describe, it, expect, vi, afterEach } from "vitest";
import { answeringToken, LEDGER_CLIENT_VAR, TOKEN } from "./helpers/ledger-token.js";
import {
  capturedUserAgent,
  decideBrowserDefault,
  endpointCount,
  exemptionProblem,
  main as planMain,
  needsBrowserDefault,
  parallelismFor,
  parseEndpoints,
  cutRobotsTxt,
  ROBOTS_TXT_MAX_BYTES,
  robotsLinesOf,
  robotsToken,
  robotsTxtSha256,
  type Candidate,
  type RobotsExemption,
} from "../windmill/f/waggle/plan_level.js";

/**
 * 段の計画。**この repo の Windmill script で唯一、判断が集まっている場所。**
 *
 * IO は `fetch` だけ —— robots.txt と、名乗りを解くのに要る時だけ BrowserHive の `GET /status`。
 * それを差し替えれば全部見える。Windmill も capture-ledger も browserhive も要らない。
 *
 * ここに試験が無かった間に、`respect_robots` が `null` で届いて robots が一度も
 * 読まれない状態が出荷された。**クロールは成功し、アーカイブも正常に見えた** ——
 * web-fixtures のフィクスチャで実際に取りに行った先を見るまで気づけなかった。
 */

/** BrowserHive のエンドポイントの一覧。並列度の上限になる。試験は 2 つで固定。 */
const VARS: Record<string, string> = {
  "u/admin/browserhive_endpoints": JSON.stringify(["http://bh-1:50051", "http://bh-2:50051"]),
  "u/admin/browserhive_tls_ca": "",
  // 撮った時の robots.txt の本文を置く先 (段 2)。crawl_id を渡す試験だけが読む
  "u/admin/waggle_api_url": "http://capture-ledger:7070",
  "u/admin/ledger_client": LEDGER_CLIENT_VAR,
};

/** エンドポイントが答える既定の名乗り (browser の字そのまま)。 */
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.0.0 Safari/537.36";

/**
 * `main` に、capture-ledger と同じ既定の `user_agent` (指定なしの "") を渡す。`null` は取り違えで段を落とすので、
 * 名乗りを見ない試験は "" で呼ぶ。`null` を見る試験は、名指して渡す。
 */
const main = (
  candidates: Parameters<typeof planMain>[0],
  perHostDelayMs: number,
  respectRobots: boolean | null = true,
  hostParallelism: number | null = null,
  userAgent: string | null = "",
  depth: number | null = null,
  exemptions: RobotsExemption[] | null = null,
) =>
  planMain(
    candidates,
    perHostDelayMs,
    respectRobots,
    hostParallelism,
    userAgent,
    depth,
    exemptions,
  );

vi.mock("windmill-client", () => ({
  getVariable: (path: string) => Promise.resolve(VARS[path]),
}));

/** エンドポイントごとの `GET /status` の答え。既定は 2 つとも繋がっていて、同じ字を答える。 */
type StatusAnswer = { connected: boolean; userAgent?: string } | "down" | "http500" | "not-json";
const BOTH_UP: Record<string, StatusAnswer> = {
  "http://bh-1:50051": { connected: true, userAgent: BROWSER_UA },
  "http://bh-2:50051": { connected: true, userAgent: BROWSER_UA },
};

/**
 * robots.txt と `GET /status` に答える fetch。robots.txt を取った URL と、送った名乗りを記録する
 * (`calls` は robots.txt だけ。`/status` は `statusCalls`)。
 */
const serving = (body: string | undefined, status: Record<string, StatusAnswer> = BOTH_UP) => {
  const calls: string[] = [];
  const agents: (string | undefined)[] = [];
  const statusCalls: string[] = [];
  const fake = vi.fn((input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/status")) {
      statusCalls.push(url);
      const answer = status[url.slice(0, -"/status".length)];
      if (answer === undefined || answer === "down")
        return Promise.reject(new Error("ECONNREFUSED"));
      if (answer === "http500") return Promise.resolve({ ok: false, status: 500 } as Response);
      if (answer === "not-json")
        return Promise.resolve({
          ok: true,
          json: () => Promise.reject(new SyntaxError("Unexpected token <")),
        } as Response);
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({ busy: false, browser: { url: "http://chromium:9222/", ...answer } }),
      } as Response);
    }
    calls.push(url);
    agents.push((init?.headers as Record<string, string> | undefined)?.["user-agent"]);
    if (body === undefined) return Promise.resolve({ ok: false, status: 404 } as Response);
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(body),
      // plan_level はバイトで受けて読む (段 2。500 KiB の内で切るため)
      arrayBuffer: () => Promise.resolve(new TextEncoder().encode(body).buffer),
    } as Response);
  });
  vi.stubGlobal("fetch", fake);
  return { calls, agents, statusCalls };
};

/** robots.txt を返す fetch。robots.txt を取った URL を記録する (`/status` には既定の答えを返す)。 */
const robotsServing = (body: string | undefined) => serving(body).calls;

const at = (url: string, lastFinishedAt?: string | null): Candidate => ({
  url,
  host: new URL(url).host,
  ...(lastFinishedAt === undefined ? {} : { lastFinishedAt }),
});

const HIDDEN = "User-agent: *\nDisallow: /links/hidden\n";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("robots を読むかどうか", () => {
  it("respect_robots が null でも読む", async () => {
    // **これが本丸。** flow の input_transform は、渡されていない引数を JavaScript の
    // `undefined` として評価するが、Windmill はそれを JSON の `null` にして渡す。
    // TypeScript の既定引数が効くのは `undefined` のときだけなので、`null` は素通りし、
    // falsy なので robots が一度も読まれない。
    //
    // schema に `default: true` があっても救われない —— 既定値は UI からの実行にしか
    // 埋まらず、capture-ledger は webhook で起こす (実測で確認済み)。守っているのは
    // `?? true` の 1 か所だけ。
    const calls = robotsServing(HIDDEN);
    const plan = await main([at("http://m:8080/links/hidden")], 1000, null);

    expect(calls).toEqual(["http://m:8080/robots.txt"]);
    expect(plan.groups).toHaveLength(0);
    expect(plan.skipped).toEqual([
      { url: "http://m:8080/links/hidden", reason: "robots", robotsLine: 2 },
    ]);
  });

  it("respect_robots を渡さなくても読む", async () => {
    const calls = robotsServing(HIDDEN);
    const plan = await main([at("http://m:8080/links/hidden")], 1000);
    expect(calls).toHaveLength(1);
    expect(plan.skipped).toHaveLength(1);
  });

  it("false なら一度も取りに行かない", async () => {
    // 「尊重しない」と「取得に失敗した」を同じ挙動にしない。取りに行かないことを
    // 押さえるので、`fetchRobots` が握り潰す形に変わっても赤くなる。
    const calls = robotsServing(HIDDEN);
    const plan = await main([at("http://m:8080/links/hidden")], 1000, false);

    expect(calls).toEqual([]);
    expect(plan.groups[0]!.urls).toEqual(["http://m:8080/links/hidden"]);
    expect(plan.skipped).toEqual([]);
  });

  it("robots が無ければ制限なしとして扱う", async () => {
    // 404 も接続失敗も同じ。robots.txt が無いことは「取ってはいけない」ではない。
    robotsServing(undefined);
    const plan = await main([at("http://m:8080/links/hidden")], 1000, true);
    expect(plan.groups[0]!.urls).toHaveLength(1);
  });

  it("取得が投げても止まらない", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))),
    );
    // 名乗りを指定する (BrowserHive に訊かない) ので、投げるのは robots.txt の取得だけ
    const plan = await main([at("http://m:8080/a")], 1000, true, null, "Probe/1");
    expect(plan.groups[0]!.urls).toEqual(["http://m:8080/a"]);
  });
});

describe("robots を照らす名前", () => {
  const TWO_GROUPS = [
    "User-agent: BrowserHive",
    "Disallow: /named-only",
    "Crawl-delay: 7",
    "",
    "User-agent: *",
    "Disallow: /everyone",
    "Crawl-delay: 3",
    "",
  ].join("\n");
  const CANDIDATES = [at("http://m:8080/named-only"), at("http://m:8080/everyone")];

  it("字に BrowserHive があれば、名指しの組で照らす", async () => {
    robotsServing(TWO_GROUPS);
    const plan = await main(CANDIDATES, 1000, true, null, "{chrome} BrowserHive");
    expect(plan.skipped).toEqual([
      { url: "http://m:8080/named-only", reason: "robots", robotsLine: 2 },
    ]);
    expect(plan.groups[0]!.urls).toEqual(["http://m:8080/everyone"]);
  });

  it("空の字なら * の組で照らす", async () => {
    robotsServing(TWO_GROUPS);
    const plan = await main(CANDIDATES, 1000, true, null, "");
    expect(plan.skipped).toEqual([
      { url: "http://m:8080/everyone", reason: "robots", robotsLine: 6 },
    ]);
    expect(plan.groups[0]!.urls).toEqual(["http://m:8080/named-only"]);
  });

  it("届かなければ（null）段を落とす —— 読む名乗りを決められない（crawl_host の askedUserAgent と揃える）", async () => {
    const { calls } = serving(TWO_GROUPS);
    await expect(main(CANDIDATES, 1000, true, null, null)).rejects.toThrow(
      "user_agent が届いていない",
    );
    expect(calls).toEqual([]);
  });

  it("Crawl-delay も同じ組から読む", async () => {
    robotsServing(TWO_GROUPS);
    const named = await main([at("http://m:8080/a")], 500, true, null, "Probe/1 BrowserHive");
    expect(named.groups[0]!.delayMs).toBe(7000);
    robotsServing(TWO_GROUPS);
    const everyone = await main([at("http://m:8080/a")], 500, true, null, "");
    expect(everyone.groups[0]!.delayMs).toBe(3000);
  });

  it("名指しの組が無ければ、BrowserHive でも * の組に落ちる", async () => {
    robotsServing(HIDDEN);
    const plan = await main(
      [at("http://m:8080/links/hidden")],
      1000,
      true,
      null,
      "{chrome} BrowserHive",
    );
    expect(plan.skipped).toEqual([
      { url: "http://m:8080/links/hidden", reason: "robots", robotsLine: 2 },
    ]);
  });

  it("名前は語として探す", () => {
    expect(robotsToken("{chrome} BrowserHive")).toBe("BrowserHive");
    expect(robotsToken("BrowserHive/25")).toBe("BrowserHive");
    expect(robotsToken("NotBrowserHiveAtAll")).toBe("*");
    expect(robotsToken("")).toBe("*");
    expect(robotsToken(null)).toBe("*");
  });
});

describe("Crawl-delay の扱い", () => {
  it("robots のほうが長ければ robots を採る", async () => {
    robotsServing("User-agent: *\nCrawl-delay: 3\n");
    const plan = await main([at("http://m:8080/a")], 500, true);
    expect(plan.groups[0]!.delayMs).toBe(3000);
  });

  it("設定のほうが長ければ設定を採る", async () => {
    // **上と対になっていることに意味がある。** ただし理由は `Math.min` ではない ——
    // それは上の 1 本でも赤くなる (反証で確認)。この 1 本だけが捕まえるのは
    // **「robots があれば常に robots を採る」** という実装。上の 1 本は素通りする。
    // 「長いほうを採る」を言い切るには、設定のほうが長い場合が要る。
    robotsServing("User-agent: *\nCrawl-delay: 1\n");
    const plan = await main([at("http://m:8080/a")], 5000, true);
    expect(plan.groups[0]!.delayMs).toBe(5000);
  });

  it("Crawl-delay が無ければ設定のまま", async () => {
    robotsServing("User-agent: *\n");
    const plan = await main([at("http://m:8080/a")], 2000, true);
    expect(plan.groups[0]!.delayMs).toBe(2000);
  });
});

describe("段をまたぐ待ち", () => {
  it("直前に触っていれば残りぶんだけ待つ", async () => {
    // 3000ms の間隔で、1000ms 前に終わっている → 残り 2000ms。
    robotsServing("User-agent: *\n");
    const oneSecondAgo = new Date(Date.now() - 1000).toISOString();
    const plan = await main([at("http://m:8080/a", oneSecondAgo)], 3000, true);

    // 実時間が僅かに進むので幅で見る。押さえたいのは「差し引いている」こと。
    expect(plan.groups[0]!.initialDelayMs).toBeGreaterThan(1800);
    expect(plan.groups[0]!.initialDelayMs).toBeLessThanOrEqual(2000);
  });

  it("間隔より前に終わっていれば待たない", async () => {
    // 負の値を返さないこと。`Math.max(0, …)` が無いと負の待ちが段に載る。
    robotsServing("User-agent: *\n");
    const longAgo = new Date(Date.now() - 60_000).toISOString();
    const plan = await main([at("http://m:8080/a", longAgo)], 3000, true);
    expect(plan.groups[0]!.initialDelayMs).toBe(0);
  });

  it("最初の段は待たない", async () => {
    // `lastFinishedAt` が null。触ったことがないので差し引くものが無い。
    robotsServing("User-agent: *\n");
    const plan = await main([at("http://m:8080/a", null)], 3000, true);
    expect(plan.groups[0]!.initialDelayMs).toBe(0);
  });
});

describe("ホストで束ねる", () => {
  it("ホストごとに 1 group にまとめる", async () => {
    // 束ねる単位が並列度の単位になる。崩れると 1 ホストに同時に当たる。
    robotsServing("User-agent: *\n");
    const plan = await main(
      [at("http://a:8080/1"), at("http://b:8080/1"), at("http://a:8080/2")],
      1000,
      true,
    );

    expect(plan.groups).toHaveLength(2);
    expect(plan.groups.find((g) => g.host === "a:8080")!.urls).toEqual([
      "http://a:8080/1",
      "http://a:8080/2",
    ]);
  });

  it("robots を引くのはホストにつき 1 回", async () => {
    const calls = robotsServing("User-agent: *\n");
    await main([at("http://a:8080/1"), at("http://a:8080/2"), at("http://a:8080/3")], 1000, true);
    expect(calls).toEqual(["http://a:8080/robots.txt"]);
  });

  it("全部 disallow されたホストは group ごと消える", async () => {
    // 空の group を段に残さない。残すと flow の for-loop が空回りし、
    // 「触ったが 0 件だった」と「触らなかった」の区別が付かなくなる。
    robotsServing("User-agent: *\nDisallow: /\n");
    const plan = await main([at("http://a:8080/1"), at("http://a:8080/2")], 1000, true);

    expect(plan.groups).toEqual([]);
    expect(plan.skipped).toHaveLength(2);
    expect(plan.skipped.every((s) => s.reason === "robots")).toBe(true);
  });

  it("同じホストで許可と禁止が混ざれば許可だけ残る", async () => {
    robotsServing(HIDDEN);
    const plan = await main(
      [at("http://m:8080/links/hidden"), at("http://m:8080/links/leaf/1")],
      1000,
      true,
    );

    expect(plan.groups[0]!.urls).toEqual(["http://m:8080/links/leaf/1"]);
    expect(plan.skipped).toEqual([
      { url: "http://m:8080/links/hidden", reason: "robots", robotsLine: 2 },
    ]);
  });
});

// robots-parser 3.1 で変わった、site の robots.txt の読み方（3.0.1 では逆の答え。CAPTURE-507）。
describe("robots.txt の読み方（robots-parser 3.1）", () => {
  it("生の [ の規則は、%5B の URL を断らない（予約された字の %XX は戻さない。3.0.1 は断った）", async () => {
    robotsServing("User-agent: *\nDisallow: /x[\n");
    const raw = "http://m:8080/x[y";
    const encoded = "http://m:8080/x%5By";
    const got = await main([at(raw), at(encoded)], 0, true, null, "", 1, null);
    expect(got.skipped).toEqual([{ url: raw, reason: "robots", robotsLine: 2 }]);
    expect(got.groups.flatMap((g) => g.urls)).toEqual([encoded]);
  });

  it("Crawl-delay は群を切らない（続く User-agent も同じ群に入り、その Disallow が BrowserHive にも効く）", async () => {
    robotsServing("User-agent: BrowserHive\nCrawl-delay: 1\nUser-agent: Other\nDisallow: /a\n");
    const url = "http://m:8080/a";
    const got = await main([at(url)], 0, true, null, "BrowserHive/1.0", 1, null);
    expect(got.skipped).toEqual([{ url, reason: "robots", robotsLine: 4 }]);
  });
});

/**
 * robots.txt の例外 (t-6bc6)。組織の admin が capture-ledger に登録した行に当たるページは、robots.txt が断っていても撮る。
 *
 * **判じるのはここ 1 か所**なので、ここで言い切る: 外すのは robots.txt が断ったページだけ・範囲と深さ・残りの枚数・
 * 名乗り・間隔の下限・壊れた行は当てない。行を選ぶ側 (組織・期限・取り消し) は capture-ledger の試験が見る。
 */
describe("robots.txt の例外", () => {
  /** web-fixtures の場面と同じ形: `/exempt/` の下を全部断る。Crawl-delay は無い。 */
  const EXEMPT = "User-agent: *\nDisallow: /exempt/\n";
  const AGENT = "BrowserHive/1.0 (+https://site.test/bot)";
  const HUB = "http://m:8080/exempt/hub";
  const STATUS_1 = "http://m:8080/exempt/status/1";
  const STATUS_2 = "http://m:8080/exempt/status/2";
  const LIKES = "http://m:8080/exempt/likes";

  const row = (over: Partial<RobotsExemption> = {}): RobotsExemption => {
    const base = {
      id: "7",
      host: "m:8080",
      pathPattern: "/exempt/status/*",
      scope: "links" as const,
      userAgent: AGENT,
      remaining: 5,
      ...over,
    };
    return {
      ...base,
      declaration: over.declaration ?? {
        exemptionId: base.id,
        reason: "公開の告知を残す",
        pathPattern: base.pathPattern,
        scope: base.scope,
        grantedBy: "admin@acme",
        grantedAt: "2026-11-28T00:00:00Z",
        expiresAt: "2026-12-28T00:00:00Z",
      },
    };
  };

  /** クロールの User-Agent は空、並列度は既定で、深さと行だけを替えて呼ぶ。 */
  const plan = (urls: string[], depth: number | null, rows: unknown, delayMs = 1000) =>
    main(
      urls.map((url) => at(url)),
      delayMs,
      true,
      null,
      "",
      depth,
      rows as RobotsExemption[] | null,
    );

  it("robots.txt が断り、型に当たるページは通し、行の番号と申告を載せる", async () => {
    robotsServing(EXEMPT);
    const exemption = row();
    const got = await plan([STATUS_1], 1, [exemption]);

    expect(got.skipped).toEqual([]);
    expect(got.overridden).toEqual([{ url: STATUS_1, exemptionId: "7", robotsLine: 2 }]);
    expect(got.groups).toHaveLength(1);
    expect(got.groups[0]!.urls).toEqual([STATUS_1]);
    // 申告は渡された物のまま (書き換えない)
    expect(got.groups[0]!.robotsOverrides).toEqual({ [STATUS_1]: exemption.declaration });
  });

  it("型に当たらないページは、今までどおり robots で見送る", async () => {
    robotsServing(EXEMPT);
    const got = await plan([STATUS_1, LIKES], 1, [row()]);

    expect(got.skipped).toEqual([{ url: LIKES, reason: "robots", robotsLine: 2 }]);
    expect(got.overridden).toEqual([{ url: STATUS_1, exemptionId: "7", robotsLine: 2 }]);
    expect(got.groups[0]!.urls).toEqual([STATUS_1]);
  });

  it("型は robots.txt と同じ読み方 —— 末尾の $ は、そこで終わる path にだけ当たる", async () => {
    robotsServing(EXEMPT);
    const got = await plan([HUB, `${HUB}/more`], 0, [row({ pathPattern: "/exempt/hub$" })]);

    expect(got.overridden).toEqual([{ url: HUB, exemptionId: "7", robotsLine: 2 }]);
    expect(got.skipped).toEqual([{ url: `${HUB}/more`, reason: "robots", robotsLine: 2 }]);
  });

  // robots-parser 3.1 で変わった読み方を押さえる（3.0.1 では逆の答え。CAPTURE-507）。
  // バージョンを上げて当たりが変われば、ここが知らせる。
  it("型の ~ は、URL の %7E にも当たる（RFC 9309 のとおり、符号化しない字の %XX を戻して比べる）", async () => {
    robotsServing(EXEMPT);
    const url = "http://m:8080/exempt/%7Euser";
    const got = await plan([url], 1, [row({ pathPattern: "/exempt/~user" })]);
    expect(got.overridden).toEqual([{ url, exemptionId: "7", robotsLine: 2 }]);
  });

  it("型の生の [ は、同じ字の URL に当たり、%5B の URL には当たらない（予約された字の %XX は戻さない）", async () => {
    robotsServing(EXEMPT);
    const raw = "http://m:8080/exempt/x[y";
    const encoded = "http://m:8080/exempt/x%5By";
    const got = await plan([raw, encoded], 1, [row({ pathPattern: "/exempt/x[y" })]);
    expect(got.overridden).toEqual([{ url: raw, exemptionId: "7", robotsLine: 2 }]);
    expect(got.skipped).toEqual([{ url: encoded, reason: "robots", robotsLine: 2 }]);
  });

  it("https のホストでも型が当たる（型を読ませる base の origin を、候補と揃えている）", async () => {
    robotsServing(EXEMPT);
    const url = "https://secure.test/exempt/status/1";
    const got = await plan([url], 1, [row({ host: "secure.test" })]);
    expect(got.overridden).toEqual([{ url, exemptionId: "7", robotsLine: 2 }]);
  });

  it("範囲が seeds の行は深さ 0 でだけ効き、深さ 1 では効かない（名乗りも変えない）", async () => {
    const seeds = row({ pathPattern: "/exempt/hub$", scope: "seeds" });

    robotsServing(EXEMPT);
    const seed = await plan([HUB], 0, [seeds]);
    expect(seed.overridden).toEqual([{ url: HUB, exemptionId: "7", robotsLine: 2 }]);
    expect(seed.groups[0]!.userAgent).toBe(AGENT);

    robotsServing(EXEMPT);
    const linked = await plan([HUB, "http://m:8080/open"], 1, [seeds]);
    expect(linked.overridden).toEqual([]);
    expect(linked.skipped).toEqual([{ url: HUB, reason: "robots", robotsLine: 2 }]);
    expect(linked.groups[0]!.userAgent).toBe("");
  });

  it("深さが届かなければ（null）、seeds の行は効かない（守る側）", async () => {
    robotsServing(EXEMPT);
    const got = await plan([HUB], null, [row({ pathPattern: "/exempt/hub$", scope: "seeds" })]);
    expect(got.overridden).toEqual([]);
    expect(got.skipped).toEqual([{ url: HUB, reason: "robots", robotsLine: 2 }]);
  });

  it("範囲が links の行は、深さ 0 でも 1 でも効く", async () => {
    for (const depth of [0, 1, 3]) {
      robotsServing(EXEMPT);
      const got = await plan([STATUS_1], depth, [row()]);
      expect(got.overridden, `深さ ${String(depth)}`).toEqual([
        { url: STATUS_1, exemptionId: "7", robotsLine: 2 },
      ]);
    }
  });

  it("残りが 0 の行は外さず、robots-exemption-limit で見送る", async () => {
    robotsServing(EXEMPT);
    const got = await plan([STATUS_1], 1, [row({ remaining: 0 })]);

    expect(got.groups).toEqual([]);
    expect(got.overridden).toEqual([]);
    expect(got.skipped).toEqual([
      { url: STATUS_1, reason: "robots-exemption-limit", robotsLine: 2 },
    ]);
  });

  it("残りが 1 で候補が 2 つなら、1 つを通し、1 つを robots-exemption-limit で見送る", async () => {
    robotsServing(EXEMPT);
    const exemption = row({ remaining: 1 });
    const got = await plan([STATUS_1, STATUS_2], 1, [exemption]);

    expect(got.overridden).toEqual([{ url: STATUS_1, exemptionId: "7", robotsLine: 2 }]);
    expect(got.skipped).toEqual([
      { url: STATUS_2, reason: "robots-exemption-limit", robotsLine: 2 },
    ]);
    expect(Object.keys(got.groups[0]!.robotsOverrides ?? {})).toEqual([STATUS_1]);
    // 渡された行は書き換えない (残りはこの呼び出しの中でだけ数える)
    expect(exemption.remaining).toBe(1);
  });

  it("当たる行が 2 つなら、型の長い行で外す。長さが同じなら番号の若い行", async () => {
    robotsServing(EXEMPT);
    const longer = await plan([STATUS_1], 1, [
      row({ id: "3", pathPattern: "/exempt/" }),
      row({ id: "9", pathPattern: "/exempt/status/" }),
    ]);
    expect(longer.overridden).toEqual([{ url: STATUS_1, exemptionId: "9", robotsLine: 2 }]);
    expect(longer.groups[0]!.robotsOverrides![STATUS_1]!.exemptionId).toBe("9");

    // 番号は数として比べる ("10" は "9" より後)
    robotsServing(EXEMPT);
    const younger = await plan([STATUS_1], 1, [
      row({ id: "10", pathPattern: "/exempt/status/*" }),
      row({ id: "9", pathPattern: "/exempt/status/1" }),
    ]);
    expect(younger.overridden).toEqual([{ url: STATUS_1, exemptionId: "9", robotsLine: 2 }]);
  });

  it("型の長い行の残りが尽きていれば、当たる次の行で外す", async () => {
    robotsServing(EXEMPT);
    const got = await plan([STATUS_1], 1, [
      row({ id: "9", pathPattern: "/exempt/status/", remaining: 0 }),
      row({ id: "3", pathPattern: "/exempt/" }),
    ]);
    expect(got.overridden).toEqual([{ url: STATUS_1, exemptionId: "3", robotsLine: 2 }]);
  });

  it("robots.txt が断っていないページには何も付けない（行の型に当たっていても）", async () => {
    robotsServing("User-agent: *\nDisallow: /elsewhere\n");
    const got = await plan([STATUS_1], 1, [row({ remaining: 1 })]);

    expect(got.groups[0]!.urls).toEqual([STATUS_1]);
    expect(got.overridden).toEqual([]);
    expect(got.groups[0]).not.toHaveProperty("robotsOverrides");
    expect(got.skipped).toEqual([]);
  });

  it("robots.txt が読めなかったホストでも、何も付けない", async () => {
    robotsServing(undefined);
    const got = await plan([STATUS_1], 1, [row()]);

    expect(got.groups[0]!.urls).toEqual([STATUS_1]);
    expect(got.overridden).toEqual([]);
    expect(got.groups[0]).not.toHaveProperty("robotsOverrides");
    // 行の在るホストなので、名乗りは行の字
    expect(got.groups[0]!.userAgent).toBe(AGENT);
  });

  it("外したページの在るホストでも Crawl-delay は効く", async () => {
    robotsServing(`${EXEMPT}Crawl-delay: 3\n`);
    const got = await plan([STATUS_1], 1, [row()], 500);
    expect(got.groups[0]!.delayMs).toBe(3000);
  });

  it("外したページの在るホストの間隔は 2000ms を下回らない。外していないホストは今までどおり", async () => {
    robotsServing(EXEMPT);
    const got = await main([at(STATUS_1), at("http://other:8080/a")], 500, true, null, "", 1, [
      row(),
    ]);
    expect(got.groups.find((g) => g.host === "m:8080")!.delayMs).toBe(2000);
    expect(got.groups.find((g) => g.host === "other:8080")!.delayMs).toBe(500);
  });

  it("行は在るが 1 枚も外していないホストの間隔は、今までどおり", async () => {
    robotsServing(EXEMPT);
    const got = await plan(["http://m:8080/open"], 1, [row()], 500);
    expect(got.groups[0]!.delayMs).toBe(500);
  });

  it("間隔の設定が 2000ms より長ければ、設定のまま", async () => {
    robotsServing(EXEMPT);
    const got = await plan([STATUS_1], 1, [row()], 5000);
    expect(got.groups[0]!.delayMs).toBe(5000);
  });

  it("行の在るホストは行の名乗り、無いホストはクロールの user_agent を束に載せる", async () => {
    robotsServing(EXEMPT);
    const got = await main(
      [at("http://m:8080/open"), at("http://other:8080/a")],
      1000,
      true,
      null,
      "{chrome} Probe",
      1,
      [row()],
    );
    // 断られていないページだけのホストでも、行が在れば行の名乗りで撮る
    expect(got.groups.find((g) => g.host === "m:8080")!.userAgent).toBe(AGENT);
    expect(got.groups.find((g) => g.host === "other:8080")!.userAgent).toBe("{chrome} Probe");
  });

  it("クロールの user_agent が届いていない（null）なら、行の無いホストが在れば段を落とす。行の在るホストだけなら行の名乗りで進む", async () => {
    // capture-ledger は必ず字を送る。null を "" に替えると、送り忘れが browser の字のまま黙って撮られる
    robotsServing(EXEMPT);
    await expect(
      main([at("http://other:8080/a")], 1000, true, null, null, 1, [row()]),
    ).rejects.toThrow("user_agent が届いていない");

    robotsServing(EXEMPT);
    const onlyRowHost = await main([at("http://m:8080/open")], 1000, true, null, null, 1, [row()]);
    expect(onlyRowHost.groups[0]!.userAgent).toBe(AGENT);

    // 指定なしは、capture-ledger が送る "" がそのまま載る (解くのは BrowserHive)
    robotsServing(EXEMPT);
    const unset = await main([at("http://other:8080/a")], 1000, true, null, "");
    expect(unset.groups[0]!.userAgent).toBe("");
  });

  it("robots.txt を照らす名前は、行の名乗りから決まる（BrowserHive の組が在れば、その組）", async () => {
    // クロールの user_agent は空なので、行が無ければ * の組で照らす。行の名乗りは BrowserHive/… なので名指しの組
    const TWO_GROUPS = [
      "User-agent: BrowserHive",
      "Disallow: /named-only",
      "Crawl-delay: 7",
      "",
      "User-agent: *",
      "Disallow: /everyone",
      "",
    ].join("\n");
    const urls = ["http://m:8080/named-only", "http://m:8080/everyone"];

    robotsServing(TWO_GROUPS);
    const withRow = await plan(urls, 1, [row({ pathPattern: "/nothing" })], 500);
    expect(withRow.skipped).toEqual([
      { url: "http://m:8080/named-only", reason: "robots", robotsLine: 2 },
    ]);
    expect(withRow.groups[0]!.urls).toEqual(["http://m:8080/everyone"]);
    expect(withRow.groups[0]!.delayMs).toBe(7000);

    robotsServing(TWO_GROUPS);
    const withoutRow = await plan(urls, 1, [], 500);
    expect(withoutRow.skipped).toEqual([
      { url: "http://m:8080/everyone", reason: "robots", robotsLine: 6 },
    ]);
    expect(withoutRow.groups[0]!.delayMs).toBe(500);
  });

  it("別のホストの行は当てない", async () => {
    robotsServing(EXEMPT);
    const got = await plan([STATUS_1], 1, [row({ host: "other:8080" })]);
    expect(got.overridden).toEqual([]);
    expect(got.skipped).toEqual([{ url: STATUS_1, reason: "robots", robotsLine: 2 }]);
  });

  it("robots_exemptions が null・undefined・空なら、出力は今までと同じ（overridden: [] と userAgent が足されるだけ）", async () => {
    const expected = {
      groups: [
        {
          host: "m:8080",
          urls: ["http://m:8080/open"],
          delayMs: 1000,
          initialDelayMs: 0,
          userAgent: "Probe/1 BrowserHive",
        },
      ],
      skipped: [{ url: STATUS_1, reason: "robots", robotsLine: 2 }],
      overridden: [],
      robots: [
        {
          host: "m:8080",
          origin: "http://m:8080",
          outcome: "fetched",
          httpStatus: 200,
          fetchedAt: expect.any(String),
          userAgent: "Probe/1 BrowserHive",
          token: "BrowserHive",
          lines: [{ line: 2, rule: "Disallow: /exempt/", groupLine: 1, agents: "User-agent: *" }],
          // 段 2: 取った本文の大きさと、切ったか。crawl_id を渡さない (古い flow) ので本文は置かず、sha256 は無い
          bodyBytes: 33,
          truncated: false,
        },
      ],
      parallelism: 2,
    };
    for (const rows of [null, undefined, []]) {
      robotsServing(EXEMPT);
      const got = await main(
        [at("http://m:8080/open"), at(STATUS_1)],
        1000,
        true,
        null,
        "Probe/1 BrowserHive",
        0,
        rows,
      );
      expect(got, String(rows)).toEqual(expected);
    }
  });

  describe("壊れた行は当てない（今までどおり robots.txt に従う）", () => {
    const refused = async (rows: unknown) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      robotsServing(EXEMPT);
      const got = await plan([STATUS_1], 1, rows);
      const lines = log.mock.calls.flat().join("\n");
      log.mockRestore();
      expect(got.overridden).toEqual([]);
      expect(got.skipped).toEqual([{ url: STATUS_1, reason: "robots", robotsLine: 2 }]);
      return lines;
    };

    it("名乗りの検査に通らない行。log に行の番号と訳を出す", async () => {
      const lines = await refused([row({ userAgent: "BrowserHive/1.0 Chrome/131.0" })]);
      expect(lines).toContain("行 7 を当てない");
      expect(lines).toContain("userAgent");
    });

    it("名乗りの決まりは capture-ledger の登録の検査と同じ", () => {
      const problemOf = (userAgent: string) => exemptionProblem(row({ userAgent }));
      expect(problemOf("BrowserHive/1.0")).toBeUndefined();
      expect(problemOf("BrowserHive/31.2.0-rc.1+build")).toBeUndefined();
      expect(problemOf(AGENT)).toBeUndefined();
      for (const refusedAgent of [
        "",
        "{chrome} BrowserHive",
        "Mozilla/5.0 (compatible; BrowserHive/1.0)",
        "BrowserHive/1.0 (compatible; Googlebot/2.1)",
        // 並びに無い名も、google の 1 語で塞ぐ
        "BrowserHive/1.0 (+https://site.test/AdsBot-Google)",
        "BrowserHive/1.0 (+https://site.test/GPTBot)",
        // 短い印は語の境目で当てる
        "BrowserHive/1.0 (+https://site.test/edge)",
        // URL の中の、製品の印の形
        "BrowserHive/1.0 (+https://site.test/Version/17)",
        // 注は URL 1 つだけ
        "BrowserHive/1.0 (+https://site.test/bot) extra",
        "BrowserHive/1.0 (contact admin)",
        "BrowserHive",
        `BrowserHive/1.0 (+https://site.test/${"a".repeat(512)})`,
      ]) {
        expect(problemOf(refusedAgent), refusedAgent).toBeDefined();
      }
      // 語の一部になる短い印は断らない (knowledge の edg)
      expect(problemOf("BrowserHive/1.0 (+https://site.test/knowledge)")).toBeUndefined();
    });

    it("型の壊れた行（/ で始まらない・空白・#・改行・257 字・字でない）", async () => {
      for (const pathPattern of [
        "exempt/status/",
        "/exempt/status/ x",
        "/exempt/status/#x",
        "/exempt/status/\nAllow: /",
        `/${"a".repeat(256)}`,
        42,
      ]) {
        await refused([{ ...row(), pathPattern }]);
      }
    });

    it("remaining が負・小数・数でない行", async () => {
      for (const remaining of [-1, 1.5, "3", null]) {
        await refused([{ ...row(), remaining }]);
      }
    });

    it("declaration が object でない行、番号が数字の字でない行、範囲が知らない字の行", async () => {
      await refused([{ ...row(), declaration: null }]);
      await refused([{ ...row(), declaration: "x" }]);
      await refused([{ ...row(), declaration: [] }]);
      await refused([{ ...row(), id: "seven" }]);
      await refused([{ ...row(), id: 7 }]);
      await refused([{ ...row(), scope: "all" }]);
      await refused([null]);
    });

    it("並びでない robots_exemptions", async () => {
      await refused({ id: "7" });
    });

    it("壊れた行が混ざっていても、良い行は当てる", async () => {
      robotsServing(EXEMPT);
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const got = await plan([STATUS_1], 1, [{ ...row({ id: "8" }), remaining: -1 }, row()]);
      log.mockRestore();
      expect(got.overridden).toEqual([{ url: STATUS_1, exemptionId: "7", robotsLine: 2 }]);
    });

    it("名乗りが 2 種類在るホストの行は、みな当てない。名乗りもクロールの字のまま", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      robotsServing(EXEMPT);
      const got = await main(
        [at(STATUS_1), at("http://m:8080/open")],
        1000,
        true,
        null,
        "{chrome}",
        1,
        [row(), row({ id: "8", pathPattern: "/exempt/", userAgent: "BrowserHive/2.0" })],
      );
      const lines = log.mock.calls.flat().join("\n");
      log.mockRestore();

      expect(got.overridden).toEqual([]);
      expect(got.skipped).toEqual([{ url: STATUS_1, reason: "robots", robotsLine: 2 }]);
      expect(got.groups[0]!.userAgent).toBe("{chrome}");
      expect(lines).toContain("名乗りが 2 種類");
    });

    it("この段で効かない行の名乗りは、数えない（seeds の行と links の行で名乗りが違っても、深さ 1 では links の行が効く）", async () => {
      robotsServing(EXEMPT);
      const got = await plan([STATUS_1], 1, [
        row(),
        row({ id: "8", pathPattern: "/exempt/hub$", scope: "seeds", userAgent: "BrowserHive/2.0" }),
      ]);
      expect(got.overridden).toEqual([{ url: STATUS_1, exemptionId: "7", robotsLine: 2 }]);
      expect(got.groups[0]!.userAgent).toBe(AGENT);
    });
  });
});

describe("並列度は BrowserHive のエンドポイントの数で頭を押さえる", () => {
  /**
   * エンドポイントより多くのホストを同時に回しても、余ったぶんは busy を引いて待つだけで
   * 相手から見た並列度は増えない。決めるのはここで、flow の式には置かない。
   */
  it("host_parallelism がエンドポイントより多ければエンドポイントの数", () => {
    expect(parallelismFor(4, 2)).toBe(2);
  });

  it("host_parallelism がエンドポイントより少なければそのまま", () => {
    expect(parallelismFor(1, 2)).toBe(1);
  });

  it("渡されていなければ flow の schema と同じ既定 (4) から始める", () => {
    // webhook 起動では schema の既定値が埋まらず null で届く。
    expect(parallelismFor(null, 8)).toBe(4);
    expect(parallelismFor(undefined, 2)).toBe(2);
  });

  it("0 以下でも 1 は回す", () => {
    // 0 のままだと for-loop が何も回さず、段が空で「成功」する。
    expect(parallelismFor(0, 2)).toBe(1);
  });

  it("plan に載せる", async () => {
    robotsServing(undefined);
    const plan = await main([at("http://m:8080/a")], 1000, true, 4);
    expect(plan.parallelism).toBe(2);
  });

  it("エンドポイントの一覧が空なら落ちる", () => {
    // 「並列度 0」として通すと、for-loop は何も回さずに段が空で成功する。
    expect(() => endpointCount("[]")).toThrow("空でない");
    expect(() => endpointCount("bh-1:50051")).toThrow("JSON");
  });
});

describe("robots.txt を、撮る時と同じ名乗りで読む（CAPTURE-508）", () => {
  const OPEN = "User-agent: *\nDisallow:\n";

  it("指定した字なら、その字で読み、BrowserHive には訊かない", async () => {
    const { agents, statusCalls } = serving(OPEN);
    await main([at("http://m:8080/a")], 1000, true, null, "BrowserHive/0.0-check");
    expect(agents).toEqual(["BrowserHive/0.0-check"]);
    expect(statusCalls).toEqual([]);
  });

  it('指定なし（""）なら、BrowserHive の既定の字で読む。訊くのは 1 段に 1 回、全部のエンドポイントに', async () => {
    const { agents, statusCalls } = serving(OPEN);
    await main([at("http://m:8080/a"), at("http://n:8080/b")], 1000, true, null, "");
    expect(agents).toEqual([BROWSER_UA, BROWSER_UA]);
    expect(statusCalls.sort()).toEqual(["http://bh-1:50051/status", "http://bh-2:50051/status"]);
  });

  it("{chrome} は、既定の字の HeadlessChrome/ を Chrome/ にした物で解いて読む", async () => {
    const { agents } = serving(OPEN);
    await main([at("http://m:8080/a")], 1000, true, null, "{chrome} BrowserHive");
    expect(agents).toEqual([BROWSER_UA.replace("HeadlessChrome/", "Chrome/") + " BrowserHive"]);
  });

  it("例外の行が当たるホストは、行の名乗りで読む（クロールの字が空でも、そのホストのためには訊かない）", async () => {
    const AGENT_ROW = "BrowserHive/1.0 (+https://site.test/why)";
    const exemption: RobotsExemption = {
      id: "7",
      host: "m:8080",
      pathPattern: "/x",
      scope: "links",
      userAgent: AGENT_ROW,
      remaining: 1,
      declaration: {
        reason: "r",
        grantedBy: "g",
        grantedAt: "2026-11-28T00:00:00Z",
        expiresAt: "2026-12-28T00:00:00Z",
      },
    } as unknown as RobotsExemption;
    const { agents, statusCalls } = serving(OPEN);
    await main([at("http://m:8080/a")], 1000, true, null, "", 1, [exemption]);
    expect(agents).toEqual([AGENT_ROW]);
    expect(statusCalls).toEqual([]);
  });

  it("respect_robots が false なら、BrowserHive にも訊かない", async () => {
    const { calls, statusCalls } = serving(OPEN);
    await main([at("http://m:8080/a")], 1000, false, null, "");
    expect(calls).toEqual([]);
    expect(statusCalls).toEqual([]);
  });

  it("束に載せる字は解かない（解くのは BrowserHive）", async () => {
    serving(OPEN);
    const plan = await main([at("http://m:8080/a")], 1000, true, null, "{chrome} BrowserHive");
    expect(plan.groups[0]!.userAgent).toBe("{chrome} BrowserHive");
  });

  it("1 つのエンドポイントが答えなくても、残りのエンドポイントの字で読む", async () => {
    const { agents } = serving(OPEN, { ...BOTH_UP, "http://bh-2:50051": "down" });
    await main([at("http://m:8080/a")], 1000, true, null, "");
    expect(agents).toEqual([BROWSER_UA]);
  });

  it("どのエンドポイントも答えなければ段を落とし、robots.txt を Bun の名乗りで読みに行かない", async () => {
    const { calls } = serving(OPEN, { "http://bh-1:50051": "down", "http://bh-2:50051": "down" });
    await expect(main([at("http://m:8080/a")], 1000, true, null, "")).rejects.toThrow(
      "既定の名乗りを読めない",
    );
    expect(calls).toEqual([]);
  });

  it("欄の無い答え（v32.3.0 より前の BrowserHive）が 1 つでも在れば段を落とす —— そのエンドポイントが撮ると字が食い違う", async () => {
    serving(OPEN, {
      "http://bh-1:50051": { connected: true },
      "http://bh-2:50051": { connected: true },
    });
    await expect(main([at("http://m:8080/a")], 1000, true, null, "")).rejects.toThrow(
      "v32.3.0 より前",
    );

    // 欄の在るエンドポイントが並んでいても落とす（黙って外さない）
    const { calls } = serving(OPEN, {
      "http://bh-1:50051": { connected: true, userAgent: BROWSER_UA },
      "http://bh-2:50051": { connected: true },
    });
    await expect(main([at("http://m:8080/a")], 1000, true, null, "")).rejects.toThrow(
      "http://bh-2:50051",
    );
    expect(calls).toEqual([]);
  });

  it("/status が 500 を返す・本文が JSON でないエンドポイントは、答えなかったのと同じ（残りで読む）", async () => {
    const http500 = serving(OPEN, { ...BOTH_UP, "http://bh-2:50051": "http500" });
    await main([at("http://m:8080/a")], 1000, true, null, "");
    expect(http500.agents).toEqual([BROWSER_UA]);

    const notJson = serving(OPEN, { ...BOTH_UP, "http://bh-1:50051": "not-json" });
    await main([at("http://m:8080/a")], 1000, true, null, "");
    expect(notJson.agents).toEqual([BROWSER_UA]);
  });

  it("繋がったエンドポイントどうしで字が違えば段を落とす", async () => {
    serving(OPEN, {
      "http://bh-1:50051": { connected: true, userAgent: BROWSER_UA },
      "http://bh-2:50051": { connected: true, userAgent: "Other/1" },
    });
    await expect(main([at("http://m:8080/a")], 1000, true, null, "")).rejects.toThrow(
      "エンドポイントで名乗りが違う",
    );
  });

  it("切れたエンドポイントの古い字は、繋がったエンドポイントが在れば比べない（1 つのエンドポイントだけが繋ぎ直して字が替わっても落ちない）", async () => {
    const { agents } = serving(OPEN, {
      "http://bh-1:50051": { connected: true, userAgent: "New/2" },
      "http://bh-2:50051": { connected: false, userAgent: "Old/1" },
    });
    await main([at("http://m:8080/a")], 1000, true, null, "");
    expect(agents).toEqual(["New/2"]);
  });

  it("繋がったエンドポイントが無ければ、切れたエンドポイントが控えた字で読む（字が割れていれば落とす）", async () => {
    expect(
      decideBrowserDefault([
        { target: "a", connected: false, userAgent: "Old/1" },
        { target: "b", connected: false, userAgent: "Old/1" },
      ]),
    ).toBe("Old/1");
    expect(() =>
      decideBrowserDefault([
        { target: "a", connected: false, userAgent: "Old/1" },
        { target: "b", connected: false, userAgent: "New/2" },
      ]),
    ).toThrow("エンドポイントで名乗りが違う");
  });

  it("解き方は BrowserHive の resolveUserAgent と同じ（$ を特別な記号として読まない）", () => {
    expect(capturedUserAgent("", "X HeadlessChrome/1 Y")).toBe("X HeadlessChrome/1 Y");
    expect(capturedUserAgent("{chrome} BH {chrome}", "X HeadlessChrome/1")).toBe(
      "X Chrome/1 BH X Chrome/1",
    );
    expect(capturedUserAgent("{chrome}", "A $& B")).toBe("A $& B");
    expect(needsBrowserDefault("")).toBe(true);
    expect(needsBrowserDefault("{chrome} BrowserHive")).toBe(true);
    expect(needsBrowserDefault("BrowserHive/1.0")).toBe(false);
  });

  it("エンドポイントの一覧の読み方は crawl_host の parseEndpoints と同じ", async () => {
    const crawlHost = await import("../windmill/f/waggle/crawl_host.js");
    for (const raw of [
      JSON.stringify(["http://a:1/", " https://b:2 "]),
      JSON.stringify(["http://a:1//"]),
    ]) {
      expect(parseEndpoints(raw)).toEqual(crawlHost.parseEndpoints(raw));
    }
    for (const raw of ["[]", "x", JSON.stringify(["bh-1:50051"]), JSON.stringify([""])]) {
      expect(() => parseEndpoints(raw)).toThrow();
      expect(() => crawlHost.parseEndpoints(raw)).toThrow();
    }
  });
});

describe("robots.txt を読んだ結果と当たった行（CAPTURE-475）", () => {
  /** robots.txt に、決めた答えを返す fetch (`/status` は呼ばれない字の名乗りで呼ぶ)。 */
  const answering = (answer: () => Promise<Response>) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => answer()),
    );
  };

  it("組の頭の User-agent の行を拾う（2 行並べた組・値の空の行・Crawl-delay を挟む・コメント・CRLF）", () => {
    const text = [
      "# 先頭のコメント", // 1
      "User-agent: a", // 2
      "User-agent: b  # 2 行目の名前", // 3
      "Disallow: /ab", // 4
      "", // 5
      "User-agent:", // 6 値が空: 区切りだけを開き、組に入れない
      "User-agent: c", // 7
      "Crawl-delay: 1", // 8 区切りを変えない
      "User-agent: d", // 9 同じ組に入る
      "Allow: /cd/open", // 10
      "Disallow: /cd", // 11
      "Sitemap: https://m/s.xml", // 12
      "Disallow: /cd2", // 13 Sitemap も区切りを変えない
    ].join("\r\n");
    const lines = robotsLinesOf(text);
    expect([...lines.keys()]).toEqual([4, 10, 11, 13]);
    expect(lines.get(4)).toEqual({
      line: 4,
      rule: "Disallow: /ab",
      groupLine: 2,
      agents: "User-agent: a\nUser-agent: b  # 2 行目の名前",
    });
    expect(lines.get(11)).toEqual({
      line: 11,
      rule: "Disallow: /cd",
      groupLine: 7,
      agents: "User-agent: c\nUser-agent: d",
    });
    expect(lines.get(13)?.groupLine).toBe(7);
  });

  it("行の字と組の字は 1,024 字で切る（capture-ledger の上限）", () => {
    const long = `Disallow: /${"x".repeat(2000)}`;
    const lines = robotsLinesOf(`User-agent: *\n${long}\n`);
    expect(lines.get(2)?.rule).toBe(long.slice(0, 1024));
  });

  it("見送ったページに当たった行の番号を付け、その行の字と組をホストに 1 度だけ載せる。見送りの無いホストも残す", async () => {
    robotsServing("User-agent: *\nCrawl-delay: 3\nDisallow: /links/hidden\nDisallow: /exempt/\n");
    const plan = await main(
      [
        at("http://m:8080/links/hidden"),
        at("http://m:8080/links/hidden?again=1"),
        at("http://m:8080/links/leaf/1"),
        at("http://o:8080/open"),
      ],
      1000,
    );
    expect(plan.skipped).toEqual([
      { url: "http://m:8080/links/hidden", reason: "robots", robotsLine: 3 },
      { url: "http://m:8080/links/hidden?again=1", reason: "robots", robotsLine: 3 },
    ]);
    expect(plan.robots).toEqual([
      {
        host: "m:8080",
        origin: "http://m:8080",
        outcome: "fetched",
        httpStatus: 200,
        fetchedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        // 空の字は、BrowserHive の既定の名乗りで読む (撮る時と同じ字)
        userAgent: BROWSER_UA,
        token: "*",
        lines: [
          { line: 3, rule: "Disallow: /links/hidden", groupLine: 1, agents: "User-agent: *" },
        ],
        bodyBytes: 72,
        truncated: false,
      },
      expect.objectContaining({ host: "o:8080", outcome: "fetched", lines: [] }),
    ]);
  });

  it("全部を見送ったホストも、読んだ結果と行を残す", async () => {
    robotsServing("User-agent: *\nDisallow: /\n");
    const plan = await main([at("http://a:8080/1")], 1000);
    expect(plan.groups).toEqual([]);
    expect(plan.robots).toEqual([
      expect.objectContaining({
        host: "a:8080",
        lines: [{ line: 2, rule: "Disallow: /", groupLine: 1, agents: "User-agent: *" }],
      }),
    ]);
  });

  it("4xx は missing、5xx は server-error、届かなければ unreachable。どれも全部撮り、行は無い", async () => {
    const cases: [() => Promise<Response>, string, number | undefined][] = [
      [() => Promise.resolve({ ok: false, status: 404 } as Response), "missing", 404],
      [() => Promise.resolve({ ok: false, status: 403 } as Response), "missing", 403],
      [() => Promise.resolve({ ok: false, status: 503 } as Response), "server-error", 503],
      [() => Promise.reject(new Error("ECONNREFUSED")), "unreachable", undefined],
    ];
    for (const [answer, outcome, httpStatus] of cases) {
      answering(answer);
      // 名指しの字なら BrowserHive に名乗りを訊かない (偽の fetch は robots.txt にだけ答える)
      const plan = await main([at("http://m:8080/links/hidden")], 1000, true, null, "Probe/1");
      expect(plan.groups[0]?.urls, outcome).toEqual(["http://m:8080/links/hidden"]);
      const read = plan.robots[0];
      expect(read?.outcome, outcome).toBe(outcome);
      expect(read?.httpStatus, outcome).toBe(httpStatus);
      expect(read?.fetchedAt, outcome).toEqual(expect.any(String));
      expect(read?.lines, outcome).toEqual([]);
    }
  });

  it("respect_robots が偽なら not-read で、時刻も HTTP の状態も持たない", async () => {
    const calls = robotsServing(HIDDEN);
    const plan = await main([at("http://m:8080/links/hidden")], 1000, false);
    expect(calls).toEqual([]);
    expect(plan.robots).toEqual([
      {
        host: "m:8080",
        origin: "http://m:8080",
        outcome: "not-read",
        userAgent: "",
        token: "*",
        lines: [],
      },
    ]);
  });

  it("robots.txt と scheme の違う URL（穴 2・直していない）は、行が無いまま断られ、番号 -1 を付ける", async () => {
    robotsServing("User-agent: *\nDisallow: /private\n");
    const plan = await main([at("https://m/open"), at("http://m/open")], 1000);
    // robots.txt は最初の URL の scheme (https) の 1 本だけ。http の URL は規則に依らず断られる
    expect(plan.skipped).toEqual([{ url: "http://m/open", reason: "robots", robotsLine: -1 }]);
    expect(plan.robots[0]?.lines).toEqual([]);
  });

  it("例外の行で外したページにも、外した行の番号を付ける", async () => {
    robotsServing("User-agent: *\nDisallow: /exempt/\n");
    const plan = await main([at("http://m:8080/exempt/hub")], 1000, true, null, "", 0, [
      {
        id: "7",
        host: "m:8080",
        pathPattern: "/exempt/",
        scope: "seeds",
        userAgent: "BrowserHive/1.0 (+https://site.test/bot)",
        remaining: 1,
        declaration: {
          exemptionId: "7",
          reason: "公開の告知を残す",
          pathPattern: "/exempt/",
          scope: "seeds",
          grantedBy: "admin@acme",
          grantedAt: "2026-11-28T00:00:00Z",
          expiresAt: "2026-12-28T00:00:00Z",
        },
      },
    ]);
    expect(plan.overridden).toEqual([
      { url: "http://m:8080/exempt/hub", exemptionId: "7", robotsLine: 2 },
    ]);
    expect(plan.robots[0]?.lines).toEqual([
      { line: 2, rule: "Disallow: /exempt/", groupLine: 1, agents: "User-agent: *" },
    ]);
  });
});

describe("NUL を含む robots.txt（capture-ledger の text は 0x00 を持てない）", () => {
  it("NUL は U+FFFD に替えてから照らし、行の番号と判定は変わらない", async () => {
    robotsServing("User-agent: *\u0000\nDisallow: /links/hidden\u0000x\n");
    const plan = await main([at("http://m:8080/links/hidden")], 1000);
    // 替えた後の型 "/links/hidden\uFFFDx" は /links/hidden に当たらない (替える前も NUL が残って当たらない)
    expect(plan.skipped).toEqual([]);
    robotsServing("User-agent: *\u0000\nDisallow: /links/hidden\n# \u0000\n");
    const hit = await main([at("http://m:8080/links/hidden")], 1000);
    expect(hit.skipped).toEqual([
      { url: "http://m:8080/links/hidden", reason: "robots", robotsLine: 2 },
    ]);
    expect(hit.robots[0]?.lines).toEqual([
      { line: 2, rule: "Disallow: /links/hidden", groupLine: 1, agents: "User-agent: *\uFFFD" },
    ]);
    expect(JSON.stringify(hit)).not.toContain("\\u0000");
  });
});

describe("撮った時の robots.txt の本文（CAPTURE-475 の段 2）", () => {
  const CRAWL = "d272d256-e528-4581-bb4e-8d9477d78196";
  const BODY = "User-agent: *\nDisallow: /links/hidden\n";

  it("500 KiB の内なら切らない。超えれば、その内の最後の改行の後で切る", () => {
    expect(cutRobotsTxt(BODY)).toEqual({ body: BODY, truncated: false });
    const line = `Disallow: /${"x".repeat(88)}\n`; // 100 バイト
    const big = line.repeat(6000); // 600,000 バイト
    const cut = cutRobotsTxt(big);
    expect(cut.truncated).toBe(true);
    expect(cut.body).toBe(line.repeat(5120)); // 512,000 バイトちょうど (改行で終わる)
    expect(Buffer.byteLength(cut.body)).toBe(ROBOTS_TXT_MAX_BYTES);
  });

  it("\\r だけで改行する本文も、行の途中で切らない", () => {
    const line = `Disallow: /${"x".repeat(88)}\r`; // 100 バイト
    const cut = cutRobotsTxt(line.repeat(6000));
    expect(cut.body).toBe(line.repeat(5120));
  });

  it("改行が無ければ上限で切り、UTF-8 の字の途中にしない", () => {
    const text = "あ".repeat(200_000); // 3 バイト × 200,000
    const cut = cutRobotsTxt(text);
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.body)).toBe(511_998); // 3 の倍数で上限の内
    expect(cut.body).toBe("あ".repeat(170_666));
  });

  it("UTF-8 として読めないバイトは置き換えの字（3 バイト）で数える。元のバイトでは上限の内でも切る", () => {
    // 200,000 バイトの 0xFF は、読むと U+FFFD が 200,000 字 (600,000 バイト)
    const text = new TextDecoder().decode(new Uint8Array(200_000).fill(0xff));
    const cut = cutRobotsTxt(text);
    expect(cut.truncated).toBe(true);
    expect(Buffer.byteLength(cut.body)).toBeLessThanOrEqual(ROBOTS_TXT_MAX_BYTES);
  });

  it("sha256 は本文の字を UTF-8 にしたバイトの物", () => {
    expect(robotsTxtSha256("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  /** robots.txt と、capture-ledger の本文を置くエンドポイントに答える fetch。置いた頼みを記録する。 */
  const servingWithLedger = (body: string, put: () => Promise<Response>) => {
    const puts: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal(
      "fetch",
      answeringToken((url, init) => {
        if (url.startsWith("http://capture-ledger:7070/")) {
          puts.push({ url, init });
          return put();
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(body),
          arrayBuffer: () => Promise.resolve(new TextEncoder().encode(body).buffer),
        } as Response);
      }),
    );
    return puts;
  };
  const ok = () =>
    Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve("{}") } as Response);
  const plan = (urls: string[]) =>
    planMain(
      urls.map((url) => at(url)),
      1000,
      true,
      null,
      "Probe/1",
      0,
      null,
      CRAWL,
    );

  it("取れた本文を、段の報告より先に置き、sha256 で指す。同じ段の同じ本文は 1 度だけ置く", async () => {
    const puts = servingWithLedger(BODY, ok);
    const got = await plan(["http://a:8080/links/hidden", "http://b:8080/open"]);
    const sha = robotsTxtSha256(BODY);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.url).toBe(`http://capture-ledger:7070/api/crawls/${CRAWL}/robots-txt/${sha}`);
    expect(puts[0]?.init.method).toBe("PUT");
    expect(puts[0]?.init.body).toBe(BODY);
    expect(puts[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect(puts[0]?.init.headers).toEqual({
      authorization: `Bearer ${TOKEN}`,
      "content-type": "text/plain; charset=utf-8",
    });
    expect(
      got.robots.map((read) => [read.host, read.bodySha256, read.bodyBytes, read.truncated]),
    ).toEqual([
      ["a:8080", sha, BODY.length, false],
      ["b:8080", sha, BODY.length, false],
    ]);
  });

  it("crawl_id が無い（古い flow）なら置かず、本文なしで報告する", async () => {
    const puts = servingWithLedger(BODY, ok);
    const got = await planMain(
      [at("http://a:8080/links/hidden")],
      1000,
      true,
      null,
      "Probe/1",
      0,
      null,
    );
    expect(puts).toEqual([]);
    expect(got.robots[0]?.bodySha256).toBeUndefined();
    expect(got.robots[0]?.bodyBytes).toBe(BODY.length);
  });

  it("400・413 は本文なしで報告し、5xx・401・403・404 と届かない時は段を落とす", async () => {
    for (const status of [400, 413]) {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      servingWithLedger(BODY, () =>
        Promise.resolve({ ok: false, status, text: () => Promise.resolve("no") } as Response),
      );
      const got = await plan(["http://a:8080/links/hidden"]);
      const lines = log.mock.calls.flat().join("\n");
      log.mockRestore();
      expect(got.robots[0]?.bodySha256, String(status)).toBeUndefined();
      expect(lines, String(status)).toContain("本文なしで報告する");
    }
    for (const status of [500, 503, 401, 403, 404]) {
      servingWithLedger(BODY, () =>
        Promise.resolve({ ok: false, status, text: () => Promise.resolve("no") } as Response),
      );
      await expect(plan(["http://a:8080/links/hidden"]), String(status)).rejects.toThrow(
        "置けない",
      );
    }
    servingWithLedger(BODY, () => Promise.reject(new Error("ECONNREFUSED")));
    await expect(plan(["http://a:8080/links/hidden"])).rejects.toThrow("ECONNREFUSED");
  });

  it("500 KiB を超える robots.txt は、切った本文で照らす（切った先の行の Disallow は効かない）", async () => {
    const filler = `# ${"x".repeat(97)}\n`; // 100 バイトのコメント
    const body = `User-agent: *\n${filler.repeat(5200)}Disallow: /late\n`;
    const puts = servingWithLedger(body, ok);
    const got = await plan(["http://a:8080/late"]);
    expect(got.skipped).toEqual([]);
    expect(got.groups[0]?.urls).toEqual(["http://a:8080/late"]);
    expect(got.robots[0]?.truncated).toBe(true);
    expect(got.robots[0]?.bodyBytes).toBe(Buffer.byteLength(body));
    expect(Buffer.byteLength(String(puts[0]?.init.body))).toBeLessThanOrEqual(ROBOTS_TXT_MAX_BYTES);
  });
});
