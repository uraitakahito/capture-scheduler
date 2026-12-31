/**
 * `scripts/env.ts` の、環境変数を読む関数の試験。
 *
 * **TypeScript 化で初めて書けるようになったもの。** `.mjs` だった頃は
 * 型が無く、vitest から import しても補完も検査も効かなかったので、
 * scripts に対する単体試験は 1 本も無かった (host 側の道具は「動かして
 * 確かめる」しかなかった)。
 *
 * ここで試すのは **空文字の扱い**に絞る。この repo が `??` ではなく
 * `optional` を使う理由そのもので、間違えると「`.env` に `NAME=` と
 * 書いた人が、名前の出ないエラーを遠くで踏む」という形で壊れる。
 * dist ではなくソース (`../scripts/env.js`) を import しているのは、
 * 試験が build に依存すると「ソースが悪いのか古い dist を見ているのか」
 * が分からなくなるため。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CRAWL_FLOW_PATH,
  ledgerApiUrl,
  HOST_TS_COMPILE,
  ledgerEnv,
  ledgerListen,
  optional,
  parseWorkerGateway,
  parseWorkerNetwork,
  repoRoot,
  required,
} from "../scripts/env.js";

const KEY = "CAPTURE_SCHEDULER_TEST_ONLY";

describe("optional", () => {
  beforeEach(() => {
    delete process.env[KEY];
  });
  afterEach(() => {
    delete process.env[KEY];
  });

  it("未設定なら既定値を返す", () => {
    expect(optional(KEY, "fallback")).toBe("fallback");
  });

  it("値があればそれを返す", () => {
    process.env[KEY] = "value";
    expect(optional(KEY, "fallback")).toBe("value");
  });

  it("空文字は「無い」と同じに扱う —— `??` との違いはここ", () => {
    process.env[KEY] = "";
    expect(optional(KEY, "fallback")).toBe("fallback");
  });
});

describe("required", () => {
  beforeEach(() => {
    delete process.env[KEY];
  });
  afterEach(() => {
    delete process.env[KEY];
  });

  it("未設定なら名前を含めて投げる", () => {
    expect(() => required(KEY)).toThrow(KEY);
  });

  it("空文字でも投げる（既定値を潰したまま先へ進ませない）", () => {
    process.env[KEY] = "";
    expect(() => required(KEY)).toThrow(KEY);
  });

  it("hint を渡すとメッセージに載る", () => {
    expect(() => required(KEY, "setup.sh を走らせること")).toThrow("setup.sh を走らせること");
  });

  it("値があればそれを返す", () => {
    process.env[KEY] = "value";
    expect(required(KEY)).toBe("value");
  });
});

describe("repoRoot", () => {
  it("cwd を返す —— dist 経由で動いても根を見失わないため", () => {
    expect(repoRoot()).toBe(process.cwd());
  });
});

/**
 * capture-ledger に渡す値。**docs に書き写していた値を、道具が出すようにしたもの。**
 * 書き写しは 2 度古くなった —— webhook の URL の flow の名前 (`…/f/waggle/crawl`) と、
 * コンテナから見た host の IP (`192.168.64.1`)。
 */
describe("CRAWL_FLOW_PATH", () => {
  it("flow の実体が windmill/ の下に在る（名前を変えたら webhook の URL が古くなる）", () => {
    expect(existsSync(join(repoRoot(), "windmill", `${CRAWL_FLOW_PATH}.flow`, "flow.yaml"))).toBe(
      true,
    );
  });
});

/**
 * capture-ledger に渡す行 (`connect` が向こうの `.env.local` に写す)。以前は webhook の 2 行だけで、
 * 残り (待ち受けと当時の issuer) を書き漏らした API で 2 度止まった (2026-09-19・20)。ts-compile の宛先は
 * 2026-11-05 に、人が書き足すまで API が起動で止まった。
 */
const LISTEN = { host: "127.0.0.1,192.168.67.1", allowFrom: "192.168.67.0/24" };

describe("ledgerEnv", () => {
  it("capture-ledger の変数名で、webhook の URL・token・待ち受け・受ける範囲・ts-compile の宛先を返す", () => {
    expect(
      ledgerEnv({
        windmillUrl: "http://127.0.0.1:8000",
        workspace: "crawler",
        token: "tok",
        listen: { host: "127.0.0.1,192.168.67.1", allowFrom: "192.168.67.0/24" },
      }),
    ).toEqual([
      "CAPTURE_LEDGER_CRAWL_WEBHOOK_URL=http://127.0.0.1:8000/api/w/crawler/jobs/run/f/f/waggle/crawl_level",
      "CAPTURE_LEDGER_CRAWL_WEBHOOK_TOKEN=tok",
      "CAPTURE_LEDGER_API_HOST=127.0.0.1,192.168.67.1",
      "CAPTURE_LEDGER_API_ALLOW_FROM=192.168.67.0/24",
      "CAPTURE_LEDGER_TS_COMPILE_URL=http://127.0.0.1:28080",
    ]);
  });

  // iss は capture-ledger の idp:bootstrap が .env.local に書く (Floci のプールの ID が入る)。
  // こちらの引き渡しが古い iss を持つと、connect がそれで上書きしてしまう。
  it("JWT の名乗りの行 (CAPTURE_LEDGER_OIDC_*) は渡さない", () => {
    const lines = ledgerEnv({
      windmillUrl: "http://127.0.0.1:8000",
      workspace: "crawler",
      token: "tok",
      listen: LISTEN,
    });
    expect(lines.filter((line) => line.startsWith("CAPTURE_LEDGER_OIDC_"))).toEqual([]);
  });

  it("ts-compile の宛先は、doctor が host から叩く宛先と同じ値", () => {
    const lines = ledgerEnv({
      windmillUrl: "http://127.0.0.1:8000",
      workspace: "crawler",
      token: "tok",
      listen: LISTEN,
    });
    expect(lines).toContain(`CAPTURE_LEDGER_TS_COMPILE_URL=${HOST_TS_COMPILE}`);
  });
});

/**
 * 2026-11-23 のこの Mac の `container inspect windmill-worker.capture-scheduler` の出力から、
 * `status.networks` と識別に要る所だけを残した物（MAC・IPv6 は例の値に替えた）。gateway は、
 * ネットワークの記録（`container network inspect default` は 192.168.65.1 と言っていた）でなく、
 * worker に実際に配られていた 192.168.64.1。
 */
const INSPECT_WORKER = readFileSync(
  join(repoRoot(), "test/fixtures/container-inspect-worker.json"),
  "utf8",
);

describe("parseWorkerGateway", () => {
  it("worker が実際に持つ gateway を取り出す（実際の出力で）", () => {
    expect(parseWorkerGateway(INSPECT_WORKER)).toBe("192.168.64.1");
  });

  it("ネットワーク default に付いた行を選ぶ（先頭が別のネットワークでも）", () => {
    const json = JSON.stringify([
      {
        status: {
          networks: [
            { network: "probe", ipv4Gateway: "192.168.66.1" },
            { network: "default", ipv4Gateway: "192.168.64.1" },
          ],
        },
      },
    ]);
    expect(parseWorkerGateway(json)).toBe("192.168.64.1");
  });

  it("default に付いた行が無ければ、先頭の行", () => {
    const json = JSON.stringify([
      { status: { networks: [{ network: "probe", ipv4Gateway: "192.168.66.1" }] } },
    ]);
    expect(parseWorkerGateway(json)).toBe("192.168.66.1");
  });

  it("止まった worker（実物の形 networks: [] と state: stopped）なら、決め打ちでなく compose を起こす手を言う", () => {
    const json = '[{"status":{"networks":[],"state":"stopped"}}]';
    expect(() => parseWorkerGateway(json)).toThrow(/state=stopped.*container-compose up -d/);
    expect(() => parseWorkerGateway(json)).not.toThrow(/CAPTURE_LEDGER_API_URL/);
  });

  it.each([
    ["空の配列", "[]"],
    ["networks が無い", '[{"status":{"state":"running"}}]'],
    ["networks が空", '[{"status":{"networks":[]}}]'],
    ["IPv4 でない", '[{"status":{"networks":[{"network":"default","ipv4Gateway":"fd89::1"}]}}]'],
    ["JSON でない", "container: command not found"],
  ])(
    "読めなければ、決め打ちへ落とさず CAPTURE_LEDGER_API_URL を名指しして投げる（%s）",
    (_, json) => {
      expect(() => parseWorkerGateway(json)).toThrow(/CAPTURE_LEDGER_API_URL/);
    },
  );
});

describe("ledgerApiUrl", () => {
  const KEY_API_URL = "CAPTURE_LEDGER_API_URL";
  const saved = process.env[KEY_API_URL];
  beforeEach(() => {
    delete process.env[KEY_API_URL];
  });
  afterEach(() => {
    if (saved === undefined) delete process.env[KEY_API_URL];
    else process.env[KEY_API_URL] = saved;
  });

  it("書いてあれば、それを使う（worker は訊かない）", () => {
    process.env[KEY_API_URL] = "http://10.0.0.1:7070";
    const inspect = vi.fn(() => INSPECT_WORKER);
    expect(ledgerApiUrl(inspect)).toBe("http://10.0.0.1:7070");
    expect(inspect).not.toHaveBeenCalled();
  });

  it("書いていなければ、worker が実際に持つ gateway から組む", () => {
    expect(ledgerApiUrl(() => INSPECT_WORKER)).toBe("http://192.168.64.1:7070");
  });

  it("worker を訊けなければ、compose を起こす手と CAPTURE_LEDGER_API_URL を名指しして投げる", () => {
    const inspect = () => {
      throw new Error("spawnSync container ENOENT");
    };
    expect(() => ledgerApiUrl(inspect)).toThrow(
      /ENOENT.*container-compose up -d.*CAPTURE_LEDGER_API_URL/,
    );
  });
});

describe("parseWorkerNetwork", () => {
  it("worker の番地と長さから、そのネットワークを組む（実際の出力で）", () => {
    expect(parseWorkerNetwork(INSPECT_WORKER)).toBe("192.168.64.0/24");
  });

  it.each([
    ["192.168.67.32/24", "192.168.67.0/24"],
    ["192.168.67.32/22", "192.168.64.0/22"],
    ["10.1.2.3/16", "10.1.0.0/16"],
    ["10.1.2.3/32", "10.1.2.3/32"],
    ["200.1.2.3/1", "128.0.0.0/1"],
  ])("長さを決め打ちしない（%s → %s）", (address, network) => {
    const json = JSON.stringify([
      { status: { networks: [{ network: "default", ipv4Gateway: "x", ipv4Address: address }] } },
    ]);
    expect(parseWorkerNetwork(json)).toBe(network);
  });

  it.each([
    ["長さが無い", "192.168.67.32"],
    ["IPv6", "fde1::1/64"],
    ["番地が 255 を越える", "192.168.300.1/24"],
    ["長さが 32 を越える", "192.168.67.32/40"],
  ])("読めなければ、上書きの 2 つの変数を名指しして投げる（%s）", (_, address) => {
    const json = JSON.stringify([
      { status: { networks: [{ network: "default", ipv4Address: address }] } },
    ]);
    expect(() => parseWorkerNetwork(json)).toThrow(
      /CAPTURE_LEDGER_API_URL と CAPTURE_LEDGER_API_ALLOW_FROM/,
    );
  });
});

/**
 * capture-ledger の API をどこで待たせ、誰の接続を受けさせるか（CAPTURE-614）。0.0.0.0 にせず、
 * 127.0.0.1 と worker の gateway だけで待たせる。範囲は worker のネットワーク。
 */
describe("ledgerListen", () => {
  const KEYS = ["CAPTURE_LEDGER_API_URL", "CAPTURE_LEDGER_API_ALLOW_FROM"] as const;
  const saved = KEYS.map((key) => process.env[key]);
  beforeEach(() => {
    for (const key of KEYS) delete process.env[key];
  });
  afterEach(() => {
    KEYS.forEach((key, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  });

  it("書いていなければ、worker の 1 度の inspect から gateway と番地を読んで組む", () => {
    const inspect = vi.fn(() => INSPECT_WORKER);
    expect(ledgerListen(inspect)).toEqual({
      host: "127.0.0.1,192.168.64.1",
      allowFrom: "192.168.64.0/24",
    });
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it("0.0.0.0 は返さない", () => {
    expect(ledgerListen(() => INSPECT_WORKER).host).not.toMatch(/0\.0\.0\.0/);
  });

  it("宛先を上書きしていれば、その host と範囲の上書きを使う（worker は訊かない）", () => {
    process.env["CAPTURE_LEDGER_API_URL"] = "http://10.0.0.1:7070";
    process.env["CAPTURE_LEDGER_API_ALLOW_FROM"] = "10.0.0.0/24";
    const inspect = vi.fn(() => INSPECT_WORKER);
    expect(ledgerListen(inspect)).toEqual({ host: "127.0.0.1,10.0.0.1", allowFrom: "10.0.0.0/24" });
    expect(inspect).not.toHaveBeenCalled();
  });

  it("上書きの host が番地でなければ、黙って 0.0.0.0 に落とさず止める", () => {
    process.env["CAPTURE_LEDGER_API_URL"] = "http://host.containers.internal:7070";
    process.env["CAPTURE_LEDGER_API_ALLOW_FROM"] = "10.0.0.0/24";
    expect(() => ledgerListen(() => INSPECT_WORKER)).toThrow(/IPv4 の番地でありません/);
  });

  it("宛先だけを上書きして範囲が無ければ、inspect に戻らず CAPTURE_LEDGER_API_ALLOW_FROM を名指して止める", () => {
    process.env["CAPTURE_LEDGER_API_URL"] = "http://10.0.0.1:7070";
    const inspect = vi.fn(() => INSPECT_WORKER);
    expect(() => ledgerListen(inspect)).toThrow(/CAPTURE_LEDGER_API_ALLOW_FROM/);
    expect(inspect).not.toHaveBeenCalled();
  });

  it("worker を訊けなければ、compose を起こす手と上書きの 2 つの変数を名指しして投げる", () => {
    const inspect = () => {
      throw new Error("spawnSync container ENOENT");
    };
    expect(() => ledgerListen(inspect)).toThrow(
      /ENOENT.*container-compose up -d.*CAPTURE_LEDGER_API_URL と CAPTURE_LEDGER_API_ALLOW_FROM/,
    );
  });
});
