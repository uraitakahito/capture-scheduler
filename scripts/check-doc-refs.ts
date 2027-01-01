/**
 * docs-site/ の Starlight のドキュメントが嘘をつかないことを確かめる。
 *
 * **`astro build` に守りを預けない。** `.md` で region が欠けたとき、Starlight の docs loader は
 * 例外を捕まえて log に残すだけにする。build が 0 で終わるバージョンや cache の状態があった (cold なら 1 で落ちる —— バージョンと cache で
 * 変わる)。0 で終わると、ドキュメントは空のコード
 * フェンスのまま出てしまう。
 *
 * 見るのは 7 つ:
 *
 *   1. 訳の欠落 —— 日本語版の無い英語ページ、あるいは英語の原文が無い日本語ページ。
 *      Starlight はページが無いと黙って英語に落とすので、**半分だけ訳したサイトも
 *      緑でビルドできる**。読み手が違う言語に着地するまで誰も気づかない。
 *   2. 壊れた `#region` の抜粋。
 *   3. 死んだソースのパス —— コードスパンに書かれた `windmill/….ts` のうち、その後
 *      名前が変わったか消えたもの。
 *   4. スクリーンショットの参照 —— windmill-ui のページが import する画像が実在するか。
 *      **両方向** で見る: assets/windmill-ui/ に在るのにどのページからも import され
 *      ない置き去りの PNG も落とす (撮ったが使われない写真は腐る)。shots-manifest.json は
 *      撮影条件の記録なので参照検査から除く。
 *   5. スクショのバージョン —— shots-manifest.json が絵ごとに持つ windmillVersion が、どれも docker-compose.yml の
 *      windmill の pin と一致するか。**compose を上げたら撮り直せ** を機械で言う。1 枚だけ撮り直しても、残りの絵は赤いまま。
 *      UI が変わったのに写真が古い、を緑で出荷させない (pnpm run docs:shots が撮る)。
 *   6. doctor と smoke が指す節 —— ✗ に添える URL の anchor が、build 後の HTML の見出しの id に
 *      在るか (`scripts/doctor/sections.ts`)。見出しを書き換えると id が変わり、URL は黙って
 *      ページの先頭に落ちる。
 *   7. capture-ledger に渡す行 —— クイックスタートの dotenv のブロックが、bootstrap の出力
 *      (`env.ts` の `ledgerEnv`) と名前も値も同じか。
 *
 * 訳について見るのはページの **存在** だけで、構造は一切見ない。両方の言語に同じ
 * 見出しを強いると日本語が悪くなる。ページの歩調を合わせるのは人の仕事で、
 * ページが消えないようにするのがこちらの仕事。
 *
 * ## 他の repo との違い
 *
 * capture-ledger と web-fixtures の同名スクリプトは `src/` を直書きしている。**capture-scheduler に `src/` は
 * 無い** —— TypeScript は `windmill/f/waggle/` に在り、Windmill の worker (bun) が
 * 動かす。そのまま持ってくると web-fixtures 版は ENOENT で落ちる。
 *
 * `pnpm run site:check` (ビルド + このスクリプト) から走る。問題の一覧を出して 1 で
 * 終わるので、CI が PR を落とす。
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { manifestProblems, type Manifest } from "./docs-shots/plan.js";
import { SECTIONS } from "./doctor/sections.js";
import { ledgerEnv, repoRoot, windmillUrl, windmillWorkspace } from "./env.js";

const ROOT = repoRoot();
const DOCS = resolve(ROOT, "docs-site/src/content/docs");
const JA = resolve(DOCS, "ja");
/** ソースの根。capture-ledger / web-fixtures はここが `src`。 */
const SOURCE_ROOT = "windmill/f";

/** 配下のページを再帰で集める。`ja/` は呼ぶ側が分ける。 */
const pagesIn = (dir: string, skipJa = false): string[] => {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (skipJa && full === JA) continue;
        walk(full);
      } else if (/\.mdx?$/.test(entry.name)) {
        out.push(relative(skipJa ? DOCS : JA, full));
      }
    }
  };
  walk(skipJa ? DOCS : JA);
  return out;
};

const problems: string[] = [];

// ── 1. 訳の対応 ──────────────────────────────────────────────────────
const en = pagesIn(DOCS, true);
const ja = new Set(existsSync(JA) ? pagesIn(JA) : []);

for (const page of en) {
  if (!ja.has(page)) {
    problems.push(`ja/${page} is missing (English page has no Japanese counterpart)`);
  }
}
for (const page of ja) {
  if (!en.includes(page)) {
    problems.push(`${page} is missing (orphan Japanese page with no English original)`);
  }
}

// ── 2. ソースへの参照 ────────────────────────────────────────────────
for (const page of [...en.map((p) => join(DOCS, p)), ...[...ja].map((p) => join(JA, p))]) {
  const rel = relative(ROOT, page);
  const text = readFileSync(page, "utf8");

  // コードスパンに書かれたソースのパス。
  for (const [, path] of text.matchAll(
    new RegExp("`(" + SOURCE_ROOT + "/[A-Za-z0-9_\\-/]+\\.ts)`", "g"),
  )) {
    if (!existsSync(resolve(ROOT, path))) {
      problems.push(`${rel}: \`${path}\` does not exist (renamed or moved?)`);
    }
  }

  // 埋め込み: ```ts file="windmill/…#region"
  for (const [, path, region] of text.matchAll(/file="([^"#]+)#([^"]+)"/g)) {
    const abs = resolve(ROOT, path);
    if (!existsSync(abs)) {
      problems.push(`${rel}: file="${path}" does not exist`);
      continue;
    }
    // 名前は行末まで続いていなければならない。extract.ts と同じ規則。`\b` では
    // 足りない: `y` と `-` の間に単語の境界が在るので、`delay` を求めると
    // `#region delay-v2` という印にも当たってしまう —— そして非 0 で終わるのは
    // この検査だけなので、ここが緩いとずれがそのまま出荷される。
    const re = new RegExp(
      String.raw`//\s*#region\s+${region}[ \t]*\r?$[\s\S]*?//\s*#endregion`,
      "m",
    );
    if (!re.test(readFileSync(abs, "utf8"))) {
      problems.push(
        `${rel}: region "${region}" not found in ${path} (renamed, removed, or missing #endregion?)`,
      );
    }
  }
}

// ── 4. スクリーンショットの参照 (両方向) ─────────────────────────────
const SHOTS_DIR = resolve(ROOT, "docs-site/src/assets/windmill-ui");
if (existsSync(SHOTS_DIR)) {
  const onDisk = new Set(readdirSync(SHOTS_DIR).filter((f) => f.endsWith(".png")));
  const referenced = new Set();
  for (const page of [...en.map((p) => join(DOCS, p)), ...[...ja].map((p) => join(JA, p))]) {
    const text = readFileSync(page, "utf8");
    // import x from "…/assets/windmill-ui/NN-….png"
    for (const [, file] of text.matchAll(/assets\/windmill-ui\/([\w-]+\.png)/g)) {
      referenced.add(file);
      if (!onDisk.has(file)) {
        problems.push(`${relative(ROOT, page)}: 参照する ${file} が assets/windmill-ui/ に無い`);
      }
    }
  }
  for (const file of onDisk) {
    if (!referenced.has(file)) {
      problems.push(`assets/windmill-ui/${file} はどのページからも import されていない (置き去り)`);
    }
  }

  // ── 5. スクショのバージョン == compose の pin ──────────────────────────────
  const manifestPath = join(SHOTS_DIR, "shots-manifest.json");
  if (!existsSync(manifestPath)) {
    problems.push("assets/windmill-ui/shots-manifest.json が無い (pnpm run docs:shots で撮ること)");
  } else {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Manifest;
    const compose = readFileSync(resolve(ROOT, "docker-compose.yml"), "utf8");
    const pin = /windmill-labs\/windmill:(\d+\.\d+\.\d+)/.exec(compose);
    if (pin?.[1] === undefined) {
      problems.push("docker-compose.yml に windmill の pin が見つからない");
    } else {
      problems.push(...manifestProblems(manifest, [...onDisk], pin[1]));
    }
  }
}

// ── 6. doctor と smoke が指す節 ─────────────────────────────────────
// build 後の HTML を読む (site:check は build の後にこれを走らせる)。id は Starlight が
// 見出しから作るので、ソースの見出しから計算し直すより、出来上がったものを見るほうが確か。
for (const section of Object.values(SECTIONS)) {
  const html = resolve(ROOT, "docs-site/dist/ja", section.page, "index.html");
  if (!existsSync(html)) {
    problems.push(
      `doctor が指す docs-site/dist/ja/${section.page}/ が無い (build の前に走らせた?)`,
    );
  } else if (!readFileSync(html, "utf8").includes(`id="${section.anchor}"`)) {
    problems.push(
      `doctor が指す節「${section.title}」の #${section.anchor} が ja/${section.page}/ に無い ` +
        "(見出しを変えたなら scripts/doctor/sections.ts も)",
    );
  }
}

// ── 7. capture-ledger に渡す行 ────────────────────────────────────
// クイックスタートの dotenv のブロックは、bootstrap の出力の写し。写しは腐る —— 2026-09-19 と
// 20 に、写しの中に無かった 2 行で止まった (以前は行を sh のブロックのコメントで並べていた)。
// 名前と値が一字一句同じかを見る。token の値 (docs では置き場所の説明) と、コメントの行は比べない。
// 題名は `capture-ledger/.env` から `capture-scheduler/.dev/capture-ledger.env` へ移った
// (bootstrap が引き渡しファイルに書くようになったため)。**見る中身は同じ** ——
// 綴りが一字でも違えば flow は 401 になるので、名前と値の一致は緩めない。
const LEDGER_BLOCK = /^```dotenv title="[^"]*capture-ledger[^"]*"\n([\s\S]*?)^```$/m;
const TOKEN_NAME = "CAPTURE_LEDGER_CRAWL_WEBHOOK_TOKEN";
// 待ち受けと範囲は、bootstrap が worker の今のネットワークから組む値 (`ledgerListen`) で、Mac ごとに違う。
// CI には worker も無いので、その所だけは置き場所の字で比べる (docs にも同じ字を書く)。名前と、ほかの
// 値の一致は緩めない。
const LISTEN_PLACEHOLDER = { host: "127.0.0.1,<worker gateway>", allowFrom: "<worker network>" };
const expectedLedger = ledgerEnv({
  windmillUrl: windmillUrl(),
  workspace: windmillWorkspace(),
  token: "",
  listen: LISTEN_PLACEHOLDER,
});
for (const page of ["quickstart.md", join("ja", "quickstart.md")]) {
  const block = LEDGER_BLOCK.exec(readFileSync(join(DOCS, page), "utf8"));
  if (block === null) {
    problems.push(
      `${page}: capture-ledger/.env の dotenv のブロックが無い (bootstrap が渡す行を載せる所)`,
    );
    continue;
  }
  const lines = (block[1] ?? "")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("#"))
    .map((line) => (line.startsWith(`${TOKEN_NAME}=`) ? `${TOKEN_NAME}=` : line));
  if (lines.join("\n") !== expectedLedger.join("\n")) {
    problems.push(
      `${page}: capture-ledger/.env のブロックが bootstrap の渡す行と違う (env.ts の ledgerEnv に合わせる)\n` +
        `      docs:      ${lines.join(" | ")}\n` +
        `      bootstrap: ${expectedLedger.join(" | ")}`,
    );
  }
}

if (problems.length > 0) {
  console.error("doc-ref check failed:");
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}

console.log(
  `✓ doc-ref check passed: ${en.length} pages in English and Japanese, ` +
    `all source paths, screenshots and doctor's sections resolve; the capture-ledger .env block matches bootstrap`,
);
