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
 * ## 中身を隠す capture script は、別の入力で届く (CAPTURE-74)
 *
 * capture-ledger は、archive に中身を残さない capture script を `scripts` には入れず、`hidden_scripts` で送る。
 * **この入力を知らない古い flow では、その本が走らないだけで済む** —— 同じ並びに欄を足して送ると、古い flow は
 * 知らない欄を落とし、名前と中身を BrowserHive に送って archive に残してしまう。
 *
 * ここで 2 つを走らせる順の 1 本の並びに戻して変換する。変換サービスは契約に無い欄を断らずに捨てるので、別名と
 * nonce は送らず、答えに付け直す (`hidden`)。名前を別名に替えるのは、BrowserHive に送る `crawl_host` だけ ——
 * capture-ledger は、変換の報告を元の名前で突き合わせる。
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
  /** 中身を archive に残さない本にだけ在る。`crawl_host` が別名と指紋の材料にして BrowserHive に送る。 */
  hidden?: Hidden;
}

/** 中身を隠すのに要る物。どちらも capture-ledger が、クロールを始めるときに決めて持つ。 */
export interface Hidden {
  /** archive に残る名前 (`hidden-1`)。 */
  alias: string;
  /** 指紋に混ぜる乱数 (小文字の 16 進 64 字)。**log にも例外の文にも出さない。** */
  nonce: string;
}

/** `hidden_scripts` の 1 本。`position` は、`scripts` と合わせた 1 本の並びの中の位置 (0 から)。 */
export interface HiddenScript {
  position: number;
  alias: string;
  nonce: string;
  id: string;
  version: number;
  phase: "preload" | "behavior";
  source: string;
  sha256: string;
  options: Record<string, unknown>;
}

export interface Compiled {
  scripts: CrawlScript[];
  /** 何で変換したか (typescript のバージョン)。`report_level` が capture-ledger に運ぶ */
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

/**
 * 2 つの入力を、走らせる順の 1 本の並びに戻す。**位置が合わなければ投げる** —— 黙って詰めると、走る順が変わる。
 *
 * 設定 (`options`) を持つ本も断る。Capture script は自分の名前で設定を読む (`__bh.opts["autoscroll"]`) ので、
 * 別名で送ると設定が届かず、黙って既定の値で動く。capture-ledger も始める前に断る。
 */
export const mergeHidden = (
  scripts: readonly CrawlScript[],
  hiddenScripts: readonly HiddenScript[],
): CrawlScript[] => {
  const total = scripts.length + hiddenScripts.length;
  const at = new Map<number, CrawlScript>();
  for (const { position, alias, nonce, ...script } of hiddenScripts) {
    if (!Number.isInteger(position) || position < 0 || position >= total || at.has(position)) {
      throw new Error(`hidden_scripts の位置が合わない: ${script.id} の ${String(position)}`);
    }
    if (!alias || !nonce) {
      throw new Error(`hidden_scripts の ${script.id} に別名か nonce が無い`);
    }
    if (Object.keys(script.options).length > 0) {
      throw new Error(`中身を隠す capture script は設定 (options) を持てない: ${script.id}`);
    }
    at.set(position, { ...script, hidden: { alias, nonce } });
  }
  const rest = scripts[Symbol.iterator]();
  return Array.from({ length: total }, (_, i) => at.get(i) ?? (rest.next().value as CrawlScript));
};

/**
 * 変換の答えに、別名と nonce を付け直す。**並びと名前が送った物と違えば投げる** —— 付け損ねた本は、名前と中身の
 * まま archive に残る。
 */
const reattach = (compiled: Compiled, sent: readonly CrawlScript[]): Compiled => {
  if (
    compiled.scripts.length !== sent.length ||
    compiled.scripts.some((script, i) => script.id !== sent[i]?.id)
  ) {
    throw new Error("変換サービスの答えの並びが、送った capture scripts と違う");
  }
  return {
    ...compiled,
    scripts: compiled.scripts.map((script, i) => {
      const hidden = sent[i]?.hidden;
      return hidden === undefined ? script : { ...script, hidden };
    }),
  };
};

export async function main(
  scripts: CrawlScript[],
  // 省いた入力は null で届く (Windmill は schema の既定値を webhook の実行では埋めない)
  variables: Record<string, string> | null,
  // 中身を隠す本。隠す本の無いクロールと、これを知らない古い capture-ledger からは null で届く
  hidden_scripts: HiddenScript[] | null = null,
): Promise<Compiled> {
  const hiddenScripts = hidden_scripts ?? [];
  const merged = mergeHidden(scripts, hiddenScripts);
  // **設定は変数から読む。引数では受けない。** Windmill は schema の既定値を UI からの実行にしか
  // 埋めない —— webhook で起こすと引数は素通りになる (`crawl_host.ts` に詳しい)。
  const base = await wmill.getVariable("u/admin/ts_compile_url");
  const res = await fetch(`${base}/compile`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      scripts: merged.map(({ hidden: _hidden, ...script }) => script),
      variableNames: Object.keys(variables ?? {}),
    }),
    // 固まるより落ちる。初回の型検査でも 1 秒かからない (実測 608 ms)
    signal: AbortSignal.timeout(30_000),
  });
  const body: unknown = await res.json();
  const compiled = readAnswer(res.status, res.headers.get("x-amzn-errortype"), body);
  return hiddenScripts.length === 0 ? compiled : reattach(compiled, merged);
}
