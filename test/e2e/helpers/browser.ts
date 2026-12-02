/**
 * 画面の e2e の Chrome。puppeteer が起こす (旗は puppeteer の既定のまま。`ignoreDefaultArgs` は使わない ——
 * 既定に keychain を読ませない旗が入っている)。
 *
 * Chromium の取得は install で止めてある (`pnpm-workspace.yaml` の `allowBuilds`・`.npmrc` の
 * `PUPPETEER_SKIP_DOWNLOAD`)。流す人は初回だけ `./node_modules/.bin/puppeteer browsers install chrome` を打つ。
 */
import { existsSync } from "node:fs";

import puppeteer, { type Browser, type BrowserContext, type Page } from "puppeteer";

/** Chrome を起こす。入っていなければ、入れる 1 行を言って落ちる。 */
export const launchChrome = async (): Promise<Browser> => {
  const path = await puppeteer.executablePath();
  if (!existsSync(path)) {
    throw new Error(
      `Chrome が無い (${path}) —— 初回だけ ./node_modules/.bin/puppeteer browsers install chrome`,
    );
  }
  return puppeteer.launch({ args: ["--lang=ja-JP"] });
};

/**
 * cookie を分けた窓で、`start` (サインインの入口) から Floci の Sign in の form を埋めてサインインする。
 * 入口の origin に戻るのを待ち、`signedIn` (サインインした時だけ在る物) で確かめる。合言葉が通らなければ、
 * そのことを言って落ちる。
 */
export const signIn = async (
  context: BrowserContext,
  start: string,
  username: string,
  password: string,
  signedIn: (page: Page, username: string) => Promise<boolean>,
): Promise<Page> => {
  const page = await reachBack(context, start, username, password);
  if (!(await signedIn(page, username))) {
    throw new Error(
      `${username} で ${new URL(start).origin} に戻ったが、サインインした印が無い (${page.url()})`,
    );
  }
  return page;
};

const reachBack = async (
  context: BrowserContext,
  start: string,
  username: string,
  password: string,
): Promise<Page> => {
  const page = await context.newPage();
  const origin = new URL(start).origin;
  await page.goto(start, { waitUntil: "domcontentloaded" });
  // 同じ窓で Floci にもうサインインしていれば、form を出さずに戻ってくる
  if (new URL(page.url()).origin === origin) return page;
  await page.waitForSelector("#username");
  await page.type("#username", username);
  await page.type("#password", password);
  await Promise.all([
    page.waitForNavigation({ waitUntil: "domcontentloaded" }),
    page.click("button[type=submit]"),
  ]);
  if (new URL(page.url()).origin !== origin) {
    const said = (await page.evaluate(() => document.body.innerText)).slice(0, 200);
    throw new Error(
      `${username} で ${origin} にサインインできない (${new URL(page.url()).pathname}: ${said}) —— ` +
        "合言葉が違うなら、ほかの e2e (capture-ledger の idp:token) が同じ時に合言葉を決め直した恐れ",
    );
  }
  return page;
};
