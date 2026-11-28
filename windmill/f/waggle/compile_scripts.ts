/**
 * capture-ledger が送った TS を、ts-compile-service で型検査して JS にする。**1 段に 1 回。**
 *
 * ## なぜ flow の段なのか
 *
 * capture-ledger が持つのは書いたままの TS のバイト列で、BrowserHive が評価するのは JS。その間のどこかで
 * 変換しなければならず、ここがその 1 か所。`crawl_host` は運ぶだけのまま (「flow は運ぶだけで中身を
 * 見ない」は変えていない —— 変換するのはこの段で、それも中身を見ずに送るだけ)。
 *
 * ## 型が通らなければ段ごと落ちる
 *
 * 変換サービスは 1 本でも型が通らなければ 422 を返し、JS を 1 本も返さない。ここで投げるので
 * flow は failure_module (`fail_crawl`) へ落ち、capture-ledger のクロールは failed になる。**通らない TS を
 * 黙って走らせない** —— 走らせれば「何も起きなかったのに成功したアーカイブ」が出る。
 *
 * ## 渡した変数の名前も送る
 *
 * 必須の変数が渡されているかは変換サービスが見る (足りなければ 422 と BH0001)。送るのは名前だけで、値は
 * 送らない —— 値の中身を検査するのは capture-ledger で、ここを通る値を増やさない。
 *
 * ## hash の継ぎ目
 *
 * capture-ledger → ここは TS の sha256 で、ここ → BrowserHive は JS の sha256 で継ぐ。変換サービスが
 * 送られた sha256 を source と照合し (違えば 409)、JS に打ち直す。BrowserHive はその JS の
 * sha256 を照合する。
 */
import * as wmill from "windmill-client";

/** Capture script 1 本。`crawl_host.ts` の CrawlScript と同じ形。入力は TS、出力は JS。 */
export interface CrawlScript {
  id: string;
  version: number;
  phase: "preload" | "behavior";
  source: string;
  sha256: string;
  options: Record<string, unknown>;
}

export interface Compiled {
  scripts: CrawlScript[];
  /** 何で変換したか (typescript の版)。`report_level` が capture-ledger に運ぶ */
  typescript: string;
  /** 何に向けて変換したか (受け皿の型の capture-scripts の tag)。同じく capture-ledger に運ぶ */
  hostTypes: string;
  /** 同じ TS の並びを、変換サービスが前にも変換していたか */
  cached: boolean;
  /** Capture script ごとの変数の宣言 (defineParams)。入力と同じ並び。この段は中身を見ない */
  declarations?: unknown[];
}

/** 変換サービスの診断 1 件 (ts-compile-service の model/main.smithy の Diagnostic)。 */
interface Diagnostic {
  file?: string;
  line?: number;
  col?: number;
  code: string;
  message: string;
}

/** 失敗の文に載せる診断の数。残りは件数だけ言う。 */
const SHOWN = 5;

/** 診断 1 件を 1 行に。file は `inline-<name>.ts` のように、どの JS かを名指す。 */
const oneLine = (d: Diagnostic): string =>
  `${d.file ?? "?"}:${String(d.line ?? "?")}:${String(d.col ?? "?")} ${d.code} ${d.message}`;

/**
 * 変換サービスの答えを読む。**ok でなければ投げる** —— 422 (型エラー) も 409 (hash 違い) も
 * 400 (形の違反) も、この段が赤くなる理由になる。診断は件数と最初の 5 件に畳んで例外の文に入れ、
 * fail_crawl が capture-ledger に報告する reason に載せる。
 */
export const readAnswer = (status: number, errorType: string | null, body: unknown): Compiled => {
  if (status === 200) return body as Compiled;
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const diagnostics = record["diagnostics"];
  const missing = record["missingVariables"];
  const lacking =
    Array.isArray(missing) && missing.length > 0 ? `足りない変数 ${missing.join(", ")}。` : "";
  // **診断を全部は載せない。** 束ねた JS を貼ると数百件 (async.js で 708 件・9 万字) になり、
  // capture-ledger の /failed (reason は 2,000 字まで) が 400 で断って、クロールが running のまま残る
  const detail = Array.isArray(diagnostics)
    ? `型の誤り ${String(diagnostics.length)} 件。最初の ${String(Math.min(SHOWN, diagnostics.length))} 件: ` +
      (diagnostics as Diagnostic[]).slice(0, SHOWN).map(oneLine).join(" / ")
    : JSON.stringify(record["fieldList"] ?? body);
  throw new Error(`compile ${String(status)} ${errorType ?? ""}: ${lacking}${detail}`);
};

export async function main(
  scripts: CrawlScript[],
  // 省いた入力は null で届く (Windmill は schema の既定値を webhook の実行では埋めない)
  variables: Record<string, string> | null,
): Promise<Compiled> {
  // **設定は変数から読む。引数では受けない。** Windmill は schema の既定値を UI からの実行にしか
  // 埋めない —— webhook で起こすと引数は素通りになる (`crawl_host.ts` に詳しい)。
  const base = await wmill.getVariable("u/admin/ts_compile_url");
  const res = await fetch(`${base}/compile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scripts, variableNames: Object.keys(variables ?? {}) }),
    // 固まるより落ちる。初回の型検査でも 1 秒かからない (実測 608 ms)
    signal: AbortSignal.timeout(30_000),
  });
  const body: unknown = await res.json();
  return readAnswer(res.status, res.headers.get("x-amzn-errortype"), body);
}
