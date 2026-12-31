#!/usr/bin/env node
/**
 * 立ち上がったばかりの Windmill に workspace と API token を用意する。
 *
 * compose に書けない仕事なので、ここに置いている —— container-compose には
 * 使い捨てのサービスが無い (subcommand は up / down / build / version の 4 つだけ)。
 * capture-ledger の `src/tools/fga-migrate.ts` と同じ立場。
 *
 * **書くのは自分の repo の中だけ。** token は `.env.local` へ、capture-ledger に渡す行は
 * `.dev/capture-ledger.env` へ。`.env` は人のもので、道具は触らない（`env-local.ts`）。
 * 打ったのは capture-scheduler のコマンドなので、**向こうの repo には書きに行かない** ——
 * 取りに行くのは向こうの仕事で、`cd ../capture-ledger && pnpm run connect` が読む。
 *
 * 渡すのは webhook の URL と token、待ち受けと受ける範囲、ts-compile の宛先（`env.ts` の `ledgerEnv`）。JWT の名乗りの行は
 * capture-ledger の `idp:bootstrap` が自分で書く（Floci のプールの ID が iss に入る）。
 * どれもここで決まるか決め打ちの値で、人に組み立てさせると古くなる。以前は webhook の 2 行だけを
 * 出していて、残りを書き漏らした API で止まった（待ち受けと issuer で 2 度、ts-compile の宛先で 1 度）。
 *
 * **印字は残す。** 値そのものを見たい場面（別の機械へ持っていく、壊れたときに突き合わせる）が
 * 残るため。変えたのは「貼れ」という指示のほうで、貼る作業は無くなった。
 *
 * workspace は、既にあれば作り直さない。**token は毎回作る** —— 値は作ったときにしか読めないので、
 * 出せるのは作ったばかりのものだけ。前に作った token は残り、使えるまま。
 */
import { relative } from "node:path";

import {
  guardEnv,
  ledgerEnv,
  ledgerListen,
  optional,
  windmillFetch,
  windmillUrl,
  windmillWorkspace,
} from "./env.js";
import { upsertEnvLocal, writeHandoff } from "./env-local.js";

guardEnv();

const EMAIL = optional("WINDMILL_EMAIL", "admin@windmill.dev");
const PASSWORD = optional("WINDMILL_PASSWORD", "changeme");

/** 冷えた Windmill は 30 秒ほど 500 を返す。DB の migration が終わるまで。 */
const ATTEMPTS = 60;
const DELAY_MS = 1000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForWindmill = async () => {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      const res = await fetch(`${windmillUrl()}/api/version`);
      if (res.ok) return;
    } catch {
      // まだ listen していない。
    }
    if (attempt === 1) process.stderr.write(`${windmillUrl()} を待っています`);
    else process.stderr.write(".");
    await sleep(DELAY_MS);
  }
  process.stderr.write("\n");
  throw new Error(
    `${windmillUrl()} が ${String(ATTEMPTS)} 秒待っても応答しません ` +
      "(container-compose up -d は済んでいますか)",
  );
};

const login = async () => {
  // 素の文字列としてトークンが返る。
  const token = await windmillFetch("/api/auth/login", {
    method: "POST",
    body: { email: EMAIL, password: PASSWORD },
  });
  if (typeof token !== "string" || token === "") {
    throw new Error("login が token を返しませんでした");
  }
  return token;
};

const ensureWorkspace = async (token: string, id: string) => {
  const existing = await windmillFetch("/api/workspaces/list", { token });
  if (Array.isArray(existing) && existing.some((w: { id?: string }) => w.id === id)) {
    process.stderr.write(`workspace "${id}" は既にあります。\n`);
    return;
  }
  await windmillFetch("/api/workspaces/create", {
    token,
    method: "POST",
    // `username` は渡さない —— この配備では作成が自動化されているので、
    // 明示すると 400 ("username is not allowed when username creation is automated")。
    body: { id, name: id },
  });
  process.stderr.write(`workspace "${id}" を作りました。\n`);
};

/**
 * CLI と scripts/ が使う token。
 *
 * ログインで得た token をそのまま渡さないのは、あれがセッションのもので、
 * ログアウトや期限で消えるから。ここで作るのは明示的に消すまで残るもの。
 *
 * 前に作った token があっても作る (値はもう読めないので、貼れる形で出せない)。以前は作る前に
 * 「既にあります —— UI で消してからやり直して」と出していて、作った後なのに「やり直せ」と読めた。
 */
const LABEL = "capture-scheduler";

const createToken = async (session: string): Promise<{ token: string; earlier: boolean }> => {
  const existing = await windmillFetch("/api/users/tokens/list", { token: session });
  const earlier = Array.isArray(existing) && existing.some((t) => t.label === LABEL);
  const token = await windmillFetch("/api/users/tokens/create", {
    token: session,
    method: "POST",
    body: { label: LABEL },
  });
  return { token: String(token), earlier };
};

const main = async () => {
  // capture-ledger の API が待つ住所と受ける範囲は、worker の今のネットワークから組む (`ledgerListen`)。
  // **token を作る前に読む** —— 読めずに止まった時に、使われない token だけが Windmill に残らないため。
  const listen = ledgerListen();
  // 範囲の上書きは、宛先の上書きと組でだけ読む (`ledgerListen`)。範囲だけを書いた人が効いたと思い込まないよう言う。
  if (
    optional("CAPTURE_LEDGER_API_ALLOW_FROM", "") !== "" &&
    optional("CAPTURE_LEDGER_API_URL", "") === ""
  ) {
    process.stderr.write(
      "CAPTURE_LEDGER_API_ALLOW_FROM は読みません (CAPTURE_LEDGER_API_URL を書いた時だけ使う)。" +
        `範囲は worker の番地から組みます: ${listen.allowFrom}\n`,
    );
  }
  await waitForWindmill();
  process.stderr.write("\n");

  const session = await login();
  const workspace = windmillWorkspace();
  await ensureWorkspace(session, workspace);
  const { token, earlier } = await createToken(session);
  process.stderr.write(
    earlier
      ? `新しい token を作りました (label "${LABEL}"。前に作った token も残っていて使えますが、値はもう読めません)。\n`
      : `token を作りました (label "${LABEL}")。\n`,
  );

  // 値は **標準出力へ** 1 行だけ。stderr との分離は意図的で、
  // `pnpm run windmill:bootstrap | tail -1` が使える。
  process.stdout.write(`WINDMILL_TOKEN=${token}\n`);

  // 標準出力は `WINDMILL_TOKEN=` の 1 行のまま (上の約束)。以下は標準エラーへ。
  const { path: envLocal } = upsertEnvLocal({ WINDMILL_TOKEN: token });
  const handoff = writeHandoff(ledgerEnv({ windmillUrl: windmillUrl(), workspace, token, listen }));
  const shown = (path: string): string => relative(process.cwd(), path);
  process.stderr.write(
    `\n── 書いたファイル (どちらもこの repo の中。.env は触っていません) ──\n` +
      `  ${shown(envLocal)}   WINDMILL_TOKEN\n` +
      `  ${shown(handoff)}   capture-ledger に渡す行\n` +
      "\n次は capture-ledger 側で、取りに行かせます:\n" +
      "\n  cd ../capture-ledger && pnpm run connect\n" +
      "\nそのあと capture-ledger の API を起こし直します (設定は起動のときに 1 回だけ読みます)。\n" +
      "起動ログの最後の行が「crawl level reports: ready」なら、渡した行は効いています。\n",
  );
};

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
