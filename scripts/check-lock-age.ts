/**
 * Windmill の script の lock (`windmill/f/**\/*.lock`) に、npm の registry に公開されてから
 * **72 時間に満たないバージョン**が載っていないかを見る (CAPTURE-515)。
 *
 * ## なぜ要るのか
 *
 * この repo の依存は、公開から 72 時間を過ぎたバージョンだけを使う。手元の pnpm の依存は pnpm の設定で
 * 守れるが、`.script.lock` は pnpm の install を通らない。script の import はバージョンを書かないので、
 * lock は依存を `latest` で求め、`windmill:metadata` は Windmill の server に**その時の最新**を
 * 引かせる —— 若いバージョンが黙って入りうる (CAPTURE-513 では、作り直すと公開から数時間の
 * windmill-client 1.895.0 が入る所だった)。docs の development の手順だけでは、飛ばせば止まらない。
 *
 * ## 見るもの
 *
 * lock の `//bun.lock` の下の `packages` に載る `<名前>@<バージョン>` のすべて (バージョンが連れてきた依存も)。
 * 名前ごとに registry に 1 度だけ聞き (`GET <registry>/<名前>` の `time`)、公開の時刻が
 * **今から 72 時間前より後**なら落とす。比べるのは「今」なので、若いバージョンを入れた PR は、
 * 72 時間が過ぎてから流し直せば通る (pnpm の minimumReleaseAge と同じ考え)。
 *
 * ## 通さないもの (fail closed)
 *
 *   - registry に届かない・5xx か 429 が続く —— 公開の時刻が分からないバージョンは通さない。
 *     audit の job はもともと registry に聞く job で、届かなければ `pnpm audit` も落ちる
 *   - registry がそのバージョンを知らない (`time` に無い)
 *   - 読めない lock —— `//bun.lock` の無い形・JSON にならない・npm の `<名前>@<バージョン>` で
 *     ない行 (git や file の依存)。読めない物を黙って飛ばすと、検査が在るだけになる
 *
 * ## 走らせ方
 *
 *   pnpm run check:lock-age     # check と CI の audit の job から走る
 *
 * **node が .ts のまま動かす** (node 26 の型の剥ぎ取り)。audit の job は依存を入れない
 * (lockfile だけを見る) ので、tsc で dist に出す形では走らせられない。そのため、この file は
 * node の組み込みのほかを import しない (相対の import は `.js` を書く tsc と `.ts` を
 * 求める node とで食い違う)。型も node が剥ぎ取れる書き方だけにする —— enum・namespace・
 * 引数の property は使わない (tsconfig に erasableSyntaxOnly が無く、typecheck は止めない)。
 *
 * 見つかれば終了コード 1。
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

/** 公開から、この時間が過ぎたバージョンだけを通す。 */
export const MIN_AGE_HOURS = 72;

const REGISTRY = "https://registry.npmjs.org";
const LOCK_ROOT = "windmill/f";
const BUN_LOCK_MARK = "//bun.lock";

export interface LockedPackage {
  name: string;
  version: string;
  /** repo の根からの path。 */
  file: string;
}

/** lock 1 本を読む。読めなければ problems に訳を入れる。 */
export const parseLock = (
  file: string,
  text: string,
): { packages: LockedPackage[]; problems: string[] } => {
  const at = text.indexOf(BUN_LOCK_MARK);
  if (at < 0) {
    return {
      packages: [],
      problems: [`${file}: "${BUN_LOCK_MARK}" が無い。この検査が読めない lock の形`],
    };
  }
  // bun.lock は末尾の , を許す JSON。文字列の中に ",}" は現れない (名前・バージョン・integrity だけ)。
  const json = text.slice(at + BUN_LOCK_MARK.length).replace(/,(\s*[}\]])/g, "$1");
  let lock: unknown;
  try {
    lock = JSON.parse(json);
  } catch (error) {
    return {
      packages: [],
      problems: [`${file}: bun.lock が読めない (${(error as Error).message})`],
    };
  }
  const entries = (lock as { packages?: unknown }).packages;
  if (entries === null || typeof entries !== "object") {
    return { packages: [], problems: [`${file}: bun.lock に packages が無い`] };
  }
  const packages: LockedPackage[] = [];
  const problems: string[] = [];
  for (const [key, entry] of Object.entries(entries)) {
    const spec = Array.isArray(entry) ? entry[0] : undefined;
    // `@scope/name@1.2.3` も `name@1.2.3-rc.1` も、最後の @ で切る。
    const m =
      typeof spec === "string" ? /^(.+)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)$/.exec(spec) : null;
    const registry = Array.isArray(entry) ? entry[1] : undefined;
    if (m === null || (registry !== "" && registry !== undefined)) {
      problems.push(
        `${file}: packages の "${key}" が npm の <名前>@<バージョン> でない: ${JSON.stringify(entry)}`,
      );
      continue;
    }
    packages.push({ name: m[1] as string, version: m[2] as string, file });
  }
  return { packages, problems };
};

/** registry の答え: その名前のバージョンごとの公開の時刻 (ISO 8601)。 */
export type FetchTimes = (name: string) => Promise<Record<string, string>>;

/**
 * 載っているバージョンを、公開の時刻で判じる。`now` と `fetchTimes` を受けるのは試験のため。
 * 名前ごとに 1 度だけ聞く。
 */
export const judge = async ({
  packages,
  now,
  fetchTimes,
}: {
  packages: readonly LockedPackage[];
  now: Date;
  fetchTimes: FetchTimes;
}): Promise<{ ok: string[]; problems: string[] }> => {
  const limit = now.getTime() - MIN_AGE_HOURS * 3_600_000;
  const byName = new Map<string, LockedPackage[]>();
  for (const p of packages) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);

  const ok: string[] = [];
  const problems: string[] = [];
  for (const [name, locked] of [...byName].sort(([a], [b]) => a.localeCompare(b))) {
    let times: Record<string, string>;
    try {
      times = await fetchTimes(name);
    } catch (error) {
      problems.push(
        `${name}: registry に公開の時刻を聞けなかった (${(error as Error).message})。` +
          `分からないバージョンは通さない`,
      );
      continue;
    }
    const versions = [...new Set(locked.map((p) => p.version))].sort();
    for (const version of versions) {
      const files = [...new Set(locked.filter((p) => p.version === version).map((p) => p.file))];
      const where = `${files.length} 本の lock (${files.join(", ")})`;
      const published = times[version];
      const at = published === undefined ? Number.NaN : Date.parse(published);
      if (Number.isNaN(at)) {
        problems.push(`${name}@${version}: registry の time にこのバージョンが無い — ${where}`);
        continue;
      }
      const hours = Math.floor((now.getTime() - at) / 3_600_000);
      if (at > limit) {
        problems.push(
          `${name}@${version}: 公開 ${published}、まだ ${String(hours)} 時間 ` +
            `(${String(MIN_AGE_HOURS)} 時間に満たない) — ${where}`,
        );
      } else {
        ok.push(`${name}@${version}: 公開 ${published} (${String(hours)} 時間前)`);
      }
    }
  }
  return { ok, problems };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * registry から `time` を引く。届かない・5xx・429 は 3 度まで間を空けて聞き直す。
 * 404 などは聞き直さない (何度聞いても同じ)。
 */
export const registryTimes =
  (fetchImpl: typeof fetch = fetch, waitMs = 2_000): FetchTimes =>
  async (name) => {
    const url = `${REGISTRY}/${encodeURIComponent(name).replace(/^%40/, "@")}`;
    let last = "";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (attempt > 1) await sleep(waitMs * (attempt - 1));
      let res: Response;
      try {
        res = await fetchImpl(url, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(20_000),
        });
      } catch (error) {
        last = (error as Error).message;
        continue;
      }
      if (res.status >= 500 || res.status === 429) {
        last = `HTTP ${String(res.status)}`;
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${String(res.status)} (${url})`);
      const body = (await res.json()) as { time?: Record<string, string> };
      if (body.time === undefined) throw new Error(`答えに time が無い (${url})`);
      return body.time;
    }
    throw new Error(`3 度とも失敗: ${last} (${url})`);
  };

/** `windmill/f` の下の `*.lock` を、repo の根からの path で。 */
export const lockFiles = (root: string): string[] =>
  readdirSync(join(root, LOCK_ROOT), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".lock"))
    .map((e) => relative(root, join(e.parentPath, e.name)))
    .sort();

const main = async (): Promise<void> => {
  const root = process.cwd();
  const files = lockFiles(root);
  const packages: LockedPackage[] = [];
  const problems: string[] = [];
  for (const file of files) {
    const parsed = parseLock(file, readFileSync(join(root, file), "utf8"));
    packages.push(...parsed.packages);
    problems.push(...parsed.problems);
  }
  if (files.length === 0) problems.push(`${LOCK_ROOT} の下に lock が 1 本も無い (探す所が違う)`);

  const judged = await judge({ packages, now: new Date(), fetchTimes: registryTimes() });
  problems.push(...judged.problems);
  for (const line of judged.ok) console.log(`  ✓ ${line}`);

  if (problems.length > 0) {
    console.error(`\nWindmill の script の lock に、通せないバージョンがある:\n`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    console.error(
      `\n── ${String(problems.length)} 件。若いバージョンは lock を戻すか、${String(MIN_AGE_HOURS)} 時間が過ぎてから流し直す` +
        `（手順は docs の development の「lock を作り直したら、バージョンの公開の時刻を見る」）。` +
        `registry に聞けなかったバージョンは、registry が応えるようになってから流し直す。`,
    );
    process.exit(1);
  }
  console.log(
    `✓ lock-age: lock ${String(files.length)} 本・バージョン ${String(judged.ok.length)} 個、` +
      `どれも公開から ${String(MIN_AGE_HOURS)} 時間を過ぎている`,
  );
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
