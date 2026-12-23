import { afterEach, describe, expect, it, vi } from "vitest";
import { LEDGER_CLIENT_VAR, answeringToken } from "./helpers/ledger-token.js";
import { main, type CompiledScript } from "../windmill/f/waggle/deposit_scripts.js";

/**
 * 中身を隠す capture scripts の原本を、取り込みの前に capture-ledger に預ける段 (CAPTURE-74)。
 *
 * 受けたと返らなければ投げる —— 後の `hosts` の段が始まらず、「指紋の在る WACZ は在るのに原本が無い」が残らない。
 */
const VARS: Record<string, string> = {
  "u/admin/waggle_api_url": "http://capture-ledger:7070",
  "u/admin/ledger_client": LEDGER_CLIENT_VAR,
};
vi.mock("windmill-client", () => ({
  getVariable: (path: string) => Promise.resolve(VARS[path]),
}));

const NONCE = "5f".repeat(32);
const hidden = (n: number): CompiledScript => ({
  source: `js-${String(n)}`,
  sha256: String(n).repeat(64),
  hidden: { alias: `hidden-${String(n)}`, nonce: NONCE },
});
const open: CompiledScript = { source: "js-open", sha256: "a".repeat(64) };

const answering = (statuses: number[]) => {
  const seen: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal(
    "fetch",
    answeringToken((url, init) => {
      const status = statuses[seen.length] ?? 200;
      seen.push({ url: String(url), init });
      return Promise.resolve({
        ok: status < 300,
        status,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve('{"error":"why"}'),
      } as Response);
    }),
  );
  return seen;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("deposit_scripts", () => {
  it("隠す本だけを 1 本ずつ預け、別名・sha256・JS を送る。nonce は送らず log にも出さない", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const seen = answering([]);
    expect(await main("c-1", [hidden(1), open, hidden(2)])).toEqual(["hidden-1", "hidden-2"]);
    expect(seen.map(({ url, init }) => [url, init.method, JSON.parse(String(init.body))])).toEqual(
      [1, 2].map((n) => [
        "http://capture-ledger:7070/api/crawls/c-1/hidden-scripts",
        "POST",
        { alias: `hidden-${String(n)}`, sha256: String(n).repeat(64), source: `js-${String(n)}` },
      ]),
    );
    expect(new Headers(seen[0]?.init.headers).get("authorization")).toBe("Bearer tok");
    expect(JSON.stringify(log.mock.calls)).not.toContain(NONCE);
  });

  it("隠す本が無ければ何も呼ばない —— エンドポイントを持たない古い capture-ledger でも、今までどおり回る", async () => {
    const seen = answering([]);
    expect(await main("c-1", [open])).toEqual([]);
    expect(await main("c-1", [])).toEqual([]);
    expect(seen).toEqual([]);
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("受けたと返らなければ投げ、残りも送らない。文に別名と理由を言い、中身は出さない", async () => {
    const seen = answering([409]);
    await expect(main("c-1", [hidden(1), hidden(2)])).rejects.toThrow(
      /hidden-scripts \(hidden-1\) → 409 \{"error":"why"\}/,
    );
    expect(seen).toHaveLength(1);
  });
});
