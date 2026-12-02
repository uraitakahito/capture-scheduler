/**
 * 環境変数を読む関数。capture-ledger の `src/config/env.ts` と同じ規約に揃えてある。
 *
 * どちらの getter も空文字を「無い」と同じに扱う。POSIX の `${VAR:-word}` 側の
 * 意味で、`??` (`${VAR-word}` 側) は使わない —— `.env` の `NAME=` は既定値を
 * 潰したうえで、名前が一言も出ないエラーになるため。
 */
import { execFileSync } from "node:child_process";

/**
 * この repo が読む環境変数の全体。**`guardEnv` の検査対象そのもの** なので、
 * 変数を足したらここにも足すこと。`.env.example` との突き合わせは
 * `scripts/check-env.ts` が行う。
 */
export const OPTIONAL_ENV = [
  "WINDMILL_URL",
  "WINDMILL_WORKSPACE",
  "WINDMILL_EMAIL",
  "WINDMILL_PASSWORD",
  "CAPTURE_LEDGER_API_URL",
  "CAPTURE_LEDGER_DIR",
  "CAPTURE_LEDGER_BROWSERHIVE_ENDPOINTS",
  "CAPTURE_LEDGER_BROWSERHIVE_TLS_CA_PEM",
  "TS_COMPILE_URL",
];

/**
 * **道具が `.env.local` に書く変数。人は書かない。** `guardEnv` の対象外。
 *
 * 以前は「貼るまで空でいる変数」だった。`windmill:bootstrap` が印字し、人が `.env` へ
 * 書き写していた頃の名前 —— 書き写す作業は `env-local.ts` で無くなった。
 */
export const GENERATED_ENV = ["WINDMILL_TOKEN"];

/**
 * 空で設定されている optional な変数があれば、起動時に落とす。
 *
 * 空文字は無害ではない。既定値を通り抜けて、その変数名がどこにも出ない形で
 * ずっと先で失敗する。行ごと消せば即座に名指しで落ちる。
 */
export const guardEnv = () => {
  const blank = OPTIONAL_ENV.filter((name) => process.env[name] === "");
  if (blank.length === 0) return;
  process.stderr.write(
    `空で設定されている環境変数:\n${blank.map((n) => `  - ${n}`).join("\n")}\n\n` +
      "  値を書くか、行ごと消すこと。空文字は既定値を潰します。\n",
  );
  process.exit(1);
};

export const optional = (name: string, fallback: string): string => {
  const value = process.env[name];
  return value === undefined || value === "" ? fallback : value;
};

export const required = (name: string, hint?: string): string => {
  const value = process.env[name];
  if (value === undefined || value === "") {
    throw new Error(`${name} is not set${hint === undefined ? "" : ` (${hint})`}`);
  }
  return value;
};

/**
 * repo の根。**dist 経由で動くことを前提に解く。**
 *
 * script は `dist/scripts/foo.js` として実行されるので、自分の位置から
 * `..` を 1 つ登ると `dist/` で止まる —— `.env.example` も `windmill/` も
 * `docs-site/` もそこには無い。TypeScript 化のときに実際に踏んだ
 * (`ENOENT: dist/.env.example`)。
 *
 * `process.cwd()` を使うのは、**package.json の script から呼ばれる**ため。
 * pnpm は repo の根で実行するので、どこから叩いても根が返る。`import.meta.url`
 * に頼ると「ソースの位置」と「実行される位置」が別物になった瞬間に壊れる。
 */
export const repoRoot = (): string => process.cwd();

/** よく使う 2 つ。既定値は `.env.example` のコメントと一致させること。 */
export const windmillUrl = () => optional("WINDMILL_URL", "http://127.0.0.1:8000");
export const windmillWorkspace = () => optional("WINDMILL_WORKSPACE", "crawler");

/**
 * **コンテナから見た** ts-compile-service (TS を型検査して JS にする)。flow の `compile` の段が
 * 変数 `u/admin/ts_compile_url` から読む。既定はこの repo の compose の service `ts-compile`。
 * URL の形で書くのは、素のサービス名を値にすると container-compose が IP に書き換えるため。
 */
export const tsCompileUrl = () =>
  optional("TS_COMPILE_URL", "http://ts-compile.capture-scheduler:8080");

/**
 * クロール 1 段を回す flow のパス。**webhook の URL の一部**で、実体は
 * `windmill/f/waggle/crawl_level.flow/`。
 *
 * capture-ledger に貼る URL はここから組み立てる (`ledgerEnv`)。人に組み立てさせて
 * いた頃、capture-ledger の `.env.example` の例は `…/f/waggle/crawl` と古くなっていて、
 * そのとおりに設定するとクロールが failed になり `flow not found` の 404 が出た。
 * flow の名前を変えると、`test/env.test.ts` が実体の無いパスとして落とす。
 */
export const CRAWL_FLOW_PATH = "f/waggle/crawl_level";

/**
 * capture-ledger が host から ts-compile を呼ぶ宛先。compose が `127.0.0.1:28080` に出すポート
 * (`docker-compose.yml` の ts-compile の `ports`)。**doctor が叩く先 (host→ts-compile) と、capture-ledger に
 * 渡す値 (`ledgerEnv`) は同じでなければならない** —— 違えば、doctor は ✓ なのに、capture-ledger の型の誤りの取り直しと
 * 直し方のエンドポイントだけが 503 になる。だから 1 か所で決める。
 */
export const HOST_TS_COMPILE = "http://127.0.0.1:28080";

/**
 * capture-ledger の API が接続を受けるコンテナのネットワーク (`CAPTURE_LEDGER_API_ALLOW_FROM`)。
 * `0.0.0.0` で待つ API は同じ LAN の機械にも開くので (2026-12-02、CAPTURE-523)、この範囲の外の接続は
 * capture-ledger が切る。**1 つの番地でなく /22 の範囲にする** —— worker の gateway は 192.168.64.1 と
 * 65.1 の間で変わったことがある (`parseWorkerGateway`)。範囲の外に替わると段の報告が切られ、doctor が
 * container→api を ✗ にする (`readContainerApi`)。
 */
export const CONTAINER_NETWORK = "192.168.64.0/22";

/**
 * capture-ledger に渡す行。**`windmill:bootstrap` が引き渡しファイル (`.dev/capture-ledger.env`) に書き、
 * capture-ledger の `pnpm run connect` が向こうの `.env.local` に写す**。クイックスタートが同じ形で載せる
 * (一致は `check-doc-refs.ts` が見る)。
 *
 * 以前は webhook の 2 行だけを出していた。残り (待ち受けと当時の issuer) はクイックスタートと capture-ledger の
 * `.env.example` に `#` 付きで在るだけで、2026-09-19 と 20 の 2 回とも、止まったのはその 2 行だった ——
 * 貼ったのは道具が出した 2 行だけ。ts-compile の宛先も同じ形で漏れた (2026-11-05。capture-ledger v0.71.0 は、
 * Claude の鍵があって宛先が無いと起動で止まる。人に `.env` へ書いてもらった)。値を決めるこちらが全部を出せば、
 * 渡すものは 1 か所になる。
 *
 * token は bootstrap が作った API token そのもの —— capture-ledger はそれで webhook を叩く。
 */
export const ledgerEnv = ({
  windmillUrl: base,
  workspace,
  token,
}: {
  windmillUrl: string;
  workspace: string;
  token: string;
}): string[] => [
  `CAPTURE_LEDGER_CRAWL_WEBHOOK_URL=${base}/api/w/${workspace}/jobs/run/f/${CRAWL_FLOW_PATH}`,
  `CAPTURE_LEDGER_CRAWL_WEBHOOK_TOKEN=${token}`,
  // 段の報告はコンテナ (Windmill の worker) から来る。127.0.0.1 で待つ API には届かない。
  "CAPTURE_LEDGER_API_HOST=0.0.0.0",
  // 0.0.0.0 は LAN の機械にも開く。届いてほしいのはコンテナだけなので、その範囲の外は切らせる。
  // 無いと API は誰の接続でも通し、起動ログが warn で言うだけ (capture-ledger v0.124.0 以降)。
  `CAPTURE_LEDGER_API_ALLOW_FROM=${CONTAINER_NETWORK}`,
  // flow が JWT で名乗る先 (CAPTURE_LEDGER_OIDC_ISSUER と CLIENT_IDS) は、ここでは渡さない ——
  // 値を決めるのは capture-ledger の idp:bootstrap (Floci のプールの ID が iss に入る)。
  // 型で落ちたクロールの誤りの取り直しと、直し方の検査 (capture-ledger v0.69.0 以降)。capture-ledger は host で動くので、
  // 名前ではなく host に出したポートで呼ぶ。Claude の鍵があってこれが無いと、capture-ledger の API は起動で止まる。
  `CAPTURE_LEDGER_TS_COMPILE_URL=${HOST_TS_COMPILE}`,
];

/**
 * flow を走らせ、capture-ledger の API を呼ぶ当のコンテナ。doctor もこの中から確かめる。
 */
export const WORKER_CONTAINER = "windmill-worker.capture-scheduler";

/**
 * worker の番地を訊く `container` の引数。`inspectWorker`（同期。dev:up の 15 段目）と doctor（非同期。
 * 点検を並べるので同期の exec を避ける）が同じ物を訊くよう、1 か所に置く。
 */
export const WORKER_INSPECT_ARGS = ["inspect", WORKER_CONTAINER] as const;

interface InspectedAttachment {
  network?: unknown;
  ipv4Gateway?: unknown;
}

/**
 * `container inspect <worker>` の出力から、worker が実際に持つ gateway (コンテナから見た Mac) を
 * 取り出す。ネットワーク `default` に付いた行を選び、無ければ先頭の行。
 *
 * **ネットワークの記録 (`container network inspect default`) は読まない。** 2026-11-23 のこの Mac では、
 * 記録は `192.168.65.1` と言い、コンテナに実際に配られていたのは `192.168.64.1` だった —— ネットワークを
 * 受け持つプロセスが起き直ると、記録と違う subnet が配られることがある。flow が使うのは worker の
 * 番地なので、その番地を読む。
 *
 * **読めなければ投げる。** 以前の決め打ち (`192.168.64.1`) のような既定値へは黙って
 * 落とさない —— 外れた宛先は、ずっと後の「段の報告が ConnectionRefused」でしか分からない。
 */
export const parseWorkerGateway = (json: string): string => {
  let gateway: unknown;
  let state: unknown;
  try {
    const parsed = JSON.parse(json) as {
      status?: { networks?: InspectedAttachment[]; state?: unknown };
    }[];
    state = parsed[0]?.status?.state;
    const networks = parsed[0]?.status?.networks ?? [];
    gateway = (networks.find((n) => n.network === "default") ?? networks[0])?.ipv4Gateway;
  } catch {
    // 読めない出力も、下で同じように名指しして投げる。
  }
  // 止まった worker の inspect は rc=0 で `networks: []` を返す（実物）。番地を .env に決め打ちさせる
  // 文でなく、worker を起こす手を言う —— 決め打ちは今日の失敗（古い番地）の元になる。
  if (typeof state === "string" && state !== "running") {
    throw new Error(
      `${WORKER_CONTAINER} が動いていない (state=${state}) → この repo で container-compose up -d`,
    );
  }
  if (typeof gateway !== "string" || !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(gateway)) {
    throw new Error(
      `${WORKER_CONTAINER} の gateway を読めません (container inspect の status.networks[].ipv4Gateway)。` +
        "CAPTURE_LEDGER_API_URL を .env に書いてください",
    );
  }
  return gateway;
};

/** 既定の問い合わせ。試験は `ledgerApiUrl` の引数で差し替える。 */
export const inspectWorker = (): string =>
  execFileSync("container", WORKER_INSPECT_ARGS, { encoding: "utf8" });

/**
 * **コンテナから見た** capture-ledger API の URL。Windmill の変数 `u/admin/waggle_api_url` に
 * 入り、flow の段の報告がここへ届く。
 *
 * 書いていなければ、worker が実際に持つ gateway から組む (`parseWorkerGateway`)。以前は
 * `192.168.64.1` を決め打ちし、その後はネットワークの記録 (`container network inspect default`) を
 * 読んでいたが、どちらも実際の番地と食い違った (2026-09-19 と 2026-11-23)。外れると報告が
 * 届かず、クロールは `running` のまま残って、以後の起動を全部 409 で塞ぐ。
 */
export const ledgerApiUrl = (inspect: () => string = inspectWorker): string => {
  const explicit = optional("CAPTURE_LEDGER_API_URL", "");
  if (explicit !== "") return explicit;
  let json: string;
  try {
    json = inspect();
  } catch (err) {
    throw new Error(
      `container inspect ${WORKER_CONTAINER} が失敗しました (${err instanceof Error ? err.message : String(err)})。` +
        "worker が居なければ、この repo で container-compose up -d。" +
        "それでも読めなければ CAPTURE_LEDGER_API_URL を .env に書いてください",
    );
  }
  return `http://${parseWorkerGateway(json)}:7070`;
};

/**
 * Windmill の API を叩く。
 *
 * 失敗の本文をそのまま投げる —— Windmill は理由を本文で返すので、status だけに
 * すると「400 でした」しか分からなくなる。
 */
export interface WindmillFetchOptions {
  /** 付けると Authorization: Bearer に載る。bootstrap の前は無い。 */
  token?: string;
  method?: string;
  /** JSON にして送る。undefined なら content-type も付けない。 */
  body?: unknown;
}

/**
 * 戻り値が `unknown` なのは、**endpoint ごとに形が違うから**。呼ぶ側が
 * 自分の期待する形に絞る (型アサーションか、必要なら検証) —— ここで
 * `any` を返すと、絞り忘れが型検査を素通りする。
 */
export const windmillFetch = async (
  path: string,
  { token, method = "GET", body }: WindmillFetchOptions = {},
): Promise<unknown> => {
  const res = await fetch(`${windmillUrl()}${path}`, {
    method,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${String(res.status)} ${text.slice(0, 300)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    // token の発行など、素の文字列を返す endpoint がある。
    return text;
  }
};
