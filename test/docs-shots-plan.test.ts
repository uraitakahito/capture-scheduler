/**
 * docs:shots の、どの絵を撮るかと、撮影条件の記録の書き換え (`scripts/docs-shots/plan.ts`)。
 *
 * 守りたいのは 2 つ: 教材の run が無いことで、その run を開かない絵まで撮れなくならないこと。1 枚だけ撮り直した
 * ときに、撮らなかった絵のバージョンと時刻が変わらないこと。
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  manifestProblems,
  selectShots,
  SHOTS,
  splitByRuns,
  updateManifest,
  type Manifest,
} from "../scripts/docs-shots/plan.js";

const files = (shots: readonly { file: string }[]): string[] => shots.map((s) => s.file);
const ALL_RUNS = { flowOk: "a", stepOk: "b", reportFail: "c" };
const viewport = { width: 1360, height: 850, deviceScaleFactor: 1 };

describe("撮る絵を選ぶ", () => {
  it("名指さなければ全部", () => {
    expect(selectShots([])).toEqual(SHOTS);
  });

  it("名指した絵だけを、撮る順で返す", () => {
    expect(files(selectShots(["12-variables.png", "09-flow-detail.png"]))).toEqual([
      "09-flow-detail.png",
      "12-variables.png",
    ]);
  });

  it("知らない名前が 1 つでもあれば、撮り始める前に落とす", () => {
    expect(() => selectShots(["09-flow-detail.png", "07-gone.png"])).toThrow(
      /知らない絵: 07-gone\.png —— 名指せるのは 01-login\.png /,
    );
  });
});

describe("教材の run が無いとき", () => {
  it("report_level の失敗が無ければ、08 だけを飛ばす", () => {
    const { ready, missing } = splitByRuns(SHOTS, { flowOk: "a", stepOk: "b" });
    expect(missing).toEqual([{ file: "08-run-error-report.png", run: "report_level の失敗" }]);
    expect(files(ready)).toEqual(files(SHOTS).filter((f) => f !== "08-run-error-report.png"));
  });

  it("run 履歴が空でも、run を開かない絵は撮れる", () => {
    const { ready, missing } = splitByRuns(SHOTS, {});
    expect(files(missing)).toEqual([
      "05-run-flow.png",
      "06-run-step.png",
      "08-run-error-report.png",
    ]);
    expect(ready).toHaveLength(SHOTS.length - 3);
  });

  it("揃っていれば、何も飛ばさない", () => {
    expect(splitByRuns(SHOTS, ALL_RUNS)).toEqual({ ready: [...SHOTS], missing: [] });
  });
});

describe("撮影条件の記録", () => {
  const before = updateManifest(undefined, files(SHOTS), {
    viewport,
    windmillVersion: "1.806.0",
    takenAt: "2026-11-11T00:00:00.000Z",
  });

  it("撮った絵の行だけを書き換え、ほかの行は残す", () => {
    const after = updateManifest(before, ["09-flow-detail.png"], {
      viewport,
      windmillVersion: "1.900.0",
      takenAt: "2026-12-24T00:00:00.000Z",
    });
    expect(after.shots["09-flow-detail.png"]).toEqual({
      windmillVersion: "1.900.0",
      takenAt: "2026-12-24T00:00:00.000Z",
    });
    const others = ({ shots }: Manifest) =>
      Object.entries(shots).filter(([file]) => file !== "09-flow-detail.png");
    expect(others(after)).toEqual(others(before));
  });

  it("pin を上げて 1 枚だけ撮り直したら、残りの絵を古いと言う", () => {
    const after = updateManifest(before, ["09-flow-detail.png"], {
      viewport,
      windmillVersion: "1.900.0",
      takenAt: "2026-12-24T00:00:00.000Z",
    });
    expect(manifestProblems(before, files(SHOTS), "1.806.0")).toEqual([]);
    const problems = manifestProblems(after, files(SHOTS), "1.900.0");
    expect(problems).toHaveLength(SHOTS.length - 1);
    expect(problems.join("\n")).not.toContain("09-flow-detail.png");
  });

  it("行の無い絵と、絵の無い行を言う", () => {
    const { "01-login.png": _dropped, ...shots } = before.shots;
    expect(manifestProblems({ viewport, shots }, files(SHOTS), "1.806.0")).toEqual([
      expect.stringContaining("01-login.png の行が無い"),
    ]);
    expect(manifestProblems(before, files(SHOTS).slice(1), "1.806.0")).toEqual([
      expect.stringContaining("01-login.png の絵が無い"),
    ]);
  });

  it("repo の絵は、どれも SHOTS に在る（名指して撮り直せる）", () => {
    const dir = new URL("../docs-site/src/assets/windmill-ui/", import.meta.url);
    const onDisk = readdirSync(dir).filter((f) => f.endsWith(".png"));
    expect(onDisk.sort()).toEqual(files(SHOTS));
    const manifest = JSON.parse(
      readFileSync(new URL("shots-manifest.json", dir), "utf8"),
    ) as Manifest;
    expect(Object.keys(manifest.shots)).toEqual(files(SHOTS));
  });
});
