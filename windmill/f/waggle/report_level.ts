/**
 * 1 段ぶんの結果を capture-ledger に報告し、次の段があるかを受け取る。
 *
 * ## この 1 往復に判断が全部入っている
 *
 * こちらが送るのは「何が起きたか」だけ。範囲の絞り込みも、重複排除も、上限の判定も
 * capture-ledger が行う —— 方針は `crawls` の行に在り、重複排除は `crawl_pages` の unique index が
 * 持っているので、判断材料が両方あちらに在る。ここに写すと、2 か所が食い違ったときに
 * どちらが正しいのか言えなくなる。
 *
 * ## 次の段はこちらから起こさない
 *
 * `next` は返ってくるが、**それを使って次を起こすのは capture-ledger**。この flow は 1 段で
 * 終わる。Windmill の while ループに繰り返しを持たせようとしたが、`stop_after_if` を
 * 付けた最小の flow が 643 回まで回り続けた (実測) ので、暴走しうるループの上に
 * 「相手に負荷をかけない」仕組みを載せないことにした。
 *
 * 返り値は log と、この段が何をしたかの記録として残す。
 */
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
 * Windmill の relative import で 1 本にまとめないのは、この版の Windmill で効くかを確かめていないから。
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

export interface PageResult {
  url: string;
  status: "captured" | "failed" | "skipped";
  skipReason?: string;
  taskId?: string;
  correlationId?: string;
  submittedAt?: string;
  finishedAt?: string;
  linksLocation?: string;
  /** `.result.json` を書けた場所。`crawl_host.ts` の同名の欄を見ること。 */
  manifestLocation?: string;
  /** 書けなかった理由。taskId を持つ結果はこの 2 つのどちらか一方を持つ。 */
  manifestError?: string;
  /** robots.txt を例外で外して撮ったページの、行の番号。`main` が `overridden` から付ける。外したページにだけ在る。 */
  robotsExemptionId?: string;
}

/** `plan_level` が robots.txt を例外で外して通したページと、その行の番号 (`plan_level.ts` の同名の型)。 */
export interface Overridden {
  url: string;
  exemptionId: string;
}

export interface NextPage {
  url: string;
  host: string;
  depth: number;
}

export interface LevelOutcome {
  next: NextPage[];
  stopReason: string | null;
}

/**
 * compile の段の出力 (`compile_scripts.ts` の Compiled)。capture-ledger に運ぶのは JS の sha256 と、
 * 何で・何に向けて変換したかだけ —— source は運ばない。capture-ledger が持つのは身元と hash で、
 * 中身は archive に在る。
 */
export interface CompiledLevel {
  typescript: string;
  hostTypes: string;
  scripts: { id: string; version: number; sha256: string }[];
}

export async function main(
  crawl_id: string,
  depth: number,
  /**
   * 段の鍵 (CAPTURE-180)。capture-ledger が段ごとに決めた Windmill の job の id で、flow の引数で届く。
   * `Idempotency-Key` で返すと、capture-ledger は同じ段の報告の 2 回目 (この段の再試行・同じ引数で流し直した flow・
   * worker が止まった後の Windmill のやり直し) に最初の答えを返し、数も次の段も重ねない。
   */
  level_key: string,
  results: PageResult[],
  compiled: CompiledLevel,
  /**
   * `plan_level` が robots.txt を例外で外して通したページ。flow が `results.plan.overridden` をそのまま渡す。
   * `null`・`undefined` は空 (古い flow の形・行の無い段)。
   */
  overridden: Overridden[] | null = null,
): Promise<LevelOutcome> {
  // **外したページの結果に、行の番号を付ける。** flow の式ではなくここで付ける (単体試験の在る所に置く)。
  // 外したページが無ければ、送る本文は今までと 1 字も変わらない —— 例外を知らない capture-ledger は、知らない欄を
  // 400 で断るので、欄は外したページが在るときだけ出す。
  const exemptionOf = new Map(
    (Array.isArray(overridden) ? overridden : []).map((o) => [o.url, o.exemptionId]),
  );
  const reported =
    exemptionOf.size === 0
      ? results
      : results.map((result) => {
          const robotsExemptionId = exemptionOf.get(result.url);
          return robotsExemptionId === undefined ? result : { ...result, robotsExemptionId };
        });

  // **設定は変数から読む。引数では受けない。**
  // Windmill は schema の既定値を UI からの実行にしか埋めない (`crawl_host.ts` に詳しい)。
  // トークンは IdP (Cognito・手元は Floci) から段ごとに取る。capture-ledger からは送らない。
  const waggle_url = await wmill.getVariable("u/admin/waggle_api_url");
  const token = await ledgerToken();

  const res = await fetch(`${waggle_url}/api/crawls/${crawl_id}/pages`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "idempotency-key": level_key,
    },
    body: JSON.stringify({
      depth,
      results: reported,
      // 走った JS の hash と変換の記録。capture-ledger は固定した capture scripts の各要素に写し、段ごとに同じ値かを見る
      // (違えば 409)。capture-ledger 側では必須 —— 載せ忘れは 400 で、この段が落ちる
      compiled: {
        typescript: compiled.typescript,
        hostTypes: compiled.hostTypes,
        scripts: compiled.scripts.map(({ id, version, sha256 }) => ({ id, version, sha256 })),
      },
    }),
  });

  if (!res.ok) {
    // 本文を必ず読む。status だけだと capture-ledger が返している理由が消える。
    const body = await res.text();
    const hint =
      res.status === 401
        ? " —— トークンが通らない (Floci のプールを作り直した後なら、capture-ledger で pnpm run dev:up --from idp)"
        : res.status === 404
          ? " —— トークンの sub (Windmill の app client の ID) に、その組織のクロールの許可がありますか" +
            " (capture-ledger: pnpm run idp:grant)"
          : res.status === 409
            ? // 報告中 (前の試みが処理している) なら、この段の再試行 (30 秒の間隔で 5 回) が待つ
              " —— 同じ段の報告を capture-ledger が処理中か、段の鍵が違う (flow と capture-ledger の版が揃っているか)"
            : "";
    throw new Error(
      `POST /api/crawls/${crawl_id}/pages → ${String(res.status)} ${body.slice(0, 300)}${hint}`,
    );
  }

  const outcome = (await res.json()) as LevelOutcome;
  console.log(
    `深さ ${String(depth)}: ${String(results.length)} 件を報告、次は ${String(outcome.next.length)} 件` +
      // 理由が付くのは終わったときだけ。`completed` は全部辿った印なので、「打ち切り」とは書かない
      (outcome.stopReason === null ? "" : ` (終わり: ${outcome.stopReason})`),
  );
  return outcome;
}
