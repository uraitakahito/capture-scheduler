/**
 * 1 段ぶんの URL をホストで束ね、robots.txt を見て取ってよいものだけを残す。
 *
 * ## なぜホストで束ねるのか
 *
 * これが礼儀の仕組みそのもの。束ねた単位を flow の for-loop が **並列に**回し、
 * 1 つの束の中は `crawl_host` が **逐次**処理する。結果として
 * 「同時に触るホストは N まで、1 ホストには 1 本ずつ」になる。
 *
 * Windmill の per-key concurrency limit に頼らないのは Community Edition で効かないから
 * (`crawl_host.ts` の冒頭に詳しい)。**ループの形で強制する。**
 *
 * ## robots.txt は 1 段につき 1 ホスト 1 回
 *
 * この script は段ごとに 1 回走るので、robots も段ごとに引き直される —— 2 段なら
 * 2 回 (実測で確認)。段の中では何 URL あっても 1 回。
 *
 * 段をまたいで持ち越さないのは、持ち越す先が無いから: 段は別のジョブで、Windmill の
 * 状態は共有されない (`getState` は path と flow に紐づく)。1 段 1 回で受け入れる。
 *
 * `Crawl-delay` があれば、設定した間隔と比べて**長いほうを採る**。相手が言っている値を
 * こちらの都合で縮めない。実測: 設定 1000ms に対して web-fixtures の `Crawl-delay: 3` が
 * 勝ち、間隔は 3203 / 3014 / 3006ms になった。
 *
 * ## 並列度は BrowserHive のエンドポイントの数で頭を押さえる
 *
 * BrowserHive は browser 1 台にエンドポイント 1 つで、走行中のエンドポイントは `429 Busy` で断る
 * (`crawl_host.ts`)。エンドポイントより多くのホストを同時に回しても、余ったぶんは busy を引いて
 * 待つだけで相手から見た並列度は増えない。だから for-loop に渡す `parallelism` は
 * `min(host_parallelism, エンドポイントの数)` —— 決めるのはここで、flow の式には置かない。
 *
 * ## robots.txt の例外 (t-6bc6)
 *
 * 組織の admin が capture-ledger に登録した行 (ホスト・path の型・範囲・名乗り) に当たるページは、robots.txt が
 * 断っていても撮る。**判じるのはここ 1 か所。** どの行がこのクロールのこの段に効きうるか (組織・期限・取り消し・
 * 人か機械か・残りの枚数) は capture-ledger が決めて `robots_exemptions` で渡し、ここは robots.txt と path の型で判じる。
 *
 *   - robots.txt は今までどおり読み、`Crawl-delay` も効く。行が外すのは、robots.txt が断ったページだけ ——
 *     断っていないページには何も付けない
 *   - 行の在るホストは、行の名乗りで撮る (断っていないページも)。robots.txt を照らす名前も、その名乗りから決める
 *   - 外したページの在るホストの間隔は 2000ms より詰めない
 *   - 行の形はここでも検査する。通らない行は当てない (今までどおり robots.txt に従う側に倒れる)
 *
 * ## 何を読み、どの行に当たったかを残す (CAPTURE-475)
 *
 * robots.txt を読んだ結果 (取れた・無かった (4xx)・読めなかった (5xx)・届かなかった・読まなかった) を、ホストごとに
 * `robots` で返す。見送りの無いホストも返す —— 読めずに全部撮ったホストは、ほかのどこにも出ない。見送ったページと
 * 外したページには、当たった行の番号 (`robotsLine`) を付け、その行の字と組の `User-agent` の行をホストごとに 1 度だけ
 * `robots[].lines` に載せる。`report_level` が capture-ledger へ運ぶ (`crawl_robots`)。
 *
 * ## 撮った時の本文を残す (CAPTURE-475 の段 2)
 *
 * 取れた robots.txt は、UTF-8 として読み、UTF-8 で 500 KiB (512,000 バイト) の内の最後の改行で切ってから照らす (RFC 9309 が
 * 読む側に求める最小の量)。robots-parser 3.1.2 は 2,097,152 字まで読むので、切らずに照らすと、残した本文の外の行で断られうる。
 * 判定が変わるのは 500 KiB を超える robots.txt だけ。切った本文は、段の報告より先に capture-ledger の
 * `PUT /api/crawls/:id/robots-txt/:sha256` に置き (同じ段の同じ本文は 1 度)、`robots[].bodySha256` で指す。本文は段の結果に
 * 載せない (Windmill の job の記録と for-loop に乗せない)。
 *
 *   - capture-ledger が答えない・5xx・401・403・404 なら、段を落とす (flow が流し直す)。鍵や順の誤りは、直せば通る
 *   - 400・413 (本文そのものを断る答え) なら、本文なしで報告する。今撮れているサイトのクロールを、本文を残す仕組みの誤りで止めない
 */
import { createHash } from "node:crypto";

import robotsParser from "robots-parser";
import * as wmill from "windmill-client";

// ── capture-ledger に名乗るトークン（名乗る段はどれも同じ物を持つ。test/ledger-token.test.ts が同じかを見る）──
/**
 * capture-ledger に名乗る access token を、client credentials で取る。
 *
 * capture-ledger の IdP は Amazon Cognito (手元は代役の Floci)。Windmill の flow は機械なので、人のサインインは
 * 使えず、app client の ID と secret で M2M のトークンを取る。トークンは最長 1 日しかもたないので、
 * 変数に入れて使い回さず、段ごとに取る。設定は変数 `u/admin/ledger_client` (secret・JSON) から読む
 * —— 入れるのは capture-scheduler の `pnpm run windmill:capture-ledger-token`。
 *
 * Windmill の relative import で 1 本にまとめないのは、このバージョンの Windmill で効くかを確かめていないから。
 */
const ledgerToken = async (): Promise<string> => {
  const raw = await wmill.getVariable("u/admin/ledger_client");
  const client = JSON.parse(raw) as {
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    scope: string;
  };
  const basic = btoa(`${client.clientId}:${client.clientSecret}`);
  const res = await fetch(client.tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${basic}`,
    },
    body: `grant_type=client_credentials&scope=${encodeURIComponent(client.scope)}`,
  });
  if (!res.ok) {
    throw new Error(
      `トークンを取れない: ${client.tokenUrl} → ${String(res.status)} ${(await res.text()).slice(0, 200)}` +
        " —— Floci のプールを作り直した後なら、capture-ledger で pnpm run dev:up --from idp",
    );
  }
  const { access_token: token } = (await res.json()) as { access_token?: unknown };
  if (typeof token !== "string" || token === "")
    throw new Error("token endpoint の答えに access_token が無い");
  return token;
};
// ── ここまで ──

/**
 * robots を照らす名前。字に `BrowserHive` があれば、その名前で照らす (robots-parser は名指しの組が先で、無ければ `*`)。
 * 無ければ、相手にその名前を見せていないので `*` の規則を見る (RFC 9309 §2.2.1: 名前は送る User-Agent に含める)。
 * robots.txt を取りに行くときの字は変えない。
 */
export const robotsToken = (userAgent: string | null): string =>
  /\bBrowserHive\b/.test(userAgent ?? "") ? "BrowserHive" : "*";

export interface Candidate {
  url: string;
  host: string;
  /** このホストを最後に触り終えた時刻。capture-ledger が入れる。最初の段は null。 */
  lastFinishedAt?: string | null;
}

/**
 * WACZ に書く申告。capture-ledger が行から組み、`crawl_host` が BrowserHive の `robotsOverride` にそのまま渡す
 * (BrowserHive の `model/main.smithy` の `RobotsOverride`)。**ここは中身を見ず、書き換えない。**
 */
export interface RobotsDeclaration {
  exemptionId: string;
  reason: string;
  pathPattern: string;
  scope: "seeds" | "links";
  grantedBy: string;
  grantedAt: string;
  expiresAt: string;
}

/**
 * robots.txt の例外の行。**この段に効きうる行だけを、capture-ledger が選んで渡す** (組織・期限・取り消し・
 * 人か機械か)。ここが見るのは、ホスト・範囲と深さ・path の型・残りの枚数。
 */
export interface RobotsExemption {
  /** 行の番号 (数字の字)。 */
  id: string;
  /** `url.host` の形。候補の `host` と字で比べる。 */
  host: string;
  /** robots.txt と同じ書き方の 1 行 (`*` と末尾の `$`)。 */
  pathPattern: string;
  /** `seeds` は深さ 0 だけ、`links` はどの深さにも効く。 */
  scope: "seeds" | "links";
  /** このホストで名乗る名。 */
  userAgent: string;
  /** この段で、この行で外してよい残りの枚数。 */
  remaining: number;
  declaration: RobotsDeclaration;
}

export interface HostGroup {
  host: string;
  urls: string[];
  /**
   * このホストで名乗る User-Agent。この段で効く例外の行が在れば行の名乗り、無ければクロールの `user_agent` を
   * **そのまま**運ぶ。capture-ledger は `user_agent` を必ず字で送る (指定なしは `""`)。`null` は flow か
   * capture-ledger の取り違えで、ここで `""` に替えると、名乗りを頼んだクロールが browser の字のまま黙って
   * 撮られる —— 替えずに運び、`crawl_host` が投げる (`askedUserAgent`)。
   */
  userAgent: string | null;
  /**
   * robots.txt を例外で外したページの申告 (URL → 申告)。外したページが在るときだけ持つ。`crawl_host` が、そのページの
   * 撮る要求にだけ付ける。
   */
  robotsOverrides?: Record<string, RobotsDeclaration>;
  /** このホストに対して実際に使う間隔。robots が長い値を言っていればそれ。 */
  delayMs: number;
  /**
   * **1 件目を投げる前に待つ時間。**
   *
   * 間隔は `crawl_host` の呼び出し 1 回の中でしか効かない。段は呼び出しが分かれるので、
   * これが無いと**段の境目だけ間隔が空かない** —— 実測で 521ms まで詰まった
   * (設定は 3000ms)。前の段の完了からの経過を差し引いた残りを、ここで待つ。
   */
  initialDelayMs: number;
}

export interface Skipped {
  url: string;
  reason: string;
  /** robots.txt の当たった行の番号 (`robotsLineOf`)。-1 は断られたが当たった行が無い。行の字を拾えなければ付けない。 */
  robotsLine?: number;
}

/** robots.txt を例外で外して通したページと、その行の番号。 */
export interface Overridden {
  url: string;
  exemptionId: string;
  /** robots.txt の当たった行の番号 (`Skipped` と同じ)。 */
  robotsLine?: number;
}

/**
 * robots.txt を読んだ結果。`missing` は 500 より下で ok でない答え (ほぼ 4xx。RFC 9309 では制限なし)、`server-error` は 5xx
 * (同じく全部禁止)。どれも、扱いは今までどおり制限なし。
 */
export type RobotsOutcome = "fetched" | "missing" | "server-error" | "unreachable" | "not-read";

/** 当たった行 1 つの字と組 (capture-ledger の `crawl_robots_lines`)。 */
export interface RobotsLine {
  line: number;
  rule: string;
  /** 組の頭の `User-agent` の行の番号。 */
  groupLine: number;
  /** 組の `User-agent` の行の字。2 行以上は改行で継ぐ。 */
  agents: string;
}

/** ホスト 1 つで robots.txt を読んだ結果 (capture-ledger の段の報告の `robots[]`・`crawl_robots`)。 */
export interface RobotsRead {
  /** `Candidate.host` と同じ形 (port 付き)。 */
  host: string;
  /** 読んだ robots.txt の scheme と host。 */
  origin: string;
  outcome: RobotsOutcome;
  /** fetched・missing・server-error の時だけ。 */
  httpStatus?: number;
  /** 取りに行った時刻。読まなかった時は無い。 */
  fetchedAt?: string;
  /** 読んだ名乗り (撮る時と同じ字)。 */
  userAgent: string;
  /** 照らした名。 */
  token: string;
  /** 見送ったページと外したページに当たった行。 */
  lines: RobotsLine[];
  /** 撮った時の本文の sha256 (段 2)。capture-ledger に置けた時だけ。 */
  bodySha256?: string;
  /** 取った本文の、切る前のバイトの大きさ。取れた時だけ。 */
  bodyBytes?: number;
  /** 500 KiB で切ったか。取れた時だけ。 */
  truncated?: boolean;
}

/** 残す本文の上限 (UTF-8 のバイト)。RFC 9309 §2.5 が読む側に求める最小の量 (500 KiB)。capture-ledger の上限と同じ。 */
export const ROBOTS_TXT_MAX_BYTES = 512_000;

/**
 * 本文を UTF-8 で `ROBOTS_TXT_MAX_BYTES` の内に切る。切る所は、その内の最後の改行の後 (行の途中で切ると、最後の行が別の規則と
 * して読まれうる)。改行が無ければ上限で切り、UTF-8 の字の途中にならないよう前へ戻す。`text` は読んだ後の字 (読めないバイトは
 * U+FFFD) で、大きさはその字を UTF-8 にした物で数える —— 元のバイトで数えると、U+FFFD (3 バイト) で膨らんで上限を超えうる。
 */
export const cutRobotsTxt = (text: string): { body: string; truncated: boolean } => {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= ROBOTS_TXT_MAX_BYTES) return { body: text, truncated: false };
  const head = bytes.subarray(0, ROBOTS_TXT_MAX_BYTES);
  // 改行は robots-parser と同じく \n・\r\n・\r のどれか。\r だけで改行する robots.txt も、行の途中で切らない
  const newline = Math.max(head.lastIndexOf(0x0a), head.lastIndexOf(0x0d));
  let end = newline >= 0 ? newline + 1 : ROBOTS_TXT_MAX_BYTES;
  // 改行で切らない時は、続きのバイト (10xxxxxx) の前まで戻る
  if (newline < 0) while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { body: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true };
};

/** 本文の sha256 (本文の字を UTF-8 にしたバイトの。capture-ledger の `robots_txt_bodies` の鍵)。 */
export const robotsTxtSha256 = (body: string): string =>
  createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");

export interface Plan {
  groups: HostGroup[];
  /** 取らなかったものと理由。capture-ledger に報告して `crawl_pages` に残す。 */
  skipped: Skipped[];
  /** robots.txt を例外で外して通したページ。`report_level` が結果に行の番号を付けて報告する。無ければ空。 */
  overridden: Overridden[];
  /** ホストごとに robots.txt を読んだ結果と、当たった行。`report_level` が capture-ledger に運ぶ。 */
  robots: RobotsRead[];
  /** for-loop に渡す同時数。`host_parallelism` を BrowserHive のエンドポイントの数で頭打ちにしたもの。 */
  parallelism: number;
}

/** flow の schema と同じ既定。webhook 起動では schema の既定値が埋まらないのでここにも要る。 */
const DEFAULT_HOST_PARALLELISM = 4;

/**
 * `u/admin/browserhive_endpoints` (文字列の JSON 配列) の要素数。
 *
 * 形の検査は `crawl_host.ts` の `parseEndpoints` と同じ —— エンドポイントが 1 つも無い一覧を
 * 「並列度 0」として通すと、for-loop は何も回さずに段が空で成功する。
 */
export const endpointCount = (raw: string): number => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`browserhive_endpoints が JSON ではありません: ${raw.slice(0, 80)}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(
      `browserhive_endpoints は空でない文字列の配列にしてください: ${raw.slice(0, 80)}`,
    );
  }
  return parsed.length;
};

/** 1 以上、エンドポイントの数以下。`null` は「渡されていない」で、flow の schema と同じ既定に落とす。 */
export const parallelismFor = (
  hostParallelism: number | null | undefined,
  endpoints: number,
): number => Math.max(1, Math.min(hostParallelism ?? DEFAULT_HOST_PARALLELISM, endpoints));

/**
 * `u/admin/browserhive_endpoints` を URL の並びにする。**`crawl_host.ts` の `parseEndpoints` と同じ決まり** ——
 * Windmill の script どうしは import しないので写す。変えるときは両方を変える (試験が同じ入力で同じ一覧を見張る)。
 */
export const parseEndpoints = (raw: string): string[] => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`browserhive_endpoints が JSON ではありません: ${raw.slice(0, 80)}`);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((e): e is string => typeof e === "string" && e.trim() !== "")
  ) {
    throw new Error(
      `browserhive_endpoints は空でない文字列の配列にしてください: ${raw.slice(0, 80)}`,
    );
  }
  return parsed.map((entry) => {
    const target = entry.trim().replace(/\/+$/, "");
    if (!/^https?:\/\//.test(target)) {
      throw new Error(
        `browserhive_endpoints は http(s):// の URL にしてください (BrowserHive v12 から HTTP): ${target}`,
      );
    }
    return target;
  });
};

/** 名乗りの字を解くのに、BrowserHive の既定の字が要るか。空 (指定なし) か、`{chrome}` を含む字。 */
export const needsBrowserDefault = (userAgent: string): boolean =>
  userAgent === "" || userAgent.includes("{chrome}");

/**
 * 撮る時に送られる字。**BrowserHive の `resolveUserAgent` (`src/capture/page-capturer.ts`) と同じ決まり** ——
 * 空なら browser の既定の字、`{chrome}` は既定の字の `HeadlessChrome/` を `Chrome/` にした物。置き換える字は
 * 関数で渡す (字の中の `$` を `String.replace` の記号として読ませない)。ずれれば読む字と撮る字が食い違うので、
 * e2e (`user-agent.e2e.test.ts`) が、robots.txt とページに同じ字が届くことを見張る。
 */
export const capturedUserAgent = (asked: string, browserDefault: string): string =>
  asked === ""
    ? browserDefault
    : asked.replaceAll("{chrome}", () => browserDefault.replace("HeadlessChrome/", "Chrome/"));

/** エンドポイント 1 つの `GET /status` の答えのうち、名乗りに要る所。 */
export interface EndpointIdentity {
  target: string;
  connected: boolean;
  userAgent?: string;
  /** 答えなかった・名乗りの欄が無かった訳。 */
  problem?: string;
  /** 答えたが `browser.userAgent` の欄が無い (BrowserHive v32.3.0 より前)。取り込みは受けるので、答えなかったのとは違う。 */
  stale?: boolean;
}

const STATUS_DEADLINE_MS = 10_000;

/** エンドポイント 1 つに `GET /status` を訊く。投げない (答えなかった訳を `problem` に入れて返す)。CA の渡し方は `crawl_host` と同じ。 */
const askIdentity = async (target: string, caPem: string): Promise<EndpointIdentity> => {
  const init: RequestInit & { tls?: { ca: string } } = {
    signal: AbortSignal.timeout(STATUS_DEADLINE_MS),
    ...(caPem === "" ? {} : { tls: { ca: caPem } }),
  };
  try {
    const res = await fetch(`${target}/status`, init);
    if (!res.ok) return { target, connected: false, problem: `HTTP ${String(res.status)}` };
    const body = (await res.json()) as { browser?: { connected?: unknown; userAgent?: unknown } };
    const userAgent = body.browser?.userAgent;
    const connected = body.browser?.connected === true;
    if (typeof userAgent !== "string" || userAgent === "") {
      return {
        target,
        connected,
        problem: "browser.userAgent が無い (BrowserHive v32.3.0 より前)",
        stale: true,
      };
    }
    return { target, connected, userAgent };
  } catch (error) {
    return { target, connected: false, problem: String(error) };
  }
};

/**
 * 答えから、BrowserHive の既定の名乗りを 1 つに決める。決められなければ投げる (段を落とす。Bun の名乗りには戻さない)。
 *
 * **比べるのは繋がっているエンドポイントだけ。** BrowserHive は繋ぎ直しを取り込みの中でしかしない (`GET /status` は繋ぎ直さない)。
 * Chromium の image を替えた後、切れたエンドポイントは古い字を答え続けるので、それも比べると、取り込みで繋ぎ直したエンドポイントとだけ字が
 * 割れて段が落ち、落ちた段は取り込みを送らないので、切れたエンドポイントはいつまでも繋ぎ直さない。繋がったエンドポイントが 1 つも無い時だけ、
 * 切れたエンドポイントが控えた字を使う (取り込みで繋ぎ直すまでの 1 段は、古い字で読むことがある)。
 *
 * **答えたのに欄が無いエンドポイント (BrowserHive v32.3.0 より前) が 1 つでも在れば落とす。** そのエンドポイントは取り込みを
 * 受けるので (`crawl_host` は busy か届かない時だけ次へ進む)、黙って外すと、新しいエンドポイントの字で読んだ robots.txt と、
 * 古い browser の字で撮るページが食い違う。
 *
 * 繋がったエンドポイントどうしで字が割れるのは、Chromium のバージョンを 1 台ずつ替えた時。全ての Chromium のバージョンを揃えれば戻る。
 */
export const decideBrowserDefault = (answers: EndpointIdentity[]): string => {
  const stale = answers.filter((a) => a.stale === true);
  if (stale.length > 0) {
    throw new Error(
      "名乗りを答えない BrowserHive が在る (v32.3.0 より前。そのエンドポイントが撮ると、読んだ字と撮る字が食い違う): " +
        stale.map((a) => a.target).join("; "),
    );
  }
  const named = answers.filter((a) => a.userAgent !== undefined);
  const connected = named.filter((a) => a.connected);
  const pool = connected.length > 0 ? connected : named;
  if (pool.length === 0) {
    throw new Error(
      "BrowserHive の既定の名乗りを読めない (どのエンドポイントも GET /status の browser.userAgent を答えない): " +
        answers.map((a) => `${a.target} ${a.problem ?? "?"}`).join("; "),
    );
  }
  const agents = new Set(pool.map((a) => a.userAgent));
  if (agents.size > 1) {
    throw new Error(
      "エンドポイントで名乗りが違う (robots.txt を撮る時と同じ名乗りで読めない。全ての Chromium のバージョンを揃える): " +
        pool.map((a) => `${a.target} ${a.userAgent ?? ""}`).join("; "),
    );
  }
  return pool[0]!.userAgent!;
};

/**
 * robots.txt を引く。**撮る時と同じ名乗り (`userAgent`) で取りに行く** —— 名乗りで答えを変える site がある
 * (Bun の既定の名乗りに答えない site では、規則が読めず、Disallow が効かなかった。CAPTURE-94)。
 *
 * **読めなければ「制限なし」として扱う。** 404 も接続失敗も同じ ——
 * robots.txt が無いことは、取ってはいけないという意味ではない。
 * ただし取得そのものは 1 ホスト 1 回だけにする。
 */
const fetchRobots = async (
  host: string,
  scheme: string,
  userAgent: string,
): Promise<{
  robots: ReturnType<typeof robotsParser> | undefined;
  text: string | undefined;
  outcome: Exclude<RobotsOutcome, "not-read">;
  httpStatus?: number;
  fetchedAt: string;
  bodyBytes?: number;
  truncated?: boolean;
}> => {
  const url = `${scheme}//${host}/robots.txt`;
  const fetchedAt = new Date().toISOString();
  try {
    const res = await fetch(url, {
      headers: { "user-agent": userAgent },
      signal: AbortSignal.timeout(10_000),
    });
    // 4xx は「無かった」、5xx は「読めなかった」と分けて残す (RFC 9309 §2.3.1.3・§2.3.1.4)。扱いはどちらも制限なし (今までどおり)
    if (!res.ok) {
      const outcome = res.status >= 500 ? "server-error" : "missing";
      return { robots: undefined, text: undefined, outcome, httpStatus: res.status, fetchedAt };
    }
    // バイトで受けて UTF-8 として読み (res.text() と同じ読み方。頭の BOM は落ちる)、500 KiB の内で切ってから照らす。
    // NUL (U+0000) は U+FFFD に替えてから切って照らす。capture-ledger は字を Postgres の text に持ち、text は 0x00 を持てない
    // (段の報告が 500 になる)。UTF-8 として読めないバイトが U+FFFD になるのと同じ扱いで、行の番号は変わらない
    const raw = await res.arrayBuffer();
    const { body: text, truncated } = cutRobotsTxt(
      new TextDecoder().decode(raw).replaceAll("\u0000", "\uFFFD"),
    );
    return {
      robots: robotsParser(url, text),
      text,
      outcome: "fetched",
      httpStatus: res.status,
      fetchedAt,
      bodyBytes: raw.byteLength,
      truncated,
    };
  } catch {
    return { robots: undefined, text: undefined, outcome: "unreachable", fetchedAt };
  }
};

/** 行の字と組の字の上限 (capture-ledger の `crawl_robots_lines` と同じ)。 */
const LINE_TEXT_MAX = 1024;
const clip = (text: string): string =>
  text.length > LINE_TEXT_MAX ? text.slice(0, LINE_TEXT_MAX) : text;

/**
 * robots.txt の規則の行 (Allow・Disallow) ごとに、その行の字と組の `User-agent` の行を控える。robots-parser は当たった行の
 * 番号は返すが、どの組の行かは返さないので、**robots-parser 3.1.2 の `parseRobots` と同じ区切りで読む**: 行は
 * `/\r\n|\r|\n/` で分け、2,097,152 字までを読み、`#` から後と前後の空白を落とす。`User-agent` の行が続く間は 1 つの組で、
 * Allow か Disallow の行が組を閉じる (ほかの行は区切りを変えない)。値の空の `User-agent:` の行は、組に入れずに区切りだけを開く。
 * 番号は 1 から数えた物理の行 (コメントと空の行も数える)。字は元の行の前後の空白を落とした物。
 */
export const robotsLinesOf = (text: string): Map<number, RobotsLine> => {
  const raw = text.substring(0, 2097152).split(/\r\n|\r|\n/);
  const out = new Map<number, RobotsLine>();
  let agents: { line: number; text: string }[] = [];
  // 組の字は組ごとに 1 度だけ作る (規則の行ごとに継ぎ直すと、名乗りが何万行も並ぶ robots.txt で重い)
  let agentsText: string | undefined;
  let terminated = true;
  for (let i = 0; i < raw.length; i++) {
    const physical = raw[i] ?? "";
    const hash = physical.indexOf("#");
    const content = hash > -1 ? physical.slice(0, hash) : physical;
    const colon = content.indexOf(":");
    if (colon < 0) continue;
    const key = content.slice(0, colon).trim().toLowerCase();
    if (key === "") continue;
    const value = content.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (terminated) agents = [];
      if (value !== "") agents.push({ line: i + 1, text: physical.trim() });
      agentsText = undefined;
      terminated = false;
    } else if (key === "allow" || key === "disallow") {
      const head = agents[0];
      if (head !== undefined) {
        agentsText ??= clip(agents.map((agent) => agent.text).join("\n"));
        out.set(i + 1, {
          line: i + 1,
          rule: clip(physical.trim()),
          groupLine: head.line,
          agents: agentsText,
        });
      }
      terminated = true;
    }
  }
  return out;
};

// ── robots.txt の例外の行の形 ──
// **capture-ledger の登録の検査 (`src/exemptions/validate.ts` の `pathPatternProblem`・`userAgentProblem`) と同じ決まり。
// 2 度目の検査。** 行は「robots.txt が断っていても撮る」を許す物なので、運ぶ途中で入れ替わった行や、capture-ledger の
// 検査を通らずに入った行を、ここで当てない。決まりを変える時は、capture-ledger の側と字を揃える。
const PATH_PATTERN_MAX = 256;
const USER_AGENT_MAX = 512;
/** 道具の名と、任意の括弧の注 1 つ。注に書けるのは、名乗りを説明するページの URL (`+https://…` か `+http://…`) だけ。 */
const USER_AGENT_FORM =
  /^BrowserHive\/[0-9A-Za-z.+-]{1,32}(?: \(\+(https?:\/\/[\x21-\x27\x2a-\x7e]+)\))?$/;
/** browser と、よく知られたクローラの印の語。字のどこに在っても断る (大文字小文字を問わない)。 */
const OTHER_AGENT_WORDS = [
  "mozilla",
  "chrome",
  "safari",
  "applewebkit",
  "gecko",
  "firefox",
  "msie",
  "trident",
  "crios",
  "fxios",
  "{chrome}",
  "compatible",
  "google",
  "bingbot",
  "twitterbot",
  "facebookexternalhit",
  "applebot",
  "slurp",
  "duckduckbot",
  "baiduspider",
  "yandex",
  "linkedinbot",
  "slackbot",
  "discordbot",
  "gptbot",
  "claudebot",
];
/** 短くて、ほかの語の一部にもなる印。語の境目で当てる。 */
const OTHER_AGENT_SHORT_WORDS = /\b(?:edg|edge|edga|edgios|opr|opera)\b/i;
/** URL の中の、製品の印の形 (`<語>/<数字>`)。 */
const PRODUCT_TOKEN_IN_URL = /[A-Za-z]\/\d/;

/** path の型のどこが駄目か。良ければ undefined。 */
const pathPatternProblem = (pattern: string): string | undefined => {
  if (!pattern.startsWith("/")) return "pathPattern が / で始まらない";
  if (pattern.length > PATH_PATTERN_MAX) {
    return `pathPattern が ${String(PATH_PATTERN_MAX)} 字を超える`;
  }
  // 印字できる ASCII (0x21–0x7e) だけ。改行や `#` を許すと、型を 1 行の規則として読むときに別の規則・注になる
  if (!/^[\x21-\x7e]+$/.test(pattern) || pattern.includes("#")) {
    return "pathPattern が、空白と # の無い印字できる ASCII の 1 行ではない";
  }
  return undefined;
};

/** 名乗る User-Agent のどこが駄目か。良ければ undefined。 */
const userAgentProblem = (userAgent: string): string | undefined => {
  if (userAgent.length > USER_AGENT_MAX) {
    return `userAgent が ${String(USER_AGENT_MAX)} 字を超える`;
  }
  const lower = userAgent.toLowerCase();
  if (
    OTHER_AGENT_WORDS.some((word) => lower.includes(word)) ||
    OTHER_AGENT_SHORT_WORDS.test(userAgent)
  ) {
    return "userAgent に browser かほかのクローラの名が在る";
  }
  const form = "userAgent が BrowserHive/<バージョン> (と、任意の (+https://…)) の形ではない";
  const url = USER_AGENT_FORM.exec(userAgent)?.[1];
  if (!USER_AGENT_FORM.test(userAgent)) return form;
  if (url !== undefined && !URL.canParse(url)) return form;
  if (url !== undefined && PRODUCT_TOKEN_IN_URL.test(url)) {
    return "userAgent の URL に <字>/<数字> (製品の印の形) が在る";
  }
  return undefined;
};

/**
 * 行のどこが駄目か。良ければ undefined。**export は試験のため。**
 *
 * 届くのは JSON なので、型は当てにしない (欄の型から見る)。
 */
export const exemptionProblem = (row: unknown): string | undefined => {
  if (typeof row !== "object" || row === null) return "行が object ではない";
  const { id, host, pathPattern, scope, userAgent, remaining, declaration } = row as Record<
    string,
    unknown
  >;
  // 番号は数として比べる (当たる行がいくつも在るときの順)
  if (typeof id !== "string" || !/^[0-9]+$/.test(id)) return "id が数字の字ではない";
  if (typeof host !== "string" || host === "") return "host が字ではない";
  if (scope !== "seeds" && scope !== "links") return "scope が seeds でも links でもない";
  if (typeof pathPattern !== "string") return "pathPattern が字ではない";
  const pathProblem = pathPatternProblem(pathPattern);
  if (pathProblem !== undefined) return pathProblem;
  if (typeof userAgent !== "string" || userAgent === "") return "userAgent が無い";
  const agentProblem = userAgentProblem(userAgent);
  if (agentProblem !== undefined) return agentProblem;
  if (typeof remaining !== "number" || !Number.isInteger(remaining) || remaining < 0) {
    return "remaining が 0 以上の整数ではない";
  }
  if (typeof declaration !== "object" || declaration === null || Array.isArray(declaration)) {
    return "declaration が object ではない";
  }
  return undefined;
};

/** 外したページの在るホストの間隔の下限。クロールの頼みで間隔を 0 にできても、例外で外すホストでは詰めない。 */
const EXEMPTION_MIN_DELAY_MS = 2000;

/** 検査を通った行と、この段での残りの枚数 (外すたびに減らす。渡された行は書き換えない)。 */
interface UsableExemption {
  row: RobotsExemption;
  left: number;
}

/** 形の検査を通った行だけにする。通らない行は当てず、行の番号と訳を log に出す。 */
const usableExemptions = (rows: unknown): UsableExemption[] => {
  if (rows === null || rows === undefined) return [];
  if (!Array.isArray(rows)) {
    console.log("robots_exemptions が並びではないので、例外なしで進める");
    return [];
  }
  const usable: UsableExemption[] = [];
  for (const row of rows as unknown[]) {
    const problem = exemptionProblem(row);
    if (problem === undefined) {
      const checked = row as RobotsExemption;
      usable.push({ row: checked, left: checked.remaining });
      continue;
    }
    const id = (row as { id?: unknown } | null)?.id;
    console.log(
      `robots.txt の例外の行 ${typeof id === "string" ? id : "(番号なし)"} を当てない: ${problem}`,
    );
  }
  return usable;
};

/**
 * このホストにこの段で効く行。ホストが同じで、範囲が `links` か、深さ 0 の行。
 *
 * **名乗りが 2 種類以上なら、そのホストの行はみな当てない。** capture-ledger は同じ組織・ホストの名乗りを 1 つに
 * 揃えているので、割れていれば壊れた入力 —— どちらかを選ばず、今までどおり robots.txt に従う。
 */
const exemptionsFor = (
  usable: UsableExemption[],
  host: string,
  depth: number | null,
): UsableExemption[] => {
  const effective = usable.filter(
    ({ row }) => row.host === host && (row.scope === "links" || depth === 0),
  );
  const agents = new Set(effective.map(({ row }) => row.userAgent));
  if (agents.size > 1) {
    console.log(
      `[${host}] robots.txt の例外の行の名乗りが ${String(agents.size)} 種類あるので、このホストの行は当てない: ` +
        effective.map(({ row }) => row.id).join(", "),
    );
    return [];
  }
  // 当たる行がいくつも在れば、型の長い行、次に番号の若い行
  return effective.sort(
    (a, b) =>
      b.row.pathPattern.length - a.row.pathPattern.length ||
      (BigInt(a.row.id) < BigInt(b.row.id) ? -1 : 1),
  );
};

export async function main(
  candidates: Candidate[],
  per_host_delay_ms: number,
  respect_robots: boolean | null = true,
  host_parallelism: number | null = null,
  user_agent: string | null = null,
  /** この段の深さ (起点が 0)。範囲が `seeds` の行は、深さ 0 でだけ効く。 */
  depth: number | null = null,
  /**
   * robots.txt の例外の行。capture-ledger が、この段に効きうる行だけを渡す。**`null`・`undefined`・空は「例外なし」** ——
   * Windmill は渡されない引数を `null` で渡すので、行を送らない古い capture-ledger でも今までどおり動く。
   */
  robots_exemptions: RobotsExemption[] | null = null,
  /**
   * クロールの id (CAPTURE-475 の段 2)。撮った時の robots.txt の本文を capture-ledger に置くのに使う。`null` (古い flow) なら
   * 本文を置かず、本文なしで報告する。
   */
  crawl_id: string | null = null,
): Promise<Plan> {
  const usable = usableExemptions(robots_exemptions);
  // **`null` を「未設定」として扱う。既定引数では足りない。**
  //
  // flow の input_transform は `flow_input.respect_robots` を評価し、渡されていなければ
  // JavaScript の `undefined` になる —— が、Windmill はそれを JSON の **`null`** として
  // 渡してくる。TypeScript の既定引数が効くのは `undefined` のときだけなので、`null` は
  // そのまま素通りし、falsy なので robots が一度も読まれない。
  //
  // 実測で踏んだ: `Disallow: /links/hidden` のページが取り込まれ、**クロールは成功し、
  // アーカイブも正常に見えた**。web-fixtures の fixture が無ければ気づけなかった。
  const respectRobots = respect_robots ?? true;

  const byHost = new Map<string, Candidate[]>();
  for (const c of candidates) {
    const list = byHost.get(c.host);
    if (list) list.push(c);
    else byHost.set(c.host, [c]);
  }

  const groups: HostGroup[] = [];
  const skipped: Skipped[] = [];
  const overridden: Overridden[] = [];
  const robotsReads: RobotsRead[] = [];
  // 撮った時の本文を capture-ledger に置く (同じ段の同じ本文は 1 度)。置けた本文の sha256 を返し、置けなければ undefined
  const placed = new Map<string, Promise<string | undefined>>();
  let ledger: Promise<{ base: string; token: string }> | undefined;
  const placeBody = (body: string): Promise<string | undefined> => {
    const sha256 = robotsTxtSha256(body);
    let at = placed.get(sha256);
    if (at === undefined) {
      at = (async () => {
        if (crawl_id === null) return undefined;
        ledger ??= (async () => ({
          base: await wmill.getVariable("u/admin/waggle_api_url"),
          token: await ledgerToken(),
        }))();
        const { base, token } = await ledger;
        const res = await fetch(`${base}/api/crawls/${crawl_id}/robots-txt/${sha256}`, {
          method: "PUT",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "text/plain; charset=utf-8",
          },
          body,
          // 答えない capture-ledger で段を止め続けない (時間切れは段を落とし、flow が流し直す)
          signal: AbortSignal.timeout(30_000),
        });
        if (res.ok) return sha256;
        const said = (await res.text()).slice(0, 300);
        // 本文そのものを断る答え (流し直しても通らない) は、本文なしで報告する。ほかは段を落とし、flow に流し直させる
        if (res.status === 400 || res.status === 413) {
          console.log(
            `robots.txt の本文を置けない (${String(res.status)} ${said})。本文なしで報告する`,
          );
          return undefined;
        }
        throw new Error(
          `robots.txt の本文を capture-ledger に置けない: ${String(res.status)} ${said}`,
        );
      })();
      placed.set(sha256, at);
    }
    return at;
  };
  const rawEndpoints = await wmill.getVariable("u/admin/browserhive_endpoints");

  // **名乗りはホストごとに、robots.txt を読む前に決める。** この段で効く行が在れば、そのホストのページはみな (robots.txt が
  // 断っていないページも) 行の名乗りで撮り、robots.txt もその名乗りで読んで照らす —— 相手に見せる名前と、規則を読む名前を揃える。
  const hosts = [...byHost].map(([host, list]) => {
    const exemptions = exemptionsFor(usable, host, depth);
    const userAgent = exemptions[0]?.row.userAgent ?? user_agent;
    // capture-ledger は必ず字を送る (指定なしは "")。null は flow か capture-ledger の取り違えで、撮る段の `crawl_host` も
    // 投げる (`askedUserAgent`)。読む名乗りを決められないので、ここで落とす (Bun の名乗りで読まない)。
    if (userAgent === null) {
      throw new Error(
        "user_agent が届いていない (flow.yaml の input_transforms と capture-ledger のバージョンを確かめる)",
      );
    }
    return { host, list, exemptions, userAgent };
  });

  // 字が空か `{chrome}` を含むホストを読む時だけ、BrowserHive に既定の名乗りを訊く (1 段に 1 回、全部のエンドポイントに)。
  let browserDefault: string | undefined;
  if (respectRobots && hosts.some(({ userAgent }) => needsBrowserDefault(userAgent))) {
    // 空の CA は「TLS を使わない」(`crawl_host` と同じ)。
    const caPem = await wmill.getVariable("u/admin/browserhive_tls_ca");
    browserDefault = decideBrowserDefault(
      await Promise.all(parseEndpoints(rawEndpoints).map((target) => askIdentity(target, caPem))),
    );
  }

  for (const { host, list, exemptions, userAgent } of hosts) {
    const first = list[0];
    if (first === undefined) continue;
    // scheme は最初の URL から取り、robots.txt はその scheme の 1 本だけを読む。http と https が同じホストに
    // 混ざっても、範囲の絞り込みで落ちるのは、範囲が `same-origin` で起点が 1 つの scheme の時だけ
    // (capture-ledger 側の `inScope`。見つけた URL を起点と比べる)。ほかの時は残り、robots-parser は
    // origin の違う URL を `isDisallowed` で `true` と答えるので、robots.txt を読めた時は、もう一方の
    // scheme の URL が robots.txt の規則に依らず「robots」で見送りになる (直していない)。
    const scheme = new URL(first.url).protocol;
    // 読む字は撮る時に送られる字 (空と `{chrome}` は BrowserHive の既定の字で解く)。照らす名前もこの字から決める。
    const readAs = needsBrowserDefault(userAgent)
      ? browserDefault === undefined
        ? userAgent
        : capturedUserAgent(userAgent, browserDefault)
      : userAgent;
    const read = respectRobots ? await fetchRobots(host, scheme, readAs) : undefined;
    const robots = read?.robots;
    const token = robotsToken(readAs);
    // 当たった行 (CAPTURE-475)。見送ったページと外したページの番号を引き、その行の字と組をホストごとに 1 度だけ控える
    const linesOfText =
      read?.text === undefined ? new Map<number, RobotsLine>() : robotsLinesOf(read.text);
    const hitLines = new Map<number, RobotsLine>();
    const robotsLineOf = (url: string): number | undefined => {
      const line = robots?.getMatchingLineNumber(url, token);
      if (line === -1) return -1;
      const at = typeof line === "number" ? linesOfText.get(line) : undefined;
      // 字を拾えない行 (起きないはず) は番号を付けない —— 付けると、capture-ledger が行の無い番号として段の報告ごと断る
      if (at === undefined) return undefined;
      hitLines.set(at.line, at);
      return at.line;
    };
    const lineOf = (url: string): { robotsLine?: number } => {
      const robotsLine = robotsLineOf(url);
      return robotsLine === undefined ? {} : { robotsLine };
    };
    // 型は、robots-parser に 1 行の規則として読ませる (型の読み方が robots.txt と揃う)。base は robots.txt と同じ
    // origin にする —— origin の違う URL を、robots-parser は判じない。
    const patterns = exemptions.map((exemption) => ({
      exemption,
      rule: robotsParser(
        `${scheme}//${host}/robots.txt`,
        `User-agent: *\nDisallow: ${exemption.row.pathPattern}`,
      ),
    }));

    const allowed: string[] = [];
    const robotsOverrides: Record<string, RobotsDeclaration> = {};
    for (const c of list) {
      // **robots.txt が断っていないページには何も付けない。** 行が外すのは、断られたページだけ。
      if (robots === undefined || robots.isDisallowed(c.url, token) !== true) {
        allowed.push(c.url);
        continue;
      }
      const matching = patterns
        .filter(({ rule }) => rule.isDisallowed(c.url, "*") === true)
        .map(({ exemption }) => exemption);
      if (matching.length === 0) {
        skipped.push({ url: c.url, reason: "robots", ...lineOf(c.url) });
        continue;
      }
      // 型に当たる行のうち、残りの在る最初の行で外す。どの行も残りが尽きていれば見送る
      const exemption = matching.find(({ left }) => left > 0);
      if (exemption === undefined) {
        skipped.push({ url: c.url, reason: "robots-exemption-limit", ...lineOf(c.url) });
        continue;
      }
      exemption.left -= 1;
      overridden.push({ url: c.url, exemptionId: exemption.row.id, ...lineOf(c.url) });
      robotsOverrides[c.url] = exemption.row.declaration;
      allowed.push(c.url);
    }

    // 読んだ結果は、撮るページの無いホストも残す (全部を見送ったホストも、読めずに全部撮ったホストも)
    const bodySha256 = read?.text === undefined ? undefined : await placeBody(read.text);
    robotsReads.push({
      host,
      origin: `${scheme}//${host}`,
      outcome: read?.outcome ?? "not-read",
      ...(read?.httpStatus === undefined ? {} : { httpStatus: read.httpStatus }),
      ...(read === undefined ? {} : { fetchedAt: read.fetchedAt }),
      userAgent: readAs,
      token,
      lines: [...hitLines.values()].sort((a, b) => a.line - b.line),
      ...(bodySha256 === undefined ? {} : { bodySha256 }),
      ...(read?.bodyBytes === undefined ? {} : { bodyBytes: read.bodyBytes }),
      ...(read?.truncated === undefined ? {} : { truncated: read.truncated }),
    });

    if (allowed.length === 0) continue;
    const overrode = Object.keys(robotsOverrides).length > 0;

    // #region delay
    // **長いほうを採る。** 相手が言っている値をこちらの都合で縮めない。
    const crawlDelaySec = robots?.getCrawlDelay(token);
    const politeDelayMs =
      typeof crawlDelaySec === "number" && Number.isFinite(crawlDelaySec)
        ? Math.max(per_host_delay_ms, Math.round(crawlDelaySec * 1000))
        : per_host_delay_ms;
    // robots.txt を例外で外したページの在るホストは、2000ms より詰めない (クロールの頼みで間隔を 0 にできても)。
    const delayMs = overrode ? Math.max(politeDelayMs, EXEMPTION_MIN_DELAY_MS) : politeDelayMs;

    // 前の段でこのホストを触り終えてからの経過を差し引く。
    const lastFinished = list
      .map((c) => c.lastFinishedAt)
      .find((t) => t !== null && t !== undefined);
    const sinceMs =
      lastFinished === undefined || lastFinished === null
        ? Number.POSITIVE_INFINITY
        : Date.now() - new Date(lastFinished).getTime();
    const initialDelayMs = Number.isFinite(sinceMs) ? Math.max(0, delayMs - sinceMs) : 0;
    // #endregion delay

    groups.push({
      host,
      urls: allowed,
      delayMs,
      initialDelayMs,
      userAgent,
      ...(overrode ? { robotsOverrides } : {}),
    });
  }

  const endpoints = endpointCount(rawEndpoints);
  const parallelism = parallelismFor(host_parallelism, endpoints);

  const total = groups.reduce((n, g) => n + g.urls.length, 0);
  // **robots を読んだかどうかを必ず出す。** 「見送り 0 件」は「規則が無い」と
  // 「規則を読んでいない」の両方に見えるので、区別が付くようにしておく。
  console.log(
    `${String(groups.length)} ホスト / ${String(total)} URL` +
      ` (robots: ${respectRobots ? "尊重" : "無視"}` +
      (skipped.length > 0 ? `、${String(skipped.length)} 件を見送り` : "") +
      (overridden.length > 0 ? `、${String(overridden.length)} 件を例外で外した` : "") +
      `、同時 ${String(parallelism)} ホスト / エンドポイント ${String(endpoints)})`,
  );

  return { groups, skipped, overridden, robots: robotsReads, parallelism };
}
