/**
 * 中身を隠す capture scripts の原本 (変換した JS) を、**取り込みの前に** capture-ledger に預ける (CAPTURE-74)。
 *
 * ## なぜ預けるのか
 *
 * 隠した本の行に残るのは指紋だけで、archive からは中身に戻せない。後から「走ったのはこのコードだ」と示すには、
 * 指紋に入れたバイト列そのものが要る。capture-ledger が持つのは TS で、変換し直した JS が同じバイト列になるとは
 * 限らないので、BrowserHive に送るその JS を預ける。
 *
 * ## なぜ取り込みの前なのか
 *
 * 後にすると、預け損ねたときに「指紋の在る WACZ は在るのに、原本がどこにも無い」が残り、取り消せない。**受けたと
 * 返るまで先へ進まない** —— 返らなければ段ごと落ち、BrowserHive には何も届いていない。
 *
 * ## 2 度目は無害
 *
 * 段ごとに同じ物を預け、再試行もする。capture-ledger は同じ中身の 2 度目を受け流し、違う中身は 409 で断る (クロールの
 * 途中で変換の結果が変わった印で、段の報告も同じ理由で断られる)。隠す本の無いクロールでは、何も呼ばない。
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

/** `compile_scripts` の答えの 1 本。ここで使う欄だけ。 */
export interface CompiledScript {
  source: string;
  sha256: string;
  hidden?: { alias: string; nonce: string };
}

/** 預けた別名を返す (log と、この段が何をしたかの記録)。 */
export async function main(crawl_id: string, scripts: CompiledScript[]): Promise<string[]> {
  const hidden = scripts.flatMap((script) =>
    script.hidden === undefined
      ? []
      : [{ alias: script.hidden.alias, sha256: script.sha256, source: script.source }],
  );
  if (hidden.length === 0) return [];

  const waggle_url = await wmill.getVariable("u/admin/waggle_api_url");
  const token = await ledgerToken();
  // 1 本ずつ送る。Zod を束ねた JS は 1 本で数百 KB になるので、まとめると本文の上限に当たりやすい。
  // nonce は送らない —— 決めたのは capture-ledger で、あちらに在る。
  for (const script of hidden) {
    const res = await fetch(`${waggle_url}/api/crawls/${crawl_id}/hidden-scripts`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(script),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(
        `POST /api/crawls/${crawl_id}/hidden-scripts (${script.alias}) → ${String(res.status)} ${body.slice(0, 300)}`,
      );
    }
  }
  const aliases = hidden.map(({ alias }) => alias);
  console.log(`隠す capture scripts の原本を預けた: ${aliases.join(", ")}`);
  return aliases;
}
