import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  main,
  mergeHidden,
  readAnswer,
  type CrawlScript,
  type HiddenScript,
} from "../windmill/f/waggle/compile_scripts.js";

/**
 * 変換の段。**flow の中で唯一、外の service を呼ぶ段。**
 *
 * 偽の変換サービスを node:http で立て、答えごとにこの段がどう振る舞うかを見る。
 * 本物の型検査は ts-compile-service の試験に在り、ここで見るのは「答えの読み方」だけ ——
 * 200 は通す、422 は診断ごと投げる、答えなければ投げる。
 */

/** 偽の変換サービス。次に返す答えを 1 つ持つ。 */
let nextAnswer: { status: number; errorType?: string; body: unknown } = { status: 200, body: {} };
let received: unknown = undefined;
let server: Server;
let base = "";

const VARS: Record<string, string> = {};
vi.mock("windmill-client", () => ({
  getVariable: (path: string) => Promise.resolve(VARS[path]),
}));

const script = (id: string, source: string): CrawlScript => ({
  id,
  version: 1,
  phase: "behavior",
  source,
  sha256: "0".repeat(64),
  options: {},
});

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(nextAnswer.status, {
        "content-type": "application/json",
        ...(nextAnswer.errorType === undefined ? {} : { "x-amzn-errortype": nextAnswer.errorType }),
      });
      res.end(JSON.stringify(nextAnswer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  VARS["u/admin/ts_compile_url"] = base;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("compile_scripts", () => {
  it("200 なら、変換サービスの答えをそのまま次の段に渡す", async () => {
    const compiled = {
      typescript: "6.0.3",
      hostTypes: "v0.2.0",
      cached: false,
      scripts: [script("autoscroll", "js")],
    };
    nextAnswer = { status: 200, body: compiled };
    const out = await main([script("autoscroll", "ts")], { query: "個人情報" });
    expect(out).toEqual(compiled);
    // 送ったのは登録済みの capture scripts そのものと、変数の名前だけ。値は送らない
    expect(received).toEqual({
      scripts: [script("autoscroll", "ts")],
      variableNames: ["query"],
    });
  });

  it("省いた variables は null で届き、名前の無い要求になる", async () => {
    nextAnswer = { status: 200, body: {} };
    await main([script("autoscroll", "ts")], null);
    expect(received).toEqual({ scripts: [script("autoscroll", "ts")], variableNames: [] });
  });

  it("必須の変数が足りない 422 は、足りない名前を文の頭で言う", () => {
    expect(() =>
      readAnswer(422, "CompileFailed", {
        missingVariables: ["query"],
        diagnostics: [
          {
            file: "s.ts",
            line: 20,
            col: 7,
            code: "BH0001",
            message: "必須の変数 query が渡されていない",
          },
        ],
      }),
    ).toThrow(/^compile 422 CompileFailed: 足りない変数 query。型の誤り 1 件。.*BH0001/);
  });

  it("422 (型エラー) は診断ごと投げる —— flow は failure_module へ落ちる", async () => {
    nextAnswer = {
      status: 422,
      errorType: "CompileFailed",
      body: {
        typescript: "6.0.3",
        message: "1 件の型エラー",
        diagnostics: [
          { file: "bad.ts", line: 3, col: 9, code: "TS2322", message: "Type 'string'…" },
        ],
      },
    };
    await expect(main([script("bad", "ts")], null)).rejects.toThrow(
      /compile 422 CompileFailed: .*TS2322/,
    );
  });

  it("409 (hash 違い) と 400 (形の違反) も投げる", () => {
    expect(() =>
      readAnswer(409, "SourceHashMismatch", {
        message: "x: sha256 が capture-ledger の約束と違う",
      }),
    ).toThrow(/compile 409 SourceHashMismatch/);
    expect(() =>
      readAnswer(400, "ValidationException", {
        fieldList: [{ path: "/scripts/0/id", message: "…" }],
      }),
    ).toThrow(/compile 400 ValidationException: .*\/scripts\/0\/id/);
  });

  it("診断が多くても、文は件数と最初の 5 件だけ —— capture-ledger の reason（2,000 字）に収まる", () => {
    // 束ねた JS をそのまま貼ると、診断は数百件になる（async.js で 708 件）。全部を JSON で載せると
    // 9 万字になり、capture-ledger の /failed が 400 で断って、クロールが running のまま残る
    const diagnostics = Array.from({ length: 708 }, (_, i) => ({
      file: "inline-big.ts",
      line: i + 1,
      col: 12,
      code: "TS2304",
      message: "Cannot find name 'exports'.",
    }));
    let message = "";
    try {
      readAnswer(422, "CompileFailed", { message: "708 件の型エラー", diagnostics });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/^compile 422 CompileFailed: 型の誤り 708 件。最初の 5 件: /);
    expect(message).toContain("inline-big.ts:1:12 TS2304 Cannot find name 'exports'.");
    expect(message).toContain("inline-big.ts:5:12");
    expect(message, "6 件目は載せない").not.toContain("inline-big.ts:6:12");
    expect(message.length).toBeLessThanOrEqual(2000);
  });

  /**
   * 中身を archive に残さない capture scripts (CAPTURE-74)。別の入力で届き、変換の前に 1 本の並びに戻る。
   * 変換サービスは契約に無い欄を断らずに捨てるので、送る前に外し、答えに付け直す。
   */
  describe("中身を隠す capture scripts", () => {
    const NONCE = "5f".repeat(32);
    const hiddenScript = (id: string, position: number, over: object = {}): HiddenScript => ({
      ...script(id, `ts-${id}`),
      position,
      alias: `hidden-${String(position)}`,
      nonce: NONCE,
      ...over,
    });
    /** 送られた本を、JS にして同じ並びで返す。 */
    const compiledOf = (...ids: string[]) => ({
      typescript: "6.0.3",
      hostTypes: "v0.2.0",
      cached: false,
      scripts: ids.map((id) => script(id, `js-${id}`)),
    });

    it("位置のとおりに並べて送り、別名と nonce は送らない", async () => {
      nextAnswer = { status: 200, body: compiledOf("secret-a", "open", "secret-b") };
      await main([script("open", "ts-open")], null, [
        hiddenScript("secret-b", 2),
        hiddenScript("secret-a", 0),
      ]);
      expect(received).toEqual({
        scripts: [
          script("secret-a", "ts-secret-a"),
          script("open", "ts-open"),
          script("secret-b", "ts-secret-b"),
        ],
        variableNames: [],
      });
      expect(JSON.stringify(received)).not.toContain(NONCE);
    });

    it("答えの同じ位置の本にだけ、別名と nonce を付け直す", async () => {
      nextAnswer = { status: 200, body: compiledOf("open", "secret") };
      const out = await main([script("open", "ts-open")], null, [hiddenScript("secret", 1)]);
      expect(out.scripts).toEqual([
        script("open", "js-open"),
        { ...script("secret", "js-secret"), hidden: { alias: "hidden-1", nonce: NONCE } },
      ]);
    });

    it("答えの並びが送った物と違えば投げる —— 付け損ねた本は中身のまま archive に残る", async () => {
      for (const ids of [["secret", "open"], ["open"]]) {
        nextAnswer = { status: 200, body: compiledOf(...ids) };
        await expect(
          main([script("open", "ts-open")], null, [hiddenScript("secret", 1)]),
        ).rejects.toThrow(/並びが、送った capture scripts と違う/);
      }
    });

    it.each([
      ["並びの外", [hiddenScript("a", 2)]],
      ["負", [hiddenScript("a", -1)]],
      ["2 本が同じ位置", [hiddenScript("a", 0), hiddenScript("b", 0)]],
    ])("位置が合わなければ投げる（%s）", (_name, hidden) => {
      expect(() => mergeHidden([script("open", "ts")], hidden)).toThrow(/位置が合わない/);
    });

    it("別名か nonce が無ければ投げ、文に nonce を出さない", () => {
      expect(() => mergeHidden([], [hiddenScript("a", 0, { nonce: undefined })])).toThrow(
        /別名か nonce が無い/,
      );
      let message = "";
      try {
        mergeHidden([], [hiddenScript("a", 0, { alias: undefined })]);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toMatch(/別名か nonce が無い/);
      expect(message).not.toContain(NONCE);
    });

    it("設定を持つ本は断る —— 別名では引けず、黙って既定の値で動く", () => {
      expect(() => mergeHidden([], [hiddenScript("a", 0, { options: { max: 3 } })])).toThrow(
        /設定 \(options\) を持てない: a/,
      );
    });
  });

  it("変換サービスが居なければ投げる (黙って TS を先へ渡さない)", async () => {
    VARS["u/admin/ts_compile_url"] = "http://127.0.0.1:1";
    try {
      await expect(main([script("autoscroll", "ts")], null)).rejects.toThrow();
    } finally {
      VARS["u/admin/ts_compile_url"] = base;
    }
  });
});
