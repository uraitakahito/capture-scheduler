/**
 * doctor の点検 (本数は `CHECKS` の長さ。e2e のときだけ増える)。**クイックスタートの手の順に並べてある。**
 *
 * 1 本ずつ「クイックスタートのどの手が済んでいるか」を、その手が作るものに訊く。立っているか
 * だけでなく、**クロールが最後まで走る設定か**まで見る —— 外れていても、API に POST すれば
 * 202 が返り、flow も走り、段の報告か、ページを撮るところで初めて落ちる。報告が届かなければ
 * クロールは `running` のまま残り、以後の起動は全部 409 になる。
 *
 * **どれも、正しい設定と誤った設定で答えが変わる入力を使う。** たとえば jwt を「ヘッダで
 * 名乗ると 401」で見ると、名乗りの手段がどちらも無い API も 401 で通ってしまう。だから flow と
 * 同じ資格 (client credentials) で token を取り、それが 200 になることを見る。push は在るかでなく中身を比べ、変数は
 * flow が読むその値で宛先を叩く。
 *
 * 読み分けは入出力を持たない module に分けてある (`windmill-contents.ts`・`worker-probes.ts`・
 * `host-probes.ts`・`jwt-check.ts`・`can-submit.ts`・`search-route.ts`・`replay-bundle-route.ts`)。
 * ここは答えを取ってくるだけ。
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join, relative } from "node:path";
import { promisify } from "node:util";

import {
  HOST_TS_COMPILE,
  optional,
  repoRoot,
  windmillUrl,
  windmillWorkspace,
  WORKER_CONTAINER,
  WORKER_INSPECT_ARGS,
} from "../env.js";
import {
  LEDGER_CLIENT_VAR,
  hostClientCredentials,
  ledgerDir,
  parseLedgerClient,
  type LedgerClient,
} from "../ledger-client.js";
import { readCanSubmit } from "./can-submit.js";
import { readScheduledRun } from "./schedule-probes.js";
import { readHostTsCompile } from "./host-probes.js";
import { readJwt } from "./jwt-check.js";
import {
  readReplayBundleRoute,
  REPLAY_BUNDLE_PROBE,
  REPLAY_BUNDLE_PROBE_BODY,
} from "./replay-bundle-route.js";
import { readSearchRoute, SEARCH_PROBE } from "./search-route.js";
import { runChecks, type Check, type Outcome, type Result, type Verdict } from "./run.js";
import { SECTIONS } from "./sections.js";
import {
  readCatalog,
  readPush,
  readSchedules,
  readSecretsFolder,
  readVariables,
  readWorkspace,
  SECRETS_FOLDER_NAME,
  VARIABLES,
  type Answer,
  type Deployed,
} from "./windmill-contents.js";
import {
  parseCurl,
  readBrowserhiveProbes,
  expectedApiUrl,
  readContainerApi,
  readTsCompileProbe,
  type CurlAnswer,
} from "./worker-probes.js";

/** host から見た capture-ledger の API。smoke も同じ宛先を叩く。 */
export const API = "http://127.0.0.1:7070";
/** capture-ledger の開発のスタックの OpenFGA。鍵はクイックスタートの前提と同じ。 */
const OPENFGA = "http://127.0.0.1:8090";
/** flow が走るコンテナ。段の報告も BrowserHive への呼び出しもここから出る。 */
const WORKER = WORKER_CONTAINER;
/** e2e の試験が名乗る名前 (`test/e2e/crawl-level.e2e.test.ts` と同じ既定)。 */
const E2E_SUBJECT = optional("E2E_SUBJECT", "capture-scheduler-e2e");

const exec = promisify(execFile);

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 応答の status と本文。届かなければ status は undefined。 */
const answerOf = async (url: string, init: RequestInit = {}): Promise<Answer> => {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(3000) });
    return { status: res.status, body: await res.text() };
  } catch {
    return { status: undefined, body: "" };
  }
};

const parse = (body: string): unknown => {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
};

/** HTTP の答えが返ること自体が待ち受けの証拠。405 でも 401 でもよい。 */
const answers = async (url: string): Promise<boolean> => (await answerOf(url)).status !== undefined;

const portOpen = (host: string, port: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(3000);
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
    socket.on("timeout", () => done(false));
  });

/** 答えたら ✓、答えなければ `need`。 */
const up = async (url: string, need: string): Promise<Verdict> =>
  (await answers(url)) ? { ok: true } : { ok: false, need };

/** Windmill の API を、この repo の `.env` の WINDMILL_TOKEN で叩く。 */
const windmill = (path: string, init: RequestInit = {}): Promise<Answer> =>
  answerOf(`${windmillUrl()}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${process.env["WINDMILL_TOKEN"] ?? ""}`,
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
  });

const inWorkspace = (path: string): string => `/api/w/${windmillWorkspace()}/${path}`;

/** Windmill の変数の値。無い・読めないときは undefined。 */
const variable = async (path: string): Promise<string | undefined> => {
  const answer = await windmill(inWorkspace(`variables/get_value/${path}`));
  const value = answer.status === 200 ? parse(answer.body) : undefined;
  return typeof value === "string" ? value : undefined;
};

/** 変数が読めなかったときの 1 行。「変数」の点検が ✓ の後なので、ふつうは起きない。 */
const unreadable = (path: string): Verdict => ({
  ok: false,
  need: `Windmill の変数 ${path} が読めない → pnpm run windmill:capture-ledger-token`,
});

/**
 * worker の中で curl を走らせる。**同期で呼ばないこと。** 点検は並べて走らせるので、
 * execFileSync で待つと、届かない宛先の秒数のあいだ event loop が止まり、隣の点検の
 * 期限が先に切れて、そちらまで ✗ になった (実測)。
 */
const curlInWorker = async (
  url: string,
  seconds: number,
  extra: readonly string[] = [],
): Promise<CurlAnswer | { error: string }> => {
  const args = ["exec", WORKER, "curl", "-s", "-o", "/dev/null", "-w", "%{http_code} %{exitcode}"];
  try {
    const { stdout } = await exec(
      "container",
      [...args, "--max-time", String(seconds), ...extra, url],
      { encoding: "utf8" },
    );
    return parseCurl(stdout) ?? { error: stdout.trim() };
  } catch (err) {
    // curl が 0 以外で終わると container exec も同じ rc で終わる。答えは標準出力に在る。
    const { stdout = "", stderr = "" } = err as { stdout?: string; stderr?: string };
    return parseCurl(stdout) ?? { error: (stderr || messageOf(err)).trim() };
  }
};

const workerUnreachable = (error: string): Verdict => ({
  ok: false,
  need: `worker のコンテナに入れない (${error.slice(0, 200)}) → この repo で container-compose up -d`,
});

// ── 立ち上げる: Windmill の中身 ───────────────────────────────────────

const workspaceReady = async (): Promise<Verdict> => {
  const workspace = windmillWorkspace();
  if ((process.env["WINDMILL_TOKEN"] ?? "") === "") {
    return {
      ok: false,
      need: "WINDMILL_TOKEN が .env に無い → pnpm run windmill:bootstrap の WINDMILL_TOKEN=… を貼る",
    };
  }
  const whoami = await windmill(inWorkspace("users/whoami"));
  const me = whoami.status === 200 ? parse(whoami.body) : undefined;
  const nonMember = typeof me === "object" && me !== null && "non_member" in me && me.non_member;
  if (nonMember !== true) return readWorkspace({ workspace, whoami });
  const exists = await windmill("/api/workspaces/exists", {
    method: "POST",
    body: JSON.stringify({ id: workspace }),
  });
  return readWorkspace({ workspace, whoami, exists: parse(exists.body) === true });
};

/** repo の `windmill/` から、push が入れるものを拾う。名前の一覧を別に持つと腐る。 */
const pushedItems = (): { path: string; kind: Deployed["kind"]; file?: string }[] => {
  const root = join(repoRoot(), "windmill");
  const items: { path: string; kind: Deployed["kind"]; file?: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const at = relative(root, full);
      if (entry.isDirectory() && entry.name.endsWith(".flow")) {
        items.push({ path: at.replace(/\.flow$/, ""), kind: "flow" });
      } else if (entry.isDirectory()) {
        walk(full);
      } else if (entry.name.endsWith(".script.yaml")) {
        const path = at.replace(/\.script\.yaml$/, "");
        items.push({ path, kind: "script", file: join(root, `${path}.ts`) });
      }
    }
  };
  walk(join(root, "f"));
  return items.sort((a, b) => a.path.localeCompare(b.path));
};

const pushed = async (): Promise<Verdict> => {
  const failures: string[] = [];
  const deployed = await Promise.all(
    pushedItems().map(async ({ path, kind, file }): Promise<Deployed> => {
      if (kind === "script" && file !== undefined) {
        const answer = await windmill(inWorkspace(`scripts/get/p/${path}`));
        const script = answer.status === 200 ? parse(answer.body) : undefined;
        const content =
          typeof script === "object" && script !== null && "content" in script
            ? script.content
            : undefined;
        if (answer.status !== 404 && typeof content !== "string") {
          failures.push(`scripts/get/p/${path} → ${String(answer.status)}`);
        }
        const windmillContent = typeof content === "string" ? content : undefined;
        return {
          path,
          kind,
          exists: windmillContent !== undefined,
          content: { repo: readFileSync(file, "utf8"), windmill: windmillContent },
        };
      }
      const answer = await windmill(inWorkspace(`${kind}s/exists/${path}`));
      if (answer.status !== 200)
        failures.push(`${kind}s/exists/${path} → ${String(answer.status)}`);
      return { path, kind, exists: parse(answer.body) === true };
    }),
  );
  if (failures.length > 0)
    return { ok: false, need: `Windmill に訊けない: ${failures.join("・")}` };
  return readPush(deployed);
};

/** Windmill に残っている schedule (`readSchedules`)。一覧で訊く —— 消した物の名前は repo に残っていない。 */
const leftoverSchedules = async (): Promise<Verdict> => {
  const answer = await windmill(inWorkspace("schedules/list"));
  const list = answer.status === 200 ? parse(answer.body) : undefined;
  if (!Array.isArray(list)) {
    return { ok: false, need: `Windmill に訊けない: schedules/list → ${String(answer.status)}` };
  }
  return readSchedules(list.map((one: { path?: unknown }) => String(one.path)));
};

// ── 立ち上げる: capture-ledger ─────────────────────────────────────────

/** flow の app client の設定 (変数 `u/admin/ledger_client`)。無い・形が違うときは undefined。 */
const ledgerClient = async (): Promise<LedgerClient | undefined> =>
  parseLedgerClient(await variable(LEDGER_CLIENT_VAR));

/** flow と同じ資格 (client credentials) で、host からトークンを取る。取れなければ undefined。 */
const flowToken = async (): Promise<string | undefined> => {
  const client = await ledgerClient();
  return client === undefined ? undefined : (await hostClientCredentials(client)).token;
};

/** flow の資格でトークンを取れなかったときの 1 行。 */
const noFlowToken: Verdict = {
  ok: false,
  need:
    `flow の資格 (変数 ${LEDGER_CLIENT_VAR}) でトークンを取れない —— 変数が無いか古い → ` +
    "cd ../capture-ledger && pnpm run dev:up --from idp (共有の IdP が答えないなら、共通の DevOps に頼む: roster ask devops)",
};

/** IdP (手元は共有の IdP `idp.box` の Floci) が答え、変数の iss のプールが在るか。 */
const idpAnswers = async (): Promise<Verdict> => {
  const client = await ledgerClient();
  if (client === undefined) {
    return {
      ok: false,
      need: `Windmill の変数 ${LEDGER_CLIENT_VAR} が無い → cd ../capture-ledger && pnpm run dev:up --from idp`,
    };
  }
  return up(
    `${client.issuer}/.well-known/openid-configuration`,
    `${client.issuer} が答えない (共有の IdP が止まっているなら、共通の DevOps に頼む: roster ask devops。` +
      "変数の iss が古いなら cd ../capture-ledger && pnpm run dev:up --from idp)",
  );
};

/**
 * flow の資格でトークンを取り、Bearer で一覧を読む。**200 になるのは JWT を受ける API だけ** ——
 * ヘッダの設定の API も、どちらの手段も無い API も 401 を返す。拒まれたら、同じ API にヘッダで
 * `GET /api/me` を訊き、どちらなのかを `jwt-check.ts` が読み分ける。
 */
const acceptsJwt = async (): Promise<Verdict> => {
  const client = await ledgerClient();
  const iss = client?.issuer ?? `(変数 ${LEDGER_CLIENT_VAR} が無い)`;
  const token = client === undefined ? undefined : (await hostClientCredentials(client)).token;
  if (token === undefined) return readJwt({ token: "no-token", iss });
  const { status } = await answerOf(`${API}/api/archives`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (status !== 401) return readJwt({ token: status, iss });
  const header = await answerOf(`${API}/api/me`, {
    headers: { "x-capture-ledger-subject": "doctor", "x-capture-ledger-organizations": "acme" },
  });
  return readJwt({ token: status, header, iss });
};

/**
 * flow の資格でトークンを取り、名乗って検索を引く。**名乗らずに引くと、OpenSearch が止まっていても 401 で
 * 終わる** (capture-ledger は名乗りを見てから OpenSearch に訊く)。読み分けは `search-route.ts`。
 */
const searchAnswers = async (): Promise<Verdict> => {
  const token = await flowToken();
  if (token === undefined) return noFlowToken;
  return readSearchRoute(
    await answerOf(`${API}${SEARCH_PROBE}`, { headers: { authorization: `Bearer ${token}` } }),
  );
};

// ── windmill にクロールを許可する ──────────────────────────────────────

/**
 * flow の資格 (変数 `u/admin/ledger_client`) で取ったトークンで、クロールを始められるかを capture-ledger に訊く。
 *
 * **flow が実際に使うトークンで訊く**のが要点 —— 許可が無いことも、トークンが古いことも、
 * 名前が docs とずれていることも、flow が 404 や 401 を踏む前にここで分かる。
 */
/**
 * Capture scripts が 1 本でも登録されているか。**flow のトークンで訊く** —— 見えるかどうかは許可の
 * 問題でもあるので、can_submit と同じ資格で確かめる。
 */
const catalogFilled = async (): Promise<Verdict> => {
  const token = await flowToken();
  if (token === undefined) return noFlowToken;
  return readCatalog(
    await answerOf(`${API}/api/capture-scripts`, { headers: { authorization: `Bearer ${token}` } }),
  );
};

/** 走っている定期の回 (`readScheduledRun`)。e2e はこれとぶつかると 409 で落ちる。 */
const noScheduledRun = async (): Promise<Verdict> => {
  const token = await flowToken();
  if (token === undefined) return noFlowToken;
  return readScheduledRun(
    await answerOf(`${API}/api/crawls?state=running`, {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
};

const flowCanSubmit = async (): Promise<Verdict> => {
  const token = await flowToken();
  if (token === undefined) return noFlowToken;
  const { status, body } = await answerOf(`${API}/api/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return readCanSubmit(status, body);
};

// ── 鍵を渡す: 変数と、そこから届くか ─────────────────────────────────

const variablesSet = async (): Promise<Verdict> => {
  const answers = await Promise.all(
    VARIABLES.map(
      async (path) => [path, await windmill(inWorkspace(`variables/exists/${path}`))] as const,
    ),
  );
  const failed = answers.filter(([, answer]) => answer.status !== 200);
  if (failed.length > 0) {
    return {
      ok: false,
      need: `Windmill に訊けない: ${failed.map(([path, a]) => `${path} → ${String(a.status)}`).join("・")}`,
    };
  }
  return readVariables(
    new Map(answers.map(([path, answer]) => [path, parse(answer.body) === true])),
  );
};

/** worker の `container inspect` の出力。doctor は点検を並べるので、非同期の exec で訊く。 */
const inspectWorkerAsync = async (): Promise<string> =>
  (await exec("container", [...WORKER_INSPECT_ARGS], { encoding: "utf8" })).stdout;

/**
 * flow が段の報告を送る宛先 (変数 `u/admin/waggle_api_url`) に、worker の中から届くか。
 *
 * 変数を読むのは、**flow が実際に使うのはそちら**だから —— いま gateway を計算し直しても、
 * 変数に古い IP が入っていれば報告は届かない。
 */
const containerReachesApi = async (): Promise<Verdict> => {
  const url = await variable("u/admin/waggle_api_url");
  if (url === undefined) return unreadable("u/admin/waggle_api_url");
  const [answer, expected] = await Promise.all([
    curlInWorker(`${url}/healthz`, 5),
    expectedApiUrl(inspectWorkerAsync),
  ]);
  if ("error" in answer) return workerUnreachable(answer.error);
  return readContainerApi({ url, answer, expected });
};

/**
 * BrowserHive のエンドポイント (変数 `u/admin/browserhive_endpoints`) に、worker の中から届くか。
 * エンドポイントは browser 1 台に 1 つなので、全部を並べて `GET /status` を叩き、落ちているエンドポイントを名指しする。
 */
const workerReachesBrowserhive = async (): Promise<Outcome> => {
  const [list, ca] = await Promise.all([
    variable("u/admin/browserhive_endpoints"),
    variable("u/admin/browserhive_tls_ca"),
  ]);
  if (list === undefined) return unreadable("u/admin/browserhive_endpoints");
  // TLS のエンドポイントは、worker の curl に CA を渡す手段が無い (変数の PEM をコンテナの中の file にする
  // 手順が要る)。推測で ✓ も ✗ も出さない。
  if (ca !== undefined && ca !== "") {
    return {
      skipped: "TLS のエンドポイントは見ない (u/admin/browserhive_tls_ca に CA が入っている)",
    };
  }
  const endpoints = parse(list);
  if (!Array.isArray(endpoints) || !endpoints.every((e) => typeof e === "string")) {
    return {
      ok: false,
      need: `変数 u/admin/browserhive_endpoints が文字列の配列でない (${list.slice(0, 100)}) → pnpm run windmill:capture-ledger-token`,
    };
  }
  const answers = await Promise.all(
    endpoints.map((endpoint: string) => curlInWorker(`${endpoint}/status`, 3)),
  );
  const probes: { endpoint: string; answer: CurlAnswer }[] = [];
  for (const [i, answer] of answers.entries()) {
    if ("error" in answer) return workerUnreachable(answer.error);
    probes.push({ endpoint: String(endpoints[i]), answer });
  }
  return readBrowserhiveProbes(probes);
};

/**
 * 変換サービス (変数 `u/admin/ts_compile_url`) の `/healthz` に、worker の中から届くか。
 * flow の compile の段が呼ぶ宛先そのもの。届かなければ、どのクロールも compile の段で落ちる。
 */
const workerReachesTsCompile = async (): Promise<Verdict> => {
  const url = await variable("u/admin/ts_compile_url");
  if (url === undefined) return unreadable("u/admin/ts_compile_url");
  const answer = await curlInWorker(`${url}/healthz`, 5);
  if ("error" in answer) return workerUnreachable(answer.error);
  return readTsCompileProbe({ url, answer });
};

// ── e2e ────────────────────────────────────────────────────────────────

/**
 * e2e の試験が名乗る利用者 (Floci の利用者 `e2e`) に、クロールの許可があるか。トークンは capture-ledger の
 * `idp:token` で取る (試験の `test/e2e/helpers/stack.ts` と同じ取り方)。許可は名前でなく sub に付く。
 */
const e2eCanSubmit = async (): Promise<Verdict> => {
  let token: string;
  try {
    const { stdout } = await exec(
      "pnpm",
      ["run", "--silent", "idp:token", "--user", E2E_SUBJECT, "--org", "acme"],
      { cwd: ledgerDir() },
    );
    token = stdout.trim();
  } catch (err) {
    return {
      ok: false,
      need: `capture-ledger の idp:token で ${E2E_SUBJECT} のトークンを取れない: ${messageOf(err).slice(0, 200)}`,
    };
  }
  const { status, body } = await answerOf(`${API}/api/me`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (status === 401) return { ok: false, need: `Floci の利用者 ${E2E_SUBJECT} のトークンが 401` };
  const verdict = readCanSubmit(status, body);
  return verdict.ok
    ? verdict
    : {
        ok: false,
        need: `${E2E_SUBJECT} にクロールの許可が無い → cd ../capture-ledger && pnpm run idp:grant --user ${E2E_SUBJECT}`,
      };
};

export const CHECKS: readonly (Check & { e2eOnly?: true })[] = [
  {
    name: "openfga",
    section: SECTIONS.prerequisites,
    where: `GET ${OPENFGA}/stores (鍵 dev-key)`,
    probe: async () => {
      const { status } = await answerOf(`${OPENFGA}/stores`, {
        headers: { authorization: "Bearer dev-key" },
      });
      if (status === 200) return { ok: true };
      if (status === undefined) {
        return {
          ok: false,
          need: "OpenFGA が答えない → cd ../capture-ledger && pnpm run stack:up",
        };
      }
      return { ok: false, need: `GET /stores → ${String(status)} (鍵が dev-key でない?)` };
    },
  },
  {
    name: "windmill",
    section: SECTIONS.bringUp,
    where: `${windmillUrl()}/api/version`,
    probe: () =>
      up(
        `${windmillUrl()}/api/version`,
        "Windmill が答えない → この repo で container-compose up -d",
      ),
  },
  {
    name: "host→ts-compile",
    section: SECTIONS.bringUp,
    // **loopback で訊く** (web-fixtures と同じ理由で、host の node はコンテナの subnet に届かない)。
    // capture-ledger が、型で落ちたクロールの誤りを取り直し、直し方を確かめるのに呼ぶ宛先。
    // worker→ts-compile は flow の側の宛先 (名前) を見るので、どちらか片方では足りない。
    where: `${HOST_TS_COMPILE}/healthz (capture-ledger が host から呼ぶ宛先)`,
    probe: async () => readHostTsCompile(await answerOf(`${HOST_TS_COMPILE}/healthz`)),
  },
  {
    name: "workspace",
    section: SECTIONS.bringUp,
    where: `${windmillWorkspace()} に WINDMILL_TOKEN で入れるか`,
    needs: ["windmill"],
    probe: workspaceReady,
  },
  {
    name: "push",
    section: SECTIONS.bringUp,
    where: "script の中身が repo と同じか・flow が在るか",
    needs: ["workspace"],
    probe: pushed,
  },
  {
    name: "schedule",
    section: SECTIONS.bringUp,
    where: "Windmill に schedule が残っていないか (定期実行の時計は capture-ledger に在る)",
    needs: ["workspace"],
    probe: leftoverSchedules,
  },
  {
    name: "シークレットのフォルダ",
    section: SECTIONS.bringUp,
    // push が作る物なので、push と同じ節・同じ親。別の点検にしてあるのは、✗ の直し方が
    // 「folder.meta.yaml を git に置いて push」で、script の差とは違う話だから。
    where: `folders/exists/${SECRETS_FOLDER_NAME} (capture scripts のシークレットの置き場。push が作る)`,
    needs: ["workspace"],
    probe: async () =>
      readSecretsFolder(await windmill(inWorkspace(`folders/exists/${SECRETS_FOLDER_NAME}`))),
  },
  {
    name: "capture-ledger api",
    section: SECTIONS.bringUp,
    where: `${API}/healthz`,
    probe: () =>
      up(
        `${API}/healthz`,
        "capture-ledger の API が答えない → cd ../capture-ledger && pnpm run api",
      ),
  },
  {
    name: "idp",
    section: SECTIONS.bringUp,
    where: `変数 ${LEDGER_CLIENT_VAR} の iss の discovery (手元は共有の IdP の Floci)`,
    needs: ["windmill"],
    probe: idpAnswers,
  },
  {
    name: "crawl route",
    section: SECTIONS.bringUp,
    where: `POST ${API}/api/crawls {} (名乗らずに 401 なら在る)`,
    needs: ["capture-ledger api"],
    // 本文を付けること。付けないと、名乗りを見る前に body の検査が 400 を返す (実測)。
    probe: async () => {
      const { status } = await answerOf(`${API}/api/crawls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      if (status === 401) return { ok: true };
      return {
        ok: false,
        need:
          `POST /api/crawls → ${String(status)}。404 なら route ごと無い → capture-ledger の .env に ` +
          "CAPTURE_LEDGER_CRAWL_WEBHOOK_URL と _TOKEN (windmill:bootstrap が出す 2 行) を書いて API を起こし直す",
      };
    },
  },
  {
    name: "replay-bundle route",
    section: SECTIONS.bringUp,
    where: `POST ${API}/api/crawls/<uuid>/replay-bundle ${REPLAY_BUNDLE_PROBE_BODY} (名乗らずに 401 なら在る)`,
    // flow の合本の段が叩くエンドポイント。無い (古い capture-ledger) と、どのクロールも合本の段で落ちる。
    // 名乗らずに叩くので、capture-ledger はバージョンを払い出さず、何も書かない (読み分けは `replay-bundle-route.ts`)。
    // 親は crawl route —— capture-ledger はクロールのエンドポイント (webhook の 2 行) を出すときだけ合本のエンドポイントも出すので、webhook が
    // 無いと両方 404 になる。親にしておけば、直すもの 1 つに ✗ も 1 本。
    needs: ["crawl route"],
    probe: async () =>
      readReplayBundleRoute(
        await answerOf(`${API}${REPLAY_BUNDLE_PROBE}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: REPLAY_BUNDLE_PROBE_BODY,
        }),
      ),
  },
  {
    name: "jwt",
    section: SECTIONS.bringUp,
    where: `flow の資格で取ったトークンで GET ${API}/api/archives`,
    needs: ["capture-ledger api", "idp"],
    probe: acceptsJwt,
  },
  {
    name: "search route",
    section: SECTIONS.bringUp,
    where: `flow の資格で取ったトークンで GET ${API}${SEARCH_PROBE} (200 なら OpenSearch まで届く)`,
    // capture-ledger の全文検索。エンドポイントが無いか OpenSearch が答えないと、flow の索引の段が毎回落ちる (CAPTURE-53 から
    // 404 を飛ばさない)。トークンは jwt の行と同じ取り方なので、jwt の後に訊く。
    needs: ["jwt"],
    probe: searchAnswers,
  },
  {
    name: "変数",
    section: SECTIONS.handOver,
    where: VARIABLES.map((path) => path.replace("u/admin/", "")).join("・"),
    needs: ["workspace"],
    probe: variablesSet,
  },
  {
    name: "container→api",
    section: SECTIONS.handOver,
    where: "worker の中から、u/admin/waggle_api_url の /healthz",
    needs: ["変数", "capture-ledger api"],
    probe: containerReachesApi,
  },
  {
    name: "worker→browserhive",
    section: SECTIONS.handOver,
    where: "worker の中から、u/admin/browserhive_endpoints のエンドポイントごとに GET /status",
    needs: ["変数"],
    probe: workerReachesBrowserhive,
  },
  {
    name: "worker→ts-compile",
    section: SECTIONS.handOver,
    where: "worker の中から、u/admin/ts_compile_url の /healthz",
    needs: ["変数"],
    probe: workerReachesTsCompile,
  },
  {
    name: "can_submit",
    section: SECTIONS.grant,
    where: `flow のトークンで GET ${API}/api/me (クロールを始められるか)`,
    // jwt の後に訊く —— jwt が ✗ なら、ここで分かることは無い (名乗りそのものが通らない)。
    needs: ["jwt", "変数", "openfga"],
    probe: flowCanSubmit,
  },
  {
    name: "capture scripts",
    section: SECTIONS.grant,
    where: `flow のトークンで GET ${API}/api/capture-scripts (走らせるものが在るか)`,
    // can_submit の後。許可が無ければ登録が無い時と同じ 200 の空（v0.124.0 までは 404）が返るので、先に can_submit を
    // 見ないと、空を「登録が無い」と読み違える。
    needs: ["can_submit"],
    probe: catalogFilled,
  },
  {
    name: "web-fixtures",
    section: SECTIONS.e2e,
    // **loopback で訊く。** macOS 26 では Apple 署名でないバイナリ (node) が
    // コンテナの subnet へ TCP を張れず、DNS 名は引けるのに EHOSTUNREACH になる
    // (実測 2026-09-20: 同じ URL に curl は 200、node は EHOSTUNREACH)。
    // 名前で訊くと、**起きている fixtures を「待っていない」と報告する**。
    //
    // 取り込む側 (browserhive) は今までどおり名前で引く —— そちらはコンテナ同士なので
    // 制限に当たらない。e2e の起点の URL が名前のままなのはそのため。
    where: "127.0.0.1:18085 (取り込みは web-fixtures.capture-ledger:8080 で引く)",
    probe: async () =>
      (await portOpen("127.0.0.1", 18085))
        ? { ok: true }
        : {
            ok: false,
            need:
              "web-fixtures が待っていない → " +
              "cd ../capture-ledger && pnpm run stack:up --profile web-fixtures web-fixtures",
          },
    e2eOnly: true,
  },
  {
    name: "定期の回",
    section: SECTIONS.e2e,
    where: `flow のトークンで GET ${API}/api/crawls?state=running (走っている定期の回が無いか)`,
    // 試験の中で待たない。e2e が走り始めれば、直近のクロールが新しいので周回は静かな時間で待つ。入口の 1 か所で足りる
    needs: ["can_submit"],
    probe: noScheduledRun,
    e2eOnly: true,
  },
  {
    name: `${E2E_SUBJECT} の許可`,
    section: SECTIONS.e2e,
    where: `Floci の利用者 ${E2E_SUBJECT} のトークン (capture-ledger の idp:token) で GET ${API}/api/me`,
    needs: ["jwt", "openfga"],
    probe: e2eCanSubmit,
    e2eOnly: true,
  },
];

/** smoke からも呼ぶ。`e2e` のときだけ、e2e の試験が要るものも見る。 */
export const runDoctor = ({ e2e = false }: { e2e?: boolean } = {}): Promise<Result[]> =>
  runChecks(CHECKS.filter((check) => e2e || check.e2eOnly !== true));
