/**
 * クロールの語を、旧い言い方で書いていないかを見張る。規則は下の RULES の 17 個。
 *
 * ## なぜ要るのか
 *
 * - **クロールの seed は「起点」と書く。** 2026-10 に「種」から「起点」へそろえた（docs・コメント・
 *   試験の注記・Windmill の説明で 15 か所）。capture-ledger も同じ日にそろえている。「種」は読み手に
 *   通じにくく、単独では「しゅ」（種類）とも読める
 * - **クロールは「始める」と書く。** 2026-10 に「起こす」から「始める」へそろえた（doctor・smoke・
 *   Windmill の summary・docs で 51 か所。capture-ledger と capture-workbench も同じ）。目的語の無い「起こす」は
 *   「目を覚まさせる」に読める。プロセス・job・flow の「起こす」（API を起こし直す・webhook で起こす・
 *   次の段を起こす）は別の意味で、見ない
 * - **ページで走らせる物は「スクリプト」と書く。** 2026-10 に「目録」からそろえた
 *   （doctor の点検の名前「スクリプト」・Windmill の説明・docs・試験の文で 62 か所。capture-ledger と capture-workbench も同じ）。
 *   「目録」は browserhive と wacz-validator では WACZ の中の storage の目録を指す。この repo はそれを
 *   持たないので、全部見る
 * - **取り込みを頼む側が付けてページで走らせる物は capture scripts（1 本は capture script）と書く。** 2026-11 に
 *   （Jira CAPTURE-506）、「スクリプト」から一式でそろえた（日本語の文の中でも英字。文の頭は Capture scripts）。
 *   「スクリプト」はページ自身の JavaScript とも読めた。doctor の点検の名前は「capture scripts」、置き場は
 *   「登録済みの capture scripts」、capture-ledger の API は `/api/capture-scripts`、CLI は `pnpm run capture-scripts …`。
 *   Windmill の script（`f/waggle/compile_scripts` など）・ページ自身の JS・乱数を記録するスクリプトはそのまま。
 *   古い名前の形（OLD_CAPTURE_SCRIPTS）だけを見る。下の古い項の「スクリプト」は、その時の言い方のまま残す
 *   （capture-ledger・capture-workbench も見張っている）
 * - **network は「通信」と書く。** 2026-11 に「網」（network の 1 字の直訳）から「通信」へそろえた（docs・
 *   試験とコメントの注記で 8 か所。browserhive・capture-ledger・capture-workbench も同じ日にそろえている）。「網」は
 *   読み手に通じにくい。基盤のネットワーク（私設ネットワーク・default ネットワーク）は「ネットワーク」と
 *   書く。「安全網」「網羅」は別の語で、見ない
 * - **クロールの頼みに書く物は「このクロール専用の script」と書く。** 2026-12 に「その場の TS」から替えた
 *   （capture-workbench の画面の字に合わせて）。登録済みの物と違ってそのクロールだけで走ることが、「その場」では
 *   伝わらなかった。ふつうの副詞の「その場で」（その場で採る）は禁じない。
 *   その前は「その場の JS」で、2026-11 に替えた（Jira CAPTURE-83。docs と試験で 17 行）。
 *   `scripts` の `inline` は compile の段で strict の TypeScript として検査されるのに、JS と名乗っていた。JS になるのは変換の後なので、走った JS・JS の hash・束ねた JS はそのまま（capture-ledger と
 *   capture-workbench も見張っている）
 * - **スクリプトの `sites` は「対象サイト」と書く。** 2026-11 に「札」からそろえた。「札」は tag を 1 字で写した
 *   書き手の癖で、読み手に通じない（browserhive・capture-ledger・capture-workbench も見張っている）
 * - **repo の一式は「Web Capture」と書く。** 2026-11 に「crawler」からそろえた。crawler はふつうの名詞と紛れ、
 *   動いている識別子（`crawler-storage`・Windmill の workspace の id）とも同じ字になる（capture-ledger も見張っている）
 * - **7080 番の Web アプリは「capture-workbench」、文で短く書くときは「workbench」と書く。** 2026-11 に「dashboard」から
 *   そろえた（repo の改名に合わせて）。この repo に Grafana の dashboard は無いので、語を全部見る（capture-ledger も同じ）
 * - **WACZ を開くビューアは「replayweb-player」と書く。** 2026-11 に「replay」から replayweb-server へ、同じ月の CAPTURE-465 で
 *   replayweb-player へ替えた（repo の改名に合わせて。兄弟の capture-player と語尾を揃えた）。
 *   合本を開くのは replayweb-player と capture-player の 2 つ（CAPTURE-102）なので、開く物を言う文は 2 つを名指す（CAPTURE-380）
 * - **HTTP の method と path の組と BrowserHive の宛先 URL 1 本は「エンドポイント」、待ち受けの番号は「ポート」、
 *   スクリプトを差し込む時は「phase」、成果物を PUT する先は「受け取り先」と書く。** 2026-11 に（Jira CAPTURE-184）、
 *   1 字の語から意味ごとに替えた。同じ字が 1 つの文の中でも別の物を指していた。切り口・入口・出口・窓口は別の語なので
 *   外してから、残った字を全部見る。「注入口」は「入口」を含むので先に止める（capture-workbench・capture-ledger・
 *   browserhive も見張っている）
 * - **BrowserHive WACZ Profile に適合する WACZ は「BrowserHive WACZ」、中の WARC は「BrowserHive WARC」と書く。**
 *   2026-11 に（Jira CAPTURE-341）、BrowserHive が足した物（`browserhive:capture`・`behaviors/`・写しの行・
 *   シークレットの置き換え）に頼る文の呼び名を決めた。「BrowserHive の WACZ」「BrowserHive's WARC」は作り手を言うだけで、
 *   Profile に適合するかを言わない。仕様の名前（「BrowserHive の WACZ Profile」）は見ない
 * - **page は「ページ」と書く。** 2026-12 に（Jira CAPTURE-155）、「頁」（page を 1 字で写した語）からそろえた
 *   （docs・Windmill の説明と run のログ・smoke の出力・試験の名前とコメント。Web Capture の全 repo で
 *   そろえると決めた）。同じ docs の中に「ページ」と「頁」が混ざっていた。この repo に「頁」を含む別の語は無いので、全部見る
 * - **version を指す「版」は「バージョン」と書く。** 2027-01 に（Jira CAPTURE-620）、Web Capture の repo 一式でそろえた
 *   （docs・コメント・Windmill の説明と run の出力・試験）。「版」1 字では、version のほかに言語（英語版）・種類（クラウド版・Web 版）・
 *   刊の意味にも読め、どれを指すかが読み手に分からなかった。言語・種類・刊の「版」と安定版はそのまま書く。
 *   capture-ledger・capture-workbench・browserhive も同じ通す字で見張っている
 *
 * 書き手（人と Claude）は長くこの形で書いてきたので、見張らなければ戻ってくる。
 *
 * ## 何を見るか
 *
 * git が repo の中身と見なす text のファイル（追跡している物と、まだ add していない物）の全行。docs に限らない
 * —— 語は、書かれる場所を選ばずに広がる。
 *
 * - 「種」: 熟語（種類・種別）と、数のあとの「N 種」の外に立つ「種」。種類の意味でも、単独の「種」は
 *   書かない（「この種の」は「こうした」と書く）
 * - 「起こす」: クロールを始める意味の形（OKOSU。capture-ledger・capture-workbench と同じ並び）
 * - 「目録」: 全部
 * - 「網」: 「安全網」「網羅」の外に立つ「網」
 * - 「その場の JS」「その場の TS」: 形の並び（OLD_INLINE。capture-ledger・capture-workbench と同じ並び）
 * - 「札」: 全部
 * - 「crawler」: 一式の意味の形の並び（OLD_SUITE。capture-ledger と同じ並び）。`crawler-storage`・`/w/crawler/`・
 *   `workspace crawler`・試験の入力値・ふつうの名詞は見ない
 * - 「dashboard」: 全部（大文字小文字を問わない）
 * - 「replay」: 旧い名前の形の並び（OLD_REPLAY_NAMES）と、ビューアを主語にした裸の形（BARE_REPLAY_VIEWER）だけ。
 *   語の replay は合本の形式（replay.json）と ReplayWeb.page の振る舞いの文に残るので見ない
 * - 「台帳」: 全部。2026-11 に（Jira CAPTURE-186）意味ごとに書き分けた。capture-ledger というシステムは capture-ledger、
 *   スクリプトの置き場は「登録済みのスクリプト」、DB に入ったことは「capture-ledger に載る」。2 字がシステム・DB の行・
 *   置き場を兼ね、帳簿の語なのに「台帳が 400 で断る」と動く主語になっていた（capture-ledger・capture-workbench・
 *   browserhive も見張っている）
 * - 「BrowserHive の WACZ」「BrowserHive's WARC」: 形の並び（OLD_FORMAT_OWNER）。後ろに Profile が続く形は見ない
 * - 乱数の「控え」: 形の並び（OLD_RANDOM）。2026-11 に（t-azdk）、ページの JS が受け取った乱数を残すことを「乱数を記録する」、
 *   残した物を「乱数の記録」と替えた。「控える」はふつう「やめておく」と読まれ、乱数を使わない設定に見えた。「控えめ」の
 *   ような別の意味は見ない（capture-workbench・capture-ledger・browserhive も見張っている）
 * - 「頁」: 全部
 * - 「版」: 通す字（NOT_VERSION）を外した残りの全て。docs-site/src/plugins/mdast-code-region.ts の「版はここへ移した」
 *   だけは外す（前の行の「remark(unified)」に続く、作りの違いの「版」。行が分かれるので行ごとの検査では止まる）
 *
 * ## 見ないもの
 *
 *   - lockfile。この repo の言葉ではない
 *   - この file 自身。説明と、探す字そのものを書くため
 *   - 「起点」を seed の意味で使っているか、「起こす」がクロールの意味か。語の意味は機械には
 *     見えないので、「起こす」は形の並びで見る（並びに無い言い回しは止まらない）
 */
import { readFileSync } from "node:fs";

import { repoFiles } from "./repo-files.js";

const SELF = "scripts/check-terms.ts";
/** 許す形。足すときは、その形が seed の意味を持ちえないことを確かめる。 */
const ALLOWED = /種類|種別|\d\s?種/gu;
/** 「網」を network の意味に取れない形（安全網・網羅）。 */
const NOT_NET = /安全網|網羅/gu;
/** 「口」を、エンドポイント・ポート・phase・受け取り先の意味に取れない語（2026-11・CAPTURE-184）。 */
const NOT_KUCHI = /切り口|入口|出口|窓口/gu;
/**
 * クロールを始める意味の「起こす」の形。capture-ledger・capture-workbench と同じ並び。
 * 足すときは、プロセス・job・flow の「起こす」（webhook で起こす・次の段を起こす）に当たらないことを確かめる。
 */
const OKOSU =
  /クロールを起こ|クロールは起こ|取り込みを起こ|取り込みの実行を起こ|起こしたクロール|起こせ(ます|ません|る|ない|れば|ば|て)|起こす(面|欄)|起こした(人|本人|行)|起こしました|起こしてよ|下敷きにして起こ|「起こす」|"起こす"/u;

/**
 * クロールの頼みに書く物の古い呼び名（JS は 2026-11 まで、「その場の TS」は 2026-12 まで）。JS になるのは変換の後なので、
 * 走った JS・JS の hash は当てない。副詞の「その場で」も当てない。
 * 足すときは、それらと `jsSha256` に当たらないことを確かめる。
 */
const OLD_INLINE =
  /その場の (?:JS|TS|物)|その場で書いた (?:JS|TS|物)|「その場」|JS の名前|JS の箱|書きかけの JS|この JS の id|その JS の id|\binline JS\b/u;

/**
 * repo の一式の古い呼び名（2026-11 まで）。capture-ledger と同じ並び。
 * 足すときは、動いている識別子（`crawler-storage`・`/w/crawler/`・`workspace crawler`）と、ふつうの名詞
 * （The crawler honoured robots）に当たらないことを確かめる。
 */
const OLD_SUITE =
  /(?<!workspace )\bcrawler ?(の|で|が|を|全体)|\bcrawler repo(s|sitory|sitories)\b|\ball of crawler\b|\b[Tt]he crawler's development\b/u;

/** replayweb-player の旧い名前の形（replay と、2026-11 の CAPTURE-465 までの replayweb-server）。語の replay は禁じない（上の注記）。 */
const OLD_REPLAY_NAMES =
  /uraitakahito[/:]replay(?![\w-])|\.upstream\/replay(?![\w-])|\breplayKeyUrl\b|\breplayProblem\b|\breplayOrigin\b|\breplay の \/wacz\/|スタックの replay\b|\breplayweb[-_]server\b|REPLAYWEB_SERVER|\breplaywebServer/u;

/**
 * ビューアを主語にした裸の「replay」（CAPTURE-380）。「replay が開く」「replay opens」と書くと、どのビューアか分からない。
 * 合本の形式（`replay.json`・replay bundle・`replay_bundle_level`）と ReplayWeb.page には当てない（小文字の replay の直後に
 * 空白と助詞・動詞が来る形だけ）。
 */
const BARE_REPLAY_VIEWER =
  /\breplay (が|は|を開|で開)|\breplay (opens|reads|loads|shows|serves)\b/u;

/**
 * 作り手だけを言う WACZ・WARC の形（CAPTURE-341）。仕様の名前（BrowserHive の WACZ Profile）は当てない。
 * 足すときは、「BrowserHive WACZ」「BrowserHive WACZ Profile」に当たらないことを確かめる。
 */
const OLD_FORMAT_OWNER = /BrowserHive\s*(の|'s)\s*WA(RC|CZ)(?!\s*Profile)/u;
/** 乱数を残す意味の「控え」（t-azdk）。乱数と並ぶ形と、乱数の字の無いよく戻る形だけ。控えめなどは当てない。 */
const OLD_RANDOM =
  /乱数\s*[をのは]\s*控え|控えた\s*乱数|控える\s*スクリプト|控え(?:た|なかった)\s*取り込み/u;

/**
 * Capture scripts の古い名前の形（CAPTURE-506 まで）。置き場の呼び名・doctor の点検の名前・API の path・CLI だけ。
 * Windmill の API の `scripts/get/p/…` と、capture-ledger の file の名 `src/api/scripts.ts` は当てない。
 */
const OLD_CAPTURE_SCRIPTS =
  /登録済みのスクリプト|サイト用のスクリプト|name: "スクリプト"|pnpm run scripts(?![\w:-])|(?<![\w/])\/api\/scripts(?![\w-])/u;

/**
 * version でない「版」の通す字（CAPTURE-620。capture-ledger・capture-workbench・browserhive と同じ字）。英字で始まる
 * 語の後の「版」（Web 版・S3 版）は通し、数字の後（1.2.0 版）と閉じ括弧の後は通さない。足すときは 4 repo で同じ字にする。
 */
const NOT_VERSION =
  /出版|図版|英語版|日本語版|クラウド版|ベータ版|安定版|最終版|完成版|オープンソース版|環境変数版|コンテナ版|収集版|[A-Za-z][A-Za-z0-9-]*\s?版/gu;
/** file と字の組で外す「版」（上の「何を見るか」）。 */
const MDAST_REGION = "docs-site/src/plugins/mdast-code-region.ts";

const RULES: { find: (line: string, file: string) => boolean; say: string }[] = [
  {
    find: (line) => line.replace(ALLOWED, "").includes("種"),
    say: "「種」が残っています。クロールの seed は「起点」と書きます（本で数えるなら「起点の URL が N 本」、種類の意味なら「こうした」など）。",
  },
  {
    find: (line) => OKOSU.test(line),
    say: "「起こす」が残っています。クロールは「始める」と書きます（「始められるか」「始めました」）。",
  },
  {
    find: (line) => line.includes("目録"),
    say: "「目録」が残っています。ページで走らせる物は capture scripts、置き場は「登録済みの capture scripts」（登録済みの capture scripts が無い）と書きます。",
  },
  {
    find: (line) => line.replace(NOT_NET, "").includes("網"),
    say: "「網」が残っています。network は「通信」（通信の記録・通信が静まる・通信に載せる）、基盤のネットワークは「ネットワーク」と書きます。",
  },
  {
    find: (line) => OLD_INLINE.test(line),
    say: "クロールの頼みに書く物の古い呼び名が残っています。「このクロール専用の script」と書きます（走った JS・JS の hash はそのまま）。",
  },
  {
    find: (line) => line.includes("札"),
    say: "「札」が残っています。Capture script の `sites` は「対象サイト」と書きます。",
  },
  {
    find: (line) => OLD_SUITE.test(line),
    say: "repo の一式の古い呼び名が残っています。一式は「Web Capture」と書きます（crawler-storage・workspace の id・ふつうの名詞の crawler はそのまま）。",
  },
  {
    find: (line) => /dashboard/iu.test(line),
    say: "「dashboard」が残っています。7080 番の Web アプリは「capture-workbench」、文で短く書くときは「workbench」と書きます。",
  },
  {
    find: (line) => OLD_REPLAY_NAMES.test(line),
    say: "replay の旧い名前が残っています。WACZ を開くビューアは「replayweb-player」、capture-ledger の中の path は `.upstream/replayweb-player` と書きます。",
  },
  {
    find: (line) => BARE_REPLAY_VIEWER.test(line),
    say: "ビューアを指す裸の「replay」が残っています。合本や WACZ を開く物は「replayweb-player と capture-player」のように名指します（CAPTURE-380）。",
  },
  {
    find: (line) => line.includes("注入口") || line.replace(NOT_KUCHI, "").includes("口"),
    say:
      "「口」が残っています。HTTP の method と path の組と BrowserHive の宛先 URL は「エンドポイント」、待ち受けの番号は" +
      "「ポート」、capture script を差し込む時は「phase」、成果物を PUT する先は「受け取り先」と書きます（切り口・入口・出口はそのまま）。",
  },
  {
    find: (line) => line.includes("台帳"),
    say:
      "「台帳」が残っています。システムは capture-ledger、置き場は「登録済みの capture scripts」（登録する・登録されていない）、" +
      "DB に入ったことは「capture-ledger に載る」と書きます（CAPTURE-186）。",
  },
  {
    find: (line) => OLD_FORMAT_OWNER.test(line),
    say:
      "「BrowserHive の WACZ」「BrowserHive's WARC」の形が残っています。BrowserHive WACZ Profile に適合する WACZ は" +
      "「BrowserHive WACZ」（英 a BrowserHive WACZ）、中の WARC は「BrowserHive WARC」と書きます（CAPTURE-341）。",
  },
  {
    find: (line) => OLD_RANDOM.test(line),
    say:
      "乱数の「控え」が残っています。ページの JS が受け取った乱数を残すことは「乱数を記録する」（記録した・記録しなかった）、" +
      "残した物は「乱数の記録」と書きます（t-azdk）。",
  },
  {
    find: (line) => OLD_CAPTURE_SCRIPTS.test(line),
    say:
      "capture scripts の古い名前が残っています。置き場は「登録済みの capture scripts」、doctor の点検は「capture scripts」、" +
      "capture-ledger の API は `/api/capture-scripts`、CLI は `pnpm run capture-scripts …` と書きます（Windmill の script・" +
      "ページの JS・乱数を記録するスクリプトはそのまま。CAPTURE-506）。",
  },
  {
    find: (line) => line.includes("頁"),
    say: "「頁」が残っています。page は「ページ」と書きます（ページの行・ページの JS・robots.txt が断ったページ。CAPTURE-155）。",
  },
  {
    find: (line, file) =>
      !(file === MDAST_REGION && line.includes("版はここへ移した")) &&
      line.replace(NOT_VERSION, "").includes("版"),
    say: "version を指す「版」は「バージョン」と書く（CAPTURE-620）。言語・種類・刊・安定版の「版」は通す字に無ければ Tech Lead に頼む",
  },
];

// 追跡している物と、まだ add していない新しい物（`repo-files.ts`）。
const files = repoFiles(process.cwd()).filter((f) => f !== SELF && f !== "pnpm-lock.yaml");

const hits: string[][] = RULES.map(() => []);
for (const file of files) {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue; // index に在って手元に無い path（消した直後など）
  }
  if (text.includes("\0")) continue; // 画像などの binary
  text.split("\n").forEach((line, i) => {
    RULES.forEach((rule, r) => {
      if (rule.find(line, file)) hits[r].push(`${file}:${i + 1}: ${line.trim()}`);
    });
  });
}

for (const [r, rule] of RULES.entries()) {
  if (hits[r].length === 0) continue;
  console.error(rule.say);
  for (const hit of hits[r]) console.error(`  ${hit}`);
}
if (hits.some((list) => list.length > 0)) process.exit(1);
console.log(`check:terms: ${files.length} ファイルを見て、0 件`);
