import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

import {
  FIXTURES,
  ledger,
  LEDGER_DIR,
  mintToken,
  requestCounts,
  resetFixtures,
} from "./helpers/stack.js";
import {
  membersContaining,
  readWacz,
  settingsOf,
  textOf,
  type WaczMembers,
} from "./helpers/wacz.js";

/**
 * **中身をアーカイブに残さない capture scripts (`archive: "digest"`) が、capture-ledger → flow → crawl_host →
 * BrowserHive と運ばれ、アーカイブには別名と指紋だけが残る。後から出した原本と乱数で、その指紋が合う**（CAPTURE-74）。
 *
 * 単体で見えるのは「crawl_host が要求に載せる形」までで、変換した JS が capture-ledger に預けられ、BrowserHive が
 * 指紋に入れたバイト列と同じ物が `disclose` で出てくるかは、本物を通さないと言えない。
 *
 * 1 本のクロールに 3 つを載せる: 隠す 2 つ (読み込みの後・遷移の前) と、隠さない 1 つ (対照)。どれも、コードと名前に
 * 毎回無作為の印を持つ。印は通信に出さない —— 出せば WARC に残り、隠した事を見分けられない。走った証は、
 * 印と関わらない字 (`?ran=after` など) を web-fixtures に送って採る。
 *
 * **要る一式:** BrowserHive v35.1.0 以上・capture-ledger v0.130.0 以上と、それに合う Windmill の script と flow
 * (この repo の v0.46.0 以上)。`disclose` は capture-ledger の CLI を {@link LEDGER_DIR} で打つ (DB に直に繋ぐ)。
 */

interface Probe {
  /** コードの中の印と、名前の中の印。どちらも 16 進で、どの符号化でも同じ字のまま残る。 */
  mark: string;
  name: string;
  ran: string;
  phase: "behavior" | "preload";
  archive: "digest" | "source";
}

interface CrawlScriptRow {
  id: string;
  alias: string | null;
  archive: string;
}

interface Disclosed {
  alias: string;
  id: string;
  nonce: string;
  digest: string;
  /** コードだけから作った SHA-256（16 進だけ）。flow が BrowserHive に送る `sha256` と同じ値。 */
  jsSha256: string;
}

const probe = (
  ran: string,
  phase: Probe["phase"],
  archive: Probe["archive"],
): Probe & { inline: object } => {
  const mark = randomBytes(8).toString("hex");
  const name = `probe-${randomBytes(6).toString("hex")}`;
  const source = `(() => {\n  const mark: string = "${mark}";\n  void fetch("/plain-html?ran=${ran}&len=" + String(mark.length));\n})();\n`;
  // 残す物は `archive` を省く。capture-ledger が受けるのは "digest" だけ
  const inline = { name, phase, source, ...(archive === "digest" && { archive }) };
  return { mark, name, ran, phase, archive, inline };
};

/** member を JSON Lines として読む。無ければ空。 */
const linesOf = (members: WaczMembers, name: string): Record<string, unknown>[] => {
  const bytes = members.get(name);
  if (bytes === undefined) return [];
  return textOf(name, bytes)
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
};

let api: ReturnType<typeof ledger>;

beforeAll(async () => {
  api = ledger(await mintToken());
});

describe("中身をアーカイブに残さない capture scripts", () => {
  it("アーカイブには別名と指紋だけが残り、後から出した原本と乱数で指紋が合う。隠さない 1 本は同じ探し方で見つかる", async () => {
    await resetFixtures();
    const seed = `${FIXTURES}/plain-html`;
    const after = probe("after", "behavior", "digest");
    const before = probe("before", "preload", "digest");
    const shown = probe("shown", "behavior", "source");

    const crawlId = await api.start({
      seeds: [seed],
      maxDepth: 0,
      scripts: [after, before, shown].map(({ inline }) => ({ inline })),
    });
    const got = await api.finished(crawlId);
    expect(got["state"], String(got["error"])).toBe("succeeded");

    // ① 証人: 3 つともページの中で走った。走っていなければ、下の「無い」は何も言っていない
    const counts = await requestCounts();
    for (const { ran, mark } of [after, before, shown]) {
      expect(
        counts[`/plain-html?ran=${ran}&len=${String(mark.length)}`] ?? 0,
        `${ran} が走っていない`,
      ).toBeGreaterThan(0);
    }

    // ② capture-ledger の行: 元の名前と別名の対が在り、乱数は答えのどこにも無い
    const rows = got["scripts"] as CrawlScriptRow[];
    const aliasOf = ({ name }: Probe): string => {
      const row = rows.find((r) => r.id === `inline-${name}`);
      expect(row, `クロールの行に inline-${name} が無い`).toBeDefined();
      return String(row?.alias);
    };
    const hidden = [after, before].map((p) => ({ ...p, alias: aliasOf(p) }));
    expect(hidden.map(({ alias }) => alias).sort()).toEqual(["hidden-1", "hidden-2"]);
    const shownRow = rows.find((r) => r.id === `inline-${shown.name}`);
    expect(shownRow, `クロールの行に inline-${shown.name} が無い`).toBeDefined();
    expect(shownRow?.alias ?? null).toBeNull();

    // ③ WACZ: 隠した 2 つは別名と指紋だけ。印も名前も、全 member のどこにも無い
    const archive = await api.archiveOf(seed, String(got["startedAt"]));
    const members = await readWacz(await api.signedUrl(archive.id));
    const lines = {
      behavior: linesOf(members, "behaviors/custom.jsonl"),
      preload: linesOf(members, "preload/scripts.jsonl"),
    };
    const digests = new Map<string, string>();
    for (const { alias, phase, mark, name } of hidden) {
      const line = lines[phase].find((l) => l["id"] === alias);
      expect(line, `${phase} の行に ${alias} が無い`).toBeDefined();
      expect(Object.keys(line ?? {}).sort()).toEqual(["digest", "id", "profile"]);
      digests.set(alias, String(line?.["digest"]));
      expect(membersContaining(members, mark), "コードの印が WACZ に残っている").toEqual([]);
      expect(membersContaining(members, name), "元の名前が WACZ に残っている").toEqual([]);
    }
    const settings = settingsOf(members) as Record<
      "behaviors" | "preload",
      { id: string; archive: string }[]
    >;
    const declared = [...settings.behaviors, ...settings.preload];
    for (const { alias } of hidden) {
      expect(declared.find((d) => d.id === alias)?.archive).toBe("digest");
    }

    // 対照: 隠さない 1 本は、同じ探し方で、コードも名前も見つかる
    expect(membersContaining(members, shown.mark)).toContain("behaviors/custom.jsonl");
    expect(membersContaining(members, shown.name)).toContain("behaviors/custom.jsonl");
    // 圧縮した WARC も解いて探せている。走った証の要求は、必ず WARC に残る
    expect(membersContaining(members, "ran=shown")).toContainEqual(
      expect.stringMatching(/\.warc\.gz$/),
    );

    // ④ 後から示す: capture-ledger が出した原本と乱数だけで、アーカイブの指紋を作り直せる
    const parent = await mkdtemp(join(tmpdir(), "hidden-scripts-e2e-"));
    try {
      const out = join(parent, "disclosed");
      execFileSync(
        "pnpm",
        [
          ...["run", "--silent", "capture-scripts", "disclose"],
          ...["--crawl", crawlId, "--out", out, "--by", "capture-scheduler の e2e"],
        ],
        { cwd: LEDGER_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
      );
      const disclosed = (await readFile(join(out, "hidden-scripts.jsonl"), "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as Disclosed);
      expect(disclosed.map(({ alias }) => alias).sort()).toEqual(["hidden-1", "hidden-2"]);

      for (const { alias, name, mark } of hidden) {
        const row = disclosed.find((d) => d.alias === alias);
        expect(row?.id).toBe(`inline-${name}`);
        const nonce = String(row?.nonce);
        const code = await readFile(join(out, `${alias}.js`));
        expect(code.toString("utf8"), "出した原本に、頼んだコードの印が無い").toContain(mark);
        const made = createHash("sha256").update(nonce, "ascii").update(code).digest("hex");
        expect(`sha256:${made}`, `${alias} の指紋が合わない`).toBe(digests.get(alias));

        // 乱数は、受け取った人に推し量りを確かめさせる物。アーカイブにも API の答えにも無い
        expect(membersContaining(members, nonce), "乱数が WACZ に残っている").toEqual([]);
        expect(JSON.stringify(got), "capture-ledger の答えに乱数が在る").not.toContain(nonce);
        // コードだけの hash が在ると、乱数を持たない人もコードの推し量りを確かめられる
        const plain = String(row?.jsSha256);
        expect(plain).toBe(createHash("sha256").update(code).digest("hex"));
        expect(
          membersContaining(members, plain),
          "コードだけから作った SHA-256 が WACZ に残っている",
        ).toEqual([]);
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });
});
