/**
 * docs のスクリーンショットを撮り直す。
 *
 * docs-site/src/assets/windmill-ui/ の PNG は全部この script の生成物で、
 * 手で撮った絵は 1 枚も無い。スクリーンショットは UI の書き写しで、
 * **書き写しは腐る** —— だから撮影条件 (viewport と、絵ごとの Windmill のバージョン・時刻) を
 * shots-manifest.json に記録し、check-doc-refs が「どの絵のバージョンも compose の Windmill の
 * pin と一致すること」を CI で検める。compose を上げたらこの script を回し直すこと。
 *
 * 前提:
 *   1. スタックが起動していること (container-compose up -d)
 *   2. workspace crawler が bootstrap 済みであること
 *   3. run の画面の絵 (05・06・08) だけは、run 履歴の新しい 100 本の中に、開く run が在ること:
 *        - 05 と 06 は、f/waggle/crawl_level の成功 (その中の report_level の成功)
 *        - 08 は、report_level の失敗 (内容は履歴次第。2026-10-24 に撮ったのは、変数を閉じたポートに向けた ConnectionRefused)
 *      無ければ、その絵だけを飛ばしてほかを撮り、飛ばした絵を言って 1 で終わる。クロールは quickstart の手順で
 *      1 本流す。失敗は waggle_api_url を一時的に曲げると再現できる (2026-09-11 に実際に起きた形)。
 *      run の ID は API から拾うので直書きは無い。
 *
 *   pnpm run docs:shots                      # 全部。CI では走らせない —— 実機が要る
 *   pnpm run docs:shots 09-flow-detail.png   # 名指した絵だけ (いくつでも)。ほかの絵と記録の行は触らない
 *
 * 実装で分かった UI の癖 (2026-09-11、CE v1.806.0 実測):
 *   - workspace は URL に入らない (「/w/crawler/runs」は SPA が 404 を返す)。
 *     選択は localStorage に保存されるので、cookie では固定できない ——
 *     /user/workspaces で「crawler」を **クリックして** から各ルートへ行く
 *   - networkidle だけでは SPA の白い絵が撮れる。ルートごとに「その画面に
 *     しか出ない文字列」を待つ
 *
 * 07 (crawl_host が proto の resource を見つけられない失敗) と 13 (Resources の States タブ) は
 * BrowserHive v12 で proto の配布が無くなったので撮らない。番号は詰めない —— docs の
 * import と manifest が名前で結び付いているので、詰めると全部を書き換えることになる。
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import puppeteer, { type Page } from "puppeteer";
import {
  selectShots,
  splitByRuns,
  updateManifest,
  type Manifest,
  type TeachingRuns,
} from "./docs-shots/plan.js";
import { repoRoot } from "./env.js";

// **`import.meta.url` から辿らない。** この script は `dist/scripts/` から走るので、
// そこから 1 つ上は `dist/` —— PNG を `dist/docs-site/...` に書こうとして ENOENT で
// 落ちた (TypeScript 化のあと最初に撮り直した 2026-09-12 に実測)。他の script と
// 同じく、`pnpm run` の cwd = repo root を使う。
const ROOT = repoRoot();
const OUT = resolve(ROOT, "docs-site/src/assets/windmill-ui");
const BASE = process.env["WINDMILL_URL"] ?? "http://127.0.0.1:8000";
const EMAIL = process.env["WINDMILL_EMAIL"] ?? "admin@windmill.dev";
const PASSWORD = process.env["WINDMILL_PASSWORD"] ?? "changeme";
const WORKSPACE = "crawler";
const MANIFEST = `${OUT}/shots-manifest.json`;
const VIEWPORT = { width: 1360, height: 850, deviceScaleFactor: 1 };

/** compose の pin。manifest はここから写す —— 手書きするとバージョンの検査が嘘になる。 */
const composePin = (): string => {
  const compose = readFileSync(resolve(ROOT, "docker-compose.yml"), "utf8");
  const m = /windmill-labs\/windmill:(\d+\.\d+\.\d+)/.exec(compose);
  if (m?.[1] === undefined) throw new Error("docker-compose.yml に windmill の pin が見つからない");
  return m[1];
};

const login = async () => {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const token = await res.text();
  if (!res.ok || token === "") throw new Error(`login が失敗: ${String(res.status)}`);
  return token;
};

/** Windmill の job 一覧のうち、この script が見る分だけ。 */
interface CompletedJob {
  id: string;
  script_path?: string;
  success?: boolean;
}

/** 教材の run を API から探す。ID を直書きすると再撮影のたびに嘘になる。無い物は欠けたまま返す。 */
const findTeachingRuns = async (token: string): Promise<TeachingRuns> => {
  const res = await fetch(`${BASE}/api/w/${WORKSPACE}/jobs/completed/list?per_page=100`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`run 履歴が読めない: ${String(res.status)}`);
  const rows = (await res.json()) as CompletedJob[];
  const picks: TeachingRuns = {};
  for (const j of rows) {
    const p = j.script_path ?? "";
    if (p === "f/waggle/crawl_level" && j.success) picks.flowOk ??= j.id;
    if (p.endsWith("report_level") && !j.success) picks.reportFail ??= j.id;
    if (p.endsWith("report_level") && j.success) picks.stepOk ??= j.id;
  }
  return picks;
};

/**
 * 描画の証拠を待つ。networkidle だけでは SPA の白い絵が撮れる (実測) ので、
 * 「その画面にしか出ない文字列」が現れるまで待つ。
 */
const waitForText = async (page: Page, text: string): Promise<void> => {
  await page.waitForFunction(
    (t: string) => document.body !== null && document.body.innerText.includes(t),
    { timeout: 30_000 },
    text,
  );
  // 文字が出た後も一覧・グラフの描画が続く。固定の短い settle を置く。
  await new Promise((r) => setTimeout(r, 1500));
};

/**
 * `text` を含む要素まで scroll する。run 詳細のエラーパネルや flow の段グラフは
 * fold の下に居るので、ヘッダだけの絵にならないように目印まで下げる。
 */
const scrollToText = async (page: Page, text: string): Promise<void> => {
  await page.evaluate((t: string) => {
    const all = [...document.querySelectorAll<HTMLElement>("div, span, p, pre, h2, h3")];
    const el = all.find(
      (e) => e.childElementCount === 0 && e.innerText !== undefined && e.innerText.includes(t),
    );
    if (el !== undefined) el.scrollIntoView({ block: "center" });
  }, text);
  await new Promise((r) => setTimeout(r, 800));
};

/** innerText が `text` から始まる button / link をクリックする。 */
const clickByText = async (page: Page, text: string): Promise<void> => {
  const clicked = await page.evaluate((t: string) => {
    const el = [...document.querySelectorAll<HTMLElement>("button, a, div[role=button]")].find(
      (e) => e.innerText !== undefined && e.innerText.trim().startsWith(t),
    );
    if (el === undefined) return false;
    el.click();
    return true;
  }, text);
  if (!clicked) throw new Error(`「${text}」というボタンが見つからない`);
};

/** run 詳細か一覧の画面 1 枚の開き方。 */
interface Screen {
  route: string;
  wait: string;
  scrollTo?: string;
}

/** 04 から後の絵の開き方。`plan.ts` の SHOTS のうち、ログインの道で撮る 01〜03 のほか全部。 */
const screens = (runs: TeachingRuns): Record<string, Screen> => ({
  "04-runs-list.png": { route: "/runs", wait: "crawl_level" },
  // run 詳細はヘッダだけだと何も教えない。flow は段グラフまで、失敗は
  // エラーパネルまで scroll してから撮る
  "05-run-flow.png": {
    route: `/run/${runs.flowOk ?? ""}`,
    wait: "crawl_host",
    scrollTo: "crawl_host",
  },
  "06-run-step.png": { route: `/run/${runs.stepOk ?? ""}`, wait: "report_level" },
  "08-run-error-report.png": {
    route: `/run/${runs.reportFail ?? ""}`,
    wait: "Failed after",
    scrollTo: "Result",
  },
  "09-flow-detail.png": { route: "/flows/get/f%2Fwaggle%2Fcrawl_level", wait: "crawl_host" },
  "10-script-form.png": { route: "/scripts/get/f%2Fwaggle%2Fcrawl_host", wait: "crawl_host" },
  "12-variables.png": { route: "/variables", wait: "ledger_client" },
});

const main = async () => {
  const wanted = selectShots(process.argv.slice(2));
  const windmillVersion = composePin();
  const token = await login();
  const runs = await findTeachingRuns(token);
  const { ready, missing } = splitByRuns(wanted, runs);
  /** これから撮る絵。撮ったら抜く。 */
  const files = new Set(ready.map((s) => s.file));
  mkdirSync(OUT, { recursive: true });

  const browser = await puppeteer.launch();
  const page = await browser.newPage();
  await page.setViewport(VIEWPORT);

  /** 名指された絵だけを撮り、その絵の行だけを記録に書く。名指されていなければ何もしない。 */
  const shoot = async (file: string): Promise<void> => {
    if (!files.delete(file)) return;
    await page.screenshot({ path: `${OUT}/${file}` });
    const before = existsSync(MANIFEST)
      ? (JSON.parse(readFileSync(MANIFEST, "utf8")) as Manifest)
      : undefined;
    const now = { viewport: VIEWPORT, windmillVersion, takenAt: new Date().toISOString() };
    writeFileSync(MANIFEST, JSON.stringify(updateManifest(before, [file], now), null, 2) + "\n");
    console.log(`${file} (windmill ${windmillVersion})`);
  };

  // ① ログイン画面だけは未認証で撮る
  await page.goto(`${BASE}/user/login`, { waitUntil: "networkidle2" });
  await waitForText(page, "Log in to Windmill");
  await shoot("01-login.png");

  // 以降は cookie で認証する。UI は token cookie を読む
  await browser.setCookie({ name: "token", value: token, domain: "127.0.0.1", path: "/" });

  // ② workspace の選択画面。ここで `crawler` をクリックすると localStorage に
  //    保存され、以降のルートが workspace 抜きの URL で開けるようになる。
  //    02 を撮らないときも、ここは通る
  await page.goto(`${BASE}/user/workspaces`, { waitUntil: "networkidle2" });
  await waitForText(page, "Select a workspace");
  await shoot("02-workspaces.png");
  await clickByText(page, WORKSPACE);
  await waitForText(page, "Home");

  // ③ ホーム (workspace 選択直後の遷移先 = "/")
  await waitForText(page, "waggle");
  await shoot("03-home.png");

  for (const [file, screen] of Object.entries(screens(runs))) {
    if (!files.has(file)) continue;
    await page.goto(`${BASE}${screen.route}`, { waitUntil: "networkidle2" });
    await waitForText(page, screen.wait);
    if (screen.scrollTo !== undefined) await scrollToText(page, screen.scrollTo);
    await shoot(file);
  }

  await browser.close();
  // `plan.ts` に足した絵の開き方を `screens` に書き忘れると、黙って撮らずに終わる
  if (files.size > 0) throw new Error(`開き方が無くて撮れなかった絵: ${[...files].join(" ")}`);

  for (const { file, run } of missing) {
    console.error(
      `✗ ${file} は撮っていない: run 履歴の新しい 100 本に、${run}が無い (冒頭の「前提」)`,
    );
  }
  if (missing.length > 0) process.exitCode = 1;
};

await main();
