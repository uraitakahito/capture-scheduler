/**
 * Windmill の中身の読み分け —— workspace・push・変数・capture scripts。
 *
 * どれも「在るか」だけでなく「repo と同じか」を見る。push を忘れたことは、flow が走って
 * 古い script が動くまで何も言わない。
 *
 * 入出力を持たない。答えを取ってくるのは `checks.ts`。
 */
import type { Verdict } from "./run.js";

/** HTTP の答え。届かなければ status は undefined。 */
export interface Answer {
  status: number | undefined;
  body: string;
}

const parse = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

const shown = ({ status, body }: Answer): string =>
  `${String(status)} ${body.trim().slice(0, 200)}`;

/** bootstrap をやり直したとき、貼り直す先は 2 つある (この repo と capture-ledger)。 */
const REBOOTSTRAP =
  "pnpm run windmill:bootstrap をやり直し、出た WINDMILL_TOKEN=… をこの repo の .env に、" +
  "webhook の 2 行を capture-ledger の .env に貼り直す (API も起こし直す)";

/**
 * `users/whoami` の答え。**200 だけでは足りない** —— super admin の token は、無い workspace
 * に訊いても 200 で `non_member: true` を返す (実測)。そのときだけ workspace が在るかを訊く。
 */
export const readWorkspace = ({
  workspace,
  whoami,
  exists,
}: {
  workspace: string;
  whoami: Answer;
  /** `POST /api/workspaces/exists` の答え。`non_member` のときだけ訊く。 */
  exists?: boolean;
}): Verdict => {
  if (whoami.status === 401) {
    return {
      ok: false,
      need: `Windmill が WINDMILL_TOKEN を受けない (Windmill の DB を作り直すと token も消える) → ${REBOOTSTRAP}`,
    };
  }
  const me = whoami.status === 200 ? parse(whoami.body) : undefined;
  if (typeof me !== "object" || me === null || !("non_member" in me)) {
    return { ok: false, need: `users/whoami → ${shown(whoami)}` };
  }
  if (me.non_member !== true) return { ok: true };
  if (exists === false) {
    return { ok: false, need: `workspace ${workspace} が無い → pnpm run windmill:bootstrap` };
  }
  const email = "email" in me && typeof me.email === "string" ? me.email : "token の持ち主";
  return {
    ok: false,
    need: `${email} は workspace ${workspace} の member でない → ${REBOOTSTRAP}`,
  };
};

/** repo の 1 本と、Windmill に入っているもの。 */
export interface Deployed {
  path: string;
  kind: "script" | "flow";
  /** 在るか。script は中身が要るので `content` で見る。 */
  exists: boolean;
  /** script だけ。repo の中身と、Windmill の中身 (無ければ undefined)。 */
  content?: { repo: string; windmill: string | undefined };
}

/**
 * push が済んでいるか。script は中身まで比べ、flow は在るかだけを見る ——
 * flow.yaml は script を `path` で呼ぶだけで (`!inline` は `.script.yaml` が lock を指す所に在る)、
 * Windmill が返す flow の形と repo の yaml を突き合わせる道具はここに無い。
 * flow の差は `windmill:diff` に任せる。
 */
export const readPush = (items: readonly Deployed[]): Verdict => {
  const missing = items.filter((item) => !item.exists).map((item) => `${item.path} (${item.kind})`);
  const differs = items
    .filter((item) => item.exists && item.content !== undefined)
    .filter((item) => item.content?.repo !== item.content?.windmill)
    .map((item) => item.path);
  if (missing.length === 0 && differs.length === 0) return { ok: true };
  const parts = [
    ...(missing.length > 0 ? [`Windmill に無い: ${missing.join("・")}`] : []),
    ...(differs.length > 0 ? [`repo と中身が違う: ${differs.join("・")}`] : []),
  ];
  return {
    ok: false,
    need: `${parts.join("。")} → pnpm run windmill:push (違いを見るだけなら windmill:diff)`,
  };
};

/**
 * Windmill に残っている schedule。**時計は capture-ledger の中に在るので、1 本も無いのが正しい。**
 *
 * `push` の点検は repo に在る物しか見ないので、消した物が Windmill に残っていても ✓ のままになる。`daily` を消した後に
 * 古い checkout から `windmill:push` を打つと、消した schedule が戻る —— 戻ると、capture-ledger の予定と別に毎朝クロールを始める。
 */
export const readSchedules = (paths: readonly string[]): Verdict =>
  paths.length === 0
    ? { ok: true }
    : {
        ok: false,
        need:
          `Windmill に schedule が残っている: ${paths.join("・")} → pnpm run windmill:push ` +
          "(定期実行の時計は capture-ledger に在る。古い checkout の push が戻すことがある)",
      };

/**
 * Capture scripts のシークレット (`catalog.json` の `params` の `kind: secret`) を置くフォルダの名前。
 * 人が `wmill variable add f/waggle_secrets/<名前> --value … --secret` で置き、`crawl_host` が解く。
 *
 * フォルダそのものは `windmill/f/waggle_secrets/folder.meta.yaml` が正で、`windmill:push` が作る。
 * **API や UI で作ってはいけない** —— `wmill sync push` は手元に folder.meta.yaml の無いフォルダを
 * リモートから消す (2026-11-01 に dry-run で確かめた)。`crawl_host.ts` の `SECRETS_FOLDER` と同じ名前
 * (食い違いは `test/crawl-host.test.ts` が止める)。
 */
export const SECRETS_FOLDER_NAME = "waggle_secrets";

/**
 * `folders/exists/<name>` の答え。無ければ push を言う —— 変数と違って、フォルダは git の物。
 * 変数 (`u/admin/*`) が `windmill:capture-ledger-token` なのに対し、こちらは `windmill:push`。
 */
export const readSecretsFolder = (answer: Answer): Verdict => {
  const exists = answer.status === 200 ? parse(answer.body) : undefined;
  if (exists === true) return { ok: true };
  if (exists === false) {
    return {
      ok: false,
      need:
        `フォルダ f/${SECRETS_FOLDER_NAME} が無い → pnpm run windmill:push ` +
        `(windmill/f/${SECRETS_FOLDER_NAME}/folder.meta.yaml が作る。API や UI で作った物は次の push で消える)`,
    };
  }
  return { ok: false, need: `folders/exists/${SECRETS_FOLDER_NAME} → ${shown(answer)}` };
};

/** flow と点検が読む変数。`windmill:capture-ledger-token` が 5 つとも入れる。 */
export const VARIABLES = [
  "u/admin/ledger_client",
  "u/admin/waggle_api_url",
  "u/admin/browserhive_endpoints",
  "u/admin/browserhive_tls_ca",
  "u/admin/ts_compile_url",
] as const;

/**
 * `GET /api/capture-scripts` の答え。**既定で走る capture scripts が登録されていなければ ✗。**
 *
 * 空でもクロールは始められてしまう時期が在った —— ページの中で何も走らず、スクロールも
 * 遅延読み込みも起きないまま `complete: true` のアーカイブが出る。capture-ledger は
 * いまそれを 400 で止めるが、**止まるのは頼んだ後**。doctor は「全部 ✓ なら、クロールを
 * 始めれば最後まで走る」と名乗っているので、頼む前にここで言う。
 *
 * capture-ledger v0.64.0 から、一覧は既定に入らない capture scripts（capture-scripts のカタログの `default: false`）も
 * `enabled: false` で載せる。名指せば走るが、何も名指さないクロールは
 * 走らせない —— 載っている物が全部 `enabled: false` なら、そのクロールは 400 で断られる。`enabled` の
 * 無い行（v0.64.0 より前の capture-ledger は、有効な物だけを載せていた）は既定に数える。頼む前に言えるのは
 * ここまで —— 対象サイトのある物しか登録されていなければ、起点しだいで既定が空になる。
 *
 * 404 は、v0.124.0 までの capture-ledger の「許可が無い」—— エンドポイントそのものは webhook の設定に依らず出るので、
 * 在るかどうかではなく can_submit を疑う先になる。今の capture-ledger は、許可が無い者に登録が無い時と同じ 200 の空を
 * 返す（CAPTURE-524）が、doctor はこれを can_submit の ✓ の後にしか訊かない（`needs: ["can_submit"]`）ので、空は登録が無い。
 */
export const readCatalog = (answer: Answer): Verdict => {
  if (answer.status === 404) {
    return { ok: false, need: "この token にクロールの許可が無い (上の can_submit を先に)" };
  }
  const value = answer.status === 200 ? parse(answer.body) : undefined;
  const scripts =
    typeof value === "object" && value !== null && "scripts" in value ? value.scripts : undefined;
  if (!Array.isArray(scripts)) {
    return { ok: false, need: `GET /api/capture-scripts → ${shown(answer)}` };
  }
  if (scripts.length === 0) {
    return {
      ok: false,
      need:
        "登録済みの capture scripts が無い —— 撮れてもページの中では何も走らない (クロールは 400 で断られる) → " +
        "cd ../capture-ledger && pnpm run capture-scripts import .upstream/capture-scripts",
    };
  }
  const isDefault = (script: unknown): boolean =>
    typeof script !== "object" ||
    script === null ||
    !("enabled" in script) ||
    script.enabled !== false;
  if (scripts.some(isDefault)) return { ok: true };
  return {
    ok: false,
    need:
      "登録済みの capture scripts が全部、既定に入らない (enabled: false) —— 何も名指さないクロールは 400 で断られる → " +
      "cd ../capture-ledger && pnpm run capture-scripts list で見て、pnpm run capture-scripts enable <id>",
  };
};

export const readVariables = (exists: ReadonlyMap<string, boolean>): Verdict => {
  const missing = VARIABLES.filter((path) => exists.get(path) !== true);
  if (missing.length === 0) return { ok: true };
  return {
    ok: false,
    need: `変数が無い: ${missing.join("・")} → pnpm run windmill:capture-ledger-token`,
  };
};
