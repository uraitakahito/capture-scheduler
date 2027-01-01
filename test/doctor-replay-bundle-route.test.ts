/**
 * capture-ledger に合本のエンドポイントが在るかの読み分け (CAPTURE-57)。
 *
 * 名乗らずに、形の合う本文で叩くので、エンドポイントが在れば 401。404 を ✓ にすると、合本のエンドポイントの無い古い capture-ledger の上で、どの
 * クロールも合本の段で落ちるのを doctor が見逃す (合本の段は 404 で投げる)。
 */
import { describe, expect, it } from "vitest";

import {
  readReplayBundleRoute,
  REPLAY_BUNDLE_PROBE,
  REPLAY_BUNDLE_PROBE_BODY,
} from "../scripts/doctor/replay-bundle-route.js";

const need = (verdict: { ok: boolean; need?: string }): string => verdict.need ?? "";

describe("readReplayBundleRoute", () => {
  it("名乗らずに叩いて 401 なら ✓（エンドポイントが在り、名乗りで止まった）", () => {
    expect(readReplayBundleRoute({ status: 401, body: '{"error":"unauthenticated"}' })).toEqual({
      ok: true,
    });
  });

  it("404 なら ✗ で、capture-ledger に合本のエンドポイントが無い（capture-ledger が古い）と言う", () => {
    const verdict = readReplayBundleRoute({
      status: 404,
      body: `{"message":"Route POST:${REPLAY_BUNDLE_PROBE} not found","error":"Not Found","statusCode":404}`,
    });
    expect(verdict.ok).toBe(false);
    expect(need(verdict)).toContain("合本のエンドポイントが無い");
    expect(need(verdict)).toContain("capture-ledger が古い");
  });

  it("400 なら ✗ で、本文の形が合っていないと言う（エンドポイントの在る印にしない）", () => {
    const verdict = readReplayBundleRoute({
      status: 400,
      body: '{"message":"body must NOT have additional properties"}',
    });
    expect(verdict.ok).toBe(false);
    expect(need(verdict)).toContain("400");
    expect(need(verdict)).toContain("バージョンの組");
  });

  it("名乗っていないのに 200 なら ✗（名乗りを見ない capture-ledger）", () => {
    const verdict = readReplayBundleRoute({ status: 200, body: "{}" });
    expect(verdict.ok).toBe(false);
    expect(need(verdict)).toContain("401 のはず");
  });

  it("届かなければ、API を起こすよう言う", () => {
    const verdict = readReplayBundleRoute({ status: undefined, body: "" });
    expect(verdict.ok).toBe(false);
    expect(need(verdict)).toContain("pnpm run api");
  });

  it("叩くエンドポイントは uuid の形の id の replay-bundle で、本文は depth だけ", () => {
    expect(REPLAY_BUNDLE_PROBE).toMatch(
      /^\/api\/crawls\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/replay-bundle$/,
    );
    expect(JSON.parse(REPLAY_BUNDLE_PROBE_BODY)).toEqual({ depth: 0 });
  });
});
