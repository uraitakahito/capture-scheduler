/**
 * docs:shots (`scripts/docs-shots.ts`) の、画面を開かずに決まる所: どの絵を撮るか・教材の run が足りるか・
 * 撮影条件の記録 (shots-manifest.json) をどう書き換えるか。
 */

/** 教材にする run。値は、足りない時に言う名前。 */
export const RUN_LABELS = {
  flowOk: "crawl_level の成功",
  stepOk: "report_level の成功",
  reportFail: "report_level の失敗",
} as const;

export type TeachingRun = keyof typeof RUN_LABELS;
export type TeachingRuns = Partial<Record<TeachingRun, string>>;

export interface Shot {
  file: string;
  /** この絵が開く run。無い絵は、run 履歴が空でも撮れる。 */
  needs?: TeachingRun;
}

/**
 * 撮る絵の全部。並びは撮る順。01〜03 は、ログインから workspace を選ぶまでの道の途中で撮る。
 *
 * 07 と 11 と 13 は無い。番号は詰めない —— docs の import と manifest が名前で結び付いている。
 */
export const SHOTS: readonly Shot[] = [
  { file: "01-login.png" },
  { file: "02-workspaces.png" },
  { file: "03-home.png" },
  { file: "04-runs-list.png" },
  { file: "05-run-flow.png", needs: "flowOk" },
  { file: "06-run-step.png", needs: "stepOk" },
  { file: "08-run-error-report.png", needs: "reportFail" },
  { file: "09-flow-detail.png" },
  { file: "10-script-form.png" },
  { file: "12-variables.png" },
];

/** 名指された絵。1 つも名指さなければ全部。知らない名前は、撮り始める前に落とす。 */
export const selectShots = (names: readonly string[]): Shot[] => {
  if (names.length === 0) return [...SHOTS];
  const unknown = names.filter((name) => !SHOTS.some((s) => s.file === name));
  if (unknown.length > 0) {
    throw new Error(
      `知らない絵: ${unknown.join(" ")} —— 名指せるのは ${SHOTS.map((s) => s.file).join(" ")}`,
    );
  }
  return SHOTS.filter((s) => names.includes(s.file));
};

/** 撮れる絵と、教材の run が無くて撮れない絵に分ける。 */
export const splitByRuns = (
  shots: readonly Shot[],
  runs: TeachingRuns,
): { ready: Shot[]; missing: { file: string; run: string }[] } => {
  const ready: Shot[] = [];
  const missing: { file: string; run: string }[] = [];
  for (const shot of shots) {
    if (shot.needs === undefined || runs[shot.needs] !== undefined) ready.push(shot);
    else missing.push({ file: shot.file, run: RUN_LABELS[shot.needs] });
  }
  return { ready, missing };
};

export interface Manifest {
  viewport: { width: number; height: number; deviceScaleFactor: number };
  /** 絵ごとの、撮った時の Windmill のバージョンと時刻。 */
  shots: Record<string, { windmillVersion: string; takenAt: string }>;
}

/**
 * 撮った絵の行だけを書き換える。**撮らなかった絵の行は、前のまま残す** —— バージョンを 1 つの欄で持つと、1 枚だけ
 * 撮り直した時に、古いバージョンのままの絵まで新しいバージョンで撮ったことになり、check-doc-refs が緑になる。
 */
export const updateManifest = (
  before: Manifest | undefined,
  taken: readonly string[],
  now: { viewport: Manifest["viewport"]; windmillVersion: string; takenAt: string },
): Manifest => {
  const { viewport, windmillVersion, takenAt } = now;
  const shots: Manifest["shots"] = {};
  for (const { file } of SHOTS) {
    const row = taken.includes(file) ? { windmillVersion, takenAt } : before?.shots[file];
    if (row !== undefined) shots[file] = row;
  }
  return { viewport, shots };
};

/** 撮影条件の記録と、絵・compose の pin の食い違い。check-doc-refs が使う。 */
export const manifestProblems = (
  manifest: Manifest,
  files: readonly string[],
  pin: string,
): string[] => {
  const problems: string[] = [];
  for (const file of files) {
    const row = manifest.shots[file];
    if (row === undefined) {
      problems.push(
        `shots-manifest.json に ${file} の行が無い (pnpm run docs:shots ${file} で撮ること)`,
      );
    } else if (row.windmillVersion !== pin) {
      problems.push(
        `スクショが古い: ${file} は windmill ${row.windmillVersion} で撮った物だが compose の pin は ${pin} —— ` +
          `UI が変わっている。pnpm run docs:shots ${file} で撮り直すこと`,
      );
    }
  }
  for (const file of Object.keys(manifest.shots)) {
    if (!files.includes(file)) problems.push(`shots-manifest.json の ${file} の絵が無い`);
  }
  return problems;
};
