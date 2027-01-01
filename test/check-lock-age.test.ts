/**
 * `scripts/check-lock-age.ts` —— Windmill の script の lock に、公開から 72 時間に満たないバージョンが
 * 無いかの検査 (CAPTURE-515)。registry は差し込みで、通信はしない。
 *
 * 「止める」と「通す」の両方を固める。片方だけだと、常に止める実装も常に通す実装も緑になる。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  type FetchTimes,
  judge,
  type LockedPackage,
  lockFiles,
  parseLock,
  registryTimes,
} from "../scripts/check-lock-age.js";
import { repoRoot } from "../scripts/env.js";

const NOW = new Date("2026-12-02T12:00:00.000Z");
/** NOW から h 時間前の ISO。 */
const ago = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const lockText = (packages: string) => `{
  "dependencies": {
    "windmill-client": "latest"
  }
}
//bun.lock
{
  "lockfileVersion": 2,
  "configVersion": 1,
  "workspaces": {
    "": {
      "dependencies": {
        "windmill-client": "latest",
      },
    },
  },
  "packages": {
${packages}
  }
}
`;

const pkg = (name: string, version: string, file = "a.script.lock"): LockedPackage => ({
  name,
  version,
  file,
});

const times =
  (table: Record<string, Record<string, string>>): FetchTimes =>
  async (name) => {
    const t = table[name];
    if (t === undefined) throw new Error(`no such package ${name}`);
    return t;
  };

describe("parseLock", () => {
  it("packages の <名前>@<バージョン> を、scope 付きも含めて取り出す", () => {
    const { packages, problems } = parseLock(
      "a.script.lock",
      lockText(`    "windmill-client": ["windmill-client@1.889.1", "", {}, "sha512-x"],
    "@scope/dep": ["@scope/dep@2.0.0-rc.1", "", {}, "sha512-y"],`),
    );
    expect(problems).toEqual([]);
    expect(packages).toEqual([pkg("windmill-client", "1.889.1"), pkg("@scope/dep", "2.0.0-rc.1")]);
  });

  it("repo の lock はみな読める (形が変われば、ここで先に気づく)", () => {
    const root = repoRoot();
    const files = lockFiles(root);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const { packages, problems } = parseLock(file, readFileSync(join(root, file), "utf8"));
      expect(problems, file).toEqual([]);
      expect(packages.length, file).toBeGreaterThan(0);
    }
  });

  it("//bun.lock の無い lock は、読めないとして止める", () => {
    expect(parseLock("a.script.lock", '{ "dependencies": {} }').problems).toEqual([
      expect.stringContaining('"//bun.lock" が無い'),
    ]);
  });

  it("JSON にならない bun.lock は止める", () => {
    expect(parseLock("a.script.lock", "{}\n//bun.lock\n{ packages: ").problems).toEqual([
      expect.stringContaining("bun.lock が読めない"),
    ]);
  });

  it("npm のバージョンでない依存 (git など) は、飛ばさずに止める", () => {
    const { packages, problems } = parseLock(
      "a.script.lock",
      lockText(`    "dep": ["dep@github:owner/dep#abc", {}, "owner-dep-abc"],
    "other": ["other@1.0.0", "https://example.invalid/other.tgz", {}, "sha512-z"],`),
    );
    expect(packages).toEqual([]);
    expect(problems).toEqual([
      expect.stringContaining('"dep" が npm の <名前>@<バージョン> でない'),
      expect.stringContaining('"other" が npm の <名前>@<バージョン> でない'),
    ]);
  });
});

describe("judge", () => {
  it("72 時間を過ぎたバージョンは通す", async () => {
    const result = await judge({
      packages: [pkg("windmill-client", "1.889.1")],
      now: NOW,
      fetchTimes: times({ "windmill-client": { "1.889.1": ago(85) } }),
    });
    expect(result.problems).toEqual([]);
    expect(result.ok).toEqual([expect.stringContaining("windmill-client@1.889.1")]);
  });

  it("72 時間に満たないバージョンは止める (どの lock に在るかも出す)", async () => {
    const result = await judge({
      packages: [
        pkg("windmill-client", "1.895.0", "a.script.lock"),
        pkg("windmill-client", "1.895.0", "b.script.lock"),
      ],
      now: NOW,
      fetchTimes: times({ "windmill-client": { "1.895.0": ago(5) } }),
    });
    expect(result.ok).toEqual([]);
    expect(result.problems).toEqual([
      expect.stringMatching(
        /^windmill-client@1\.895\.0: .*まだ 5 時間.*2 本の lock \(a\.script\.lock, b\.script\.lock\)/,
      ),
    ]);
  });

  it("境目: ちょうど 72 時間は通し、1 秒足りなければ止める", async () => {
    const result = await judge({
      packages: [pkg("a", "1.0.0"), pkg("b", "1.0.0")],
      now: NOW,
      fetchTimes: times({
        a: { "1.0.0": ago(72) },
        b: { "1.0.0": new Date(NOW.getTime() - 72 * 3_600_000 + 1_000).toISOString() },
      }),
    });
    expect(result.ok).toEqual([expect.stringContaining("a@1.0.0")]);
    expect(result.problems).toEqual([expect.stringContaining("b@1.0.0")]);
  });

  it("registry が知らないバージョンは止める", async () => {
    const result = await judge({
      packages: [pkg("a", "9.9.9")],
      now: NOW,
      fetchTimes: times({ a: { "1.0.0": ago(500) } }),
    });
    expect(result.problems).toEqual([expect.stringContaining("time にこのバージョンが無い")]);
  });

  it("registry に聞けなければ止める (分からないバージョンを通さない)", async () => {
    const result = await judge({
      packages: [pkg("a", "1.0.0")],
      now: NOW,
      fetchTimes: async () => {
        throw new Error("fetch failed");
      },
    });
    expect(result.ok).toEqual([]);
    expect(result.problems).toEqual([
      expect.stringContaining("registry に公開の時刻を聞けなかった"),
    ]);
  });

  it("名前ごとに 1 度だけ聞く", async () => {
    const fetchTimes = vi.fn(times({ a: { "1.0.0": ago(100), "1.1.0": ago(90) } }));
    await judge({
      packages: [
        pkg("a", "1.0.0", "x.lock"),
        pkg("a", "1.1.0", "y.lock"),
        pkg("a", "1.0.0", "z.lock"),
      ],
      now: NOW,
      fetchTimes,
    });
    expect(fetchTimes).toHaveBeenCalledTimes(1);
  });
});

describe("registryTimes", () => {
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("scope 付きの名前は / だけを %2F にして聞き、time を返す", async () => {
    const fetchImpl = vi.fn(async () => json({ time: { "1.0.0": ago(100) } }));
    const got = await registryTimes(fetchImpl as unknown as typeof fetch, 0)("@scope/dep");
    expect(got).toEqual({ "1.0.0": ago(100) });
    expect(fetchImpl).toHaveBeenCalledWith(
      "https://registry.npmjs.org/@scope%2Fdep",
      expect.anything(),
    );
  });

  it("届かない・5xx は 3 度まで聞き直し、3 度とも駄目なら投げる", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({}, 502));
    await expect(registryTimes(fetchImpl as unknown as typeof fetch, 0)("a")).rejects.toThrow(
      /3 度とも失敗: HTTP 502/,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("聞き直して答えが来れば、それを使う", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({}, 503))
      .mockResolvedValueOnce(json({ time: { "1.0.0": ago(100) } }));
    await expect(registryTimes(fetchImpl as unknown as typeof fetch, 0)("a")).resolves.toEqual({
      "1.0.0": ago(100),
    });
  });

  it("404 は聞き直さずに投げる", async () => {
    const fetchImpl = vi.fn(async () => json({ error: "Not found" }, 404));
    await expect(registryTimes(fetchImpl as unknown as typeof fetch, 0)("a")).rejects.toThrow(
      /HTTP 404/,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
