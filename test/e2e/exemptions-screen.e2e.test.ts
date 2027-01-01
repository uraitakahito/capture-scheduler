/**
 * e2e: robots.txt の例外の画面（capture-workbench の `/exemptions`）が、authzdesk で付け外しした権限のとおりに形を変える
 * こと（CAPTURE-521。CAPTURE-509 の手で確かめる手順 2〜5 を自動にした物）。本物の Chrome で、本物のサインインの画面を通る。
 *
 * ## 2 人
 *
 * - **管理者役** —— e2e の主体（`E2E_SUBJECT`。既定は `capture-scheduler-e2e`）。acme の組の管理者で、authzdesk の区分
 *   `webcapture/acme/robots-exemptions` の画面で、確かめ役に閲覧・編集を付け外しする。authzdesk には付け外しの API も CLI も
 *   無く（`/api/check` だけ）、「最近の付け外し」に行が残るのも画面の `POST /grant`・`/revoke` を通った時だけなので、画面を押す。
 * - **確かめ役** —— 管理者でない `capture-scheduler-exemptions-check`（`E2E_EXEMPTIONS_USER`）。acme の群に居る。この人の画面で形を見る。
 *
 * Chrome は 1 つ、cookie を分けた窓（browser context）を 2 つ。
 *
 * ## 合言葉
 *
 * 2 人の合言葉は、試験が走るたびにでたらめな字に決め直し、memory にだけ持つ（`helpers/idp.ts`）。順は、① e2e の主体の token を
 * 取る（capture-ledger の `idp:token` がここで e2e の合言葉を決め直す）→ ② 2 人の合言葉を決め直す → ③ すぐサインインし、
 * 後始末まで窓を閉じない（サインインし直さない）。同じ時にほかの e2e が流れて ① をすると、③ が「合言葉が違う」で落ちる。
 *
 * ## 残す物は無い
 *
 * - 始めに、確かめ役に閲覧・編集が付いていないかを見る。付いていれば、誰かが（手で）付けた物なので、**触らずに止める**
 *   （例外の行も足さない。後始末も何も外さない）。
 * - 試験が付けた関係だけを覚え、後始末（`afterAll`）でその分だけ外す。足した例外の行も、その番号だけを取り消す。
 *   試験が途中で落ちても、後始末は走る。
 *
 * ## 例外の行を 1 つ足す訳
 *
 * 「取り消す」は効いている行にしか出ない。閲覧の形（出ない）と編集の形（出る）を見分けるため、e2e の主体の API で行を 1 つ
 * 足す。行のホストは試験だけの名（`.invalid`）にし、robots-exemptions の e2e の行（web-fixtures のホスト）と混ぜない。
 * 取り込みには使わないので、どこにも通信は出ない。
 *
 * ## 字
 *
 * 画面の字は写さず、7080 の `/i18n/ja.json` の鍵から引いて、`{org}` を埋めて「等しい」で見る。
 */
import type { Browser, Page } from "puppeteer";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchChrome, signIn } from "./helpers/browser.js";
import { freshPassword, subOf } from "./helpers/idp.js";
import { SUBJECT, WAGGLE, mintToken } from "./helpers/stack.js";

const WORKBENCH = process.env["E2E_WORKBENCH_URL"] ?? "http://127.0.0.1:7080";
const AUTHZDESK = process.env["E2E_AUTHZDESK_URL"] ?? "http://127.0.0.1:8805";
/** 確かめ役。acme の群に居て、組の管理者でない人。 */
const CHECKER = process.env["E2E_EXEMPTIONS_USER"] ?? "capture-scheduler-exemptions-check";
const ORG = "acme";
const AREA = `webcapture/${ORG}/robots-exemptions`;
const AREA_PAGE = `${AUTHZDESK}/area?name=${encodeURIComponent(AREA)}`;
const SCREEN = `${WORKBENCH}/exemptions?lang=ja`;

type Relation = "viewer" | "editor";
const LABEL: Record<Relation, string> = { viewer: "閲覧", editor: "編集" };

let browser: Browser | undefined;
let desk: Page;
let managerScreen: Page;
let checkerScreen: Page;
let token = "";
let checkerSub = "";
let words: Record<string, string> = {};
/** 試験が付けた関係。後始末はこれだけを外す。 */
const granted = new Set<Relation>();
/** 試験が足した例外の行の番号。 */
let rowId: string | undefined;
/** 付け外しを押す前の「最近の付け外し」の 1 行目（無ければ undefined）。これより上に増えた行が、この試験の行。 */
let topBefore: string | undefined;

const t = (key: string, vars: Record<string, string> = {}): string => {
  const text = words[key];
  expect(text, `capture-workbench の /i18n/ja.json に ${key} が無い`).toBeTypeOf("string");
  return String(text).replace(/\{(\w+)\}/g, (_, name: string) => vars[name] ?? `{${name}}`);
};

const reachable = async (url: string, what: string): Promise<void> => {
  const res = await fetch(url).catch((err: unknown) => {
    throw new Error(`${what}（${url}）に届かない: ${String(err)}`);
  });
  expect(res.status, `${what}（${url}）が 200 を返さない`).toBe(200);
};

// ── サインインできたかの印 ─────────────────────────────────────────

/** authzdesk のページの上に、サインインした人の名が出ている。 */
const deskSignedIn = async (page: Page, username: string): Promise<boolean> =>
  (await page.$eval("header .who", (el) => el.textContent?.trim()).catch(() => undefined)) ===
  username;

/** workbench の `/api/me` が 200 を返す（サインインしていなければ 401）。 */
const workbenchSignedIn = async (page: Page): Promise<boolean> =>
  page.evaluate(async () => (await fetch("/api/me")).status === 200);

// ── authzdesk の区分の画面 ─────────────────────────────────────────

const openArea = async (): Promise<void> => {
  await desk.goto(AREA_PAGE, { waitUntil: "domcontentloaded" });
  const title = await desk.$eval("h1", (h) => h.textContent).catch(() => null);
  expect(
    title,
    `authzdesk の区分 ${AREA} の画面が開けない（${desk.url()}）—— ${SUBJECT} が組 ${ORG} の管理者か`,
  ).toBe(AREA);
};

/** 確かめ役に今付いている関係（「付いている主体」の表の「外す」の form から）。 */
const relationsOfChecker = async (): Promise<Relation[]> => {
  const all = await desk.$$eval('form[action="/revoke"]', (forms) =>
    forms.map((f) => ({
      subject: (f.querySelector('input[name="subject"]') as HTMLInputElement).value,
      relation: (f.querySelector('input[name="relation"]') as HTMLInputElement).value,
    })),
  );
  return all
    .filter((f) => f.subject === `user:idp/${checkerSub}`)
    .map((f) => f.relation as Relation)
    .sort();
};

/** 「最近の付け外し」の行（新しい順。1 行は 6 つの欄の字）。 */
const logRows = async (): Promise<string[][]> =>
  desk.$$eval("table.log tbody tr", (rows) =>
    rows.map((tr) => [...tr.querySelectorAll("td")].map((td) => (td.textContent ?? "").trim())),
  );

const submitAndWait = async (form: string): Promise<void> => {
  await Promise.all([
    desk.waitForNavigation({ waitUntil: "domcontentloaded" }),
    desk.$eval(form, (f) => {
      (f as HTMLFormElement).requestSubmit();
    }),
  ]);
};

const ADD = 'form.add[action="/grant"]:has(select[name="subject"])';

/**
 * 「人を足す」の人の一覧に、確かめ役が居るか。一覧は組の群の人だけで、空の選択肢が無い（いつも 1 人が選ばれている）ので、
 * 居ないまま押すと、名前の順で先頭の人（acme では AI のクロールの主体）に付いてしまう。
 */
const checkerListed = async (): Promise<boolean> =>
  desk.$$eval(
    `${ADD} select[name="subject"] option`,
    (options, want) => options.some((o) => (o as HTMLOptionElement).value === want),
    `user:idp/${checkerSub}`,
  );

/** 「人を足す」の form で、確かめ役に関係を付ける。選べた値が確かめ役と関係でなければ、押さずに落ちる。 */
const grant = async (relation: Relation): Promise<void> => {
  await openArea();
  const subject = await desk.select(`${ADD} select[name="subject"]`, `user:idp/${checkerSub}`);
  const chosen = await desk.select(`${ADD} select[name="relation"]`, relation);
  expect(
    [subject, chosen],
    `authzdesk の「人を足す」で ${CHECKER} を選べない —— ${CHECKER} が群 ${ORG} に居るか（押していない）`,
  ).toEqual([[`user:idp/${checkerSub}`], [relation]]);
  granted.add(relation);
  await submitAndWait(ADD);
  await openArea();
  expect(
    await relationsOfChecker(),
    `authzdesk で ${CHECKER} に ${relation} を付けられない`,
  ).toContain(relation);
};

/** 確かめ役の関係を「外す」。 */
const revoke = async (relation: Relation): Promise<void> => {
  await openArea();
  const form = `form[action="/revoke"]:has(input[name="subject"][value="user:idp/${checkerSub}"]):has(input[name="relation"][value="${relation}"])`;
  await submitAndWait(form);
  await openArea();
  expect(
    await relationsOfChecker(),
    `authzdesk で ${CHECKER} の ${relation} を外せない`,
  ).not.toContain(relation);
  granted.delete(relation);
};

// ── 例外の画面 ─────────────────────────────────────────────────────

interface Shape {
  /** 上のタブ「robots.txt の例外」が見えるか */
  tab: boolean;
  /** 画面の上の 1 行（見られない時の断り） */
  access: string | null;
  /** 登録の欄の見出し（欄が見えない時は null） */
  legend: string | null;
  /** 登録の欄の代わりの 1 行 */
  formNote: string | null;
  /** 足した行が表に見えるか */
  row: boolean;
  /** 足した行に「取り消す」が出るか */
  revoke: boolean;
  /** authzdesk へのリンク（CAPTURE-522） */
  manage: { text: string; href: string }[];
  /**
   * どの画面にも出る上の帯（引き直しが落ちた時の 1 行）。確かめ役はクロールを始められず、capture-ledger は capture scripts の
   * 一覧に 200 の空（v0.124.0 までは 404）を返すが、それは帯に出さない（CAPTURE-521 brief-5 で直した capture-workbench から）
   */
  trouble: string | null;
}

const shapeOf = async (page: Page): Promise<Shape> =>
  page.evaluate(
    (id, revokeText) => {
      const seen = (el: Element | null): el is HTMLElement =>
        el instanceof HTMLElement && el.checkVisibility();
      const text = (id: string) => {
        const el = document.getElementById(id);
        return seen(el) ? (el.textContent ?? "").trim() : null;
      };
      const legend = document.querySelector("#exemption-form legend");
      const table = document.getElementById("exemptions-table");
      const row = seen(table)
        ? [...document.querySelectorAll("#exemptions tr")].find((tr) =>
            [...tr.querySelectorAll("td")].some((td) => td.textContent?.trim() === `#${id}`),
          )
        : undefined;
      const manage = document.getElementById("exemptions-manage");
      return {
        tab: seen(document.getElementById("tab-exemptions")),
        access: text("exemptions-access"),
        legend: seen(legend) ? (legend.textContent ?? "").trim() : null,
        formNote: text("exemption-form-note"),
        row: row !== undefined,
        revoke:
          row !== undefined &&
          [...row.querySelectorAll("button")].some((b) => b.textContent?.trim() === revokeText),
        manage: seen(manage)
          ? [...manage.querySelectorAll("a")].map((a) => ({
              text: (a.textContent ?? "").trim(),
              href: a.href,
            }))
          : [],
        trouble: text("trouble"),
      };
    },
    String(rowId),
    t("exemptions.action.revoke"),
  );

/**
 * 画面を開き直して（権限は開いた時に `/api/me` で読む）、形が `want` になるのを待つ。15 秒でならなければ、今の形で落とす。
 */
const expectShape = async (page: Page, want: Shape, step: string): Promise<void> => {
  await page.goto(SCREEN, { waitUntil: "networkidle0" });
  const until = Date.now() + 15_000;
  let got = await shapeOf(page);
  while (JSON.stringify(got) !== JSON.stringify(want) && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 250));
    got = await shapeOf(page);
  }
  expect(got, `${step}: 例外の画面の形`).toEqual(want);
};

const NONE = (): Shape => ({
  tab: false,
  access: t("exemptions.access.denied"),
  legend: null,
  formNote: null,
  row: false,
  revoke: false,
  manage: [],
  trouble: null,
});

// ── 例外の行 ───────────────────────────────────────────────────────

const ledger = async (path: string, init: RequestInit = {}): Promise<Response> =>
  fetch(`${WAGGLE}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
  });

const addRow = async (): Promise<string> => {
  const res = await ledger("/api/robots-exemptions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      orgId: ORG,
      host: ROW_HOST,
      pathPattern: "/screen-check$",
      scope: "seeds",
      userAgent: "BrowserHive/e2e (+https://site.test/exemptions-screen-e2e)",
      reason: "capture-scheduler の e2e (exemptions-screen.e2e.test.ts)。試験の終わりに取り消す",
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }),
  });
  const text = await res.text();
  expect(res.status, `例外の行を足せない: ${text}`).toBe(201);
  return String((JSON.parse(text) as { id: string }).id);
};

/** 行のホスト。この試験だけの名で、取り込みには使わない。 */
const ROW_HOST = "exemptions-screen.e2e.invalid";

const revokeRow = async (id: string): Promise<void> => {
  const res = await ledger(`/api/robots-exemptions/${id}/revoke`, { method: "POST" });
  expect(res.status, `例外の行 #${id} を取り消せない: ${await res.text()}`).toBe(200);
};

/**
 * 前の回が残した、この試験のホストの効いている行を取り消す（殺された回・後始末が落ちた回）。残っていると、同じ組・ホスト・
 * path の型の行が効いているので、次の行が 409 になる。ホストはこの試験だけの名なので、ほかの行には当たらない。
 */
const revokeLeftRows = async (): Promise<void> => {
  const res = await ledger("/api/robots-exemptions");
  expect(res.status, `例外の行を読めない: ${await res.clone().text()}`).toBe(200);
  const { exemptions } = (await res.json()) as {
    exemptions: { id: string; host: string; state: string }[];
  };
  for (const row of exemptions) {
    if (row.host === ROW_HOST && row.state === "active") await revokeRow(row.id);
  }
};

// ── 試験 ───────────────────────────────────────────────────────────

describe("例外の画面が、authzdesk の付け外しのとおりに形を変える", () => {
  beforeAll(async () => {
    await reachable(`${WORKBENCH}/healthz`, "capture-workbench");
    await reachable(`${AUTHZDESK}/healthz`, "authzdesk");
    words = (await (await fetch(`${WORKBENCH}/i18n/ja.json`)).json()) as Record<string, string>;

    // ① token（idp:token が e2e の合言葉を決め直す）→ ② 2 人の合言葉を決め直す → ③ すぐサインイン
    token = await mintToken(SUBJECT);
    checkerSub = await subOf(CHECKER);
    const managerPassword = await freshPassword(SUBJECT);
    const checkerPassword = await freshPassword(CHECKER);
    browser = await launchChrome();
    const manager = await browser.createBrowserContext();
    const checker = await browser.createBrowserContext();
    desk = await signIn(manager, `${AUTHZDESK}/auth/login`, SUBJECT, managerPassword, deskSignedIn);
    managerScreen = await signIn(
      manager,
      `${WORKBENCH}/login`,
      SUBJECT,
      managerPassword,
      workbenchSignedIn,
    );
    checkerScreen = await signIn(
      checker,
      `${WORKBENCH}/login`,
      CHECKER,
      checkerPassword,
      workbenchSignedIn,
    );

    // 前の確かめ: 付いていれば、誰かが付けた物。触らずに止める
    await openArea();
    expect(
      await relationsOfChecker(),
      `${CHECKER} に、もう閲覧か編集が付いている（試験の外で付けた物なので、触らずに止める。前の回を途中で殺した時も` +
        `こうなる。authzdesk の ${AREA_PAGE} で外してから流し直す）`,
    ).toEqual([]);
    expect(
      await checkerListed(),
      `authzdesk の「人を足す」の一覧に ${CHECKER} が居ない —— 群 ${ORG} に居るか（何も押していない）`,
    ).toBe(true);
    topBefore = (await logRows())[0]?.join("\t");
    await revokeLeftRows();
    rowId = await addRow();
  }, 120_000);

  afterAll(async () => {
    const failures: string[] = [];
    // 付けた（付けようとした）分のうち、今付いている物だけを外す（編集から）。前の確かめで止まった時は granted が空なので
    // 何もしない。押す前に落ちた関係は付いていないので、外しに行かない
    const now =
      granted.size === 0
        ? []
        : await openArea()
            .then(relationsOfChecker)
            .catch((err: unknown) => {
              failures.push(`authzdesk の区分の画面を読めない: ${String(err)}`);
              return [...granted];
            });
    for (const relation of ["editor", "viewer"] as const) {
      if (!granted.has(relation) || !now.includes(relation)) continue;
      await revoke(relation).catch((err: unknown) =>
        failures.push(`${relation} を外せない: ${String(err)}`),
      );
    }
    if (rowId !== undefined) {
      await revokeRow(rowId).catch((err: unknown) =>
        failures.push(`行 #${String(rowId)}: ${String(err)}`),
      );
    }
    await browser?.close();
    expect(failures, "後始末が残った（authzdesk の画面と例外の画面で、手で外す）").toEqual([]);
  }, 120_000);

  it("権限無し: タブが出ず、/exemptions は断りの 1 行だけ", async () => {
    await expectShape(checkerScreen, NONE(), "権限無し");
  });

  it("権限無し: Capture scripts の画面は「見る権限が無い」と言い、「登録が無い」も帯も出さない（CAPTURE-524）", async () => {
    // 見分けは capture-workbench が /api/me の canSubmit でする（capture-ledger の一覧は、何も無い時と同じ 200 の空）
    await checkerScreen.goto(`${WORKBENCH}/capture-scripts?lang=ja`, { waitUntil: "networkidle0" });
    const want = { denied: true, empty: false, trouble: null };
    const look = () =>
      checkerScreen.evaluate((denied) => {
        const seen = (el: Element | null): el is HTMLElement =>
          el instanceof HTMLElement && el.checkVisibility();
        const trouble = document.getElementById("trouble");
        return {
          denied: [...document.querySelectorAll("#reading-list span")].some(
            (span) => span.textContent?.trim() === denied,
          ),
          empty: seen(document.getElementById("scripts-empty")),
          trouble: seen(trouble) ? (trouble.textContent ?? "").trim() : null,
        };
      }, t("scripts.list.denied"));
    const until = Date.now() + 15_000;
    let got = await look();
    while (JSON.stringify(got) !== JSON.stringify(want) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      got = await look();
    }
    expect(got, "権限無し: Capture scripts の画面の形").toEqual(want);
  });

  it("閲覧を付けると: 表は見え、登録の欄の代わりに注の 1 行、「取り消す」は出ない", async () => {
    await grant("viewer");
    await expectShape(
      checkerScreen,
      {
        tab: true,
        access: null,
        legend: null,
        formNote: t("exemptions.access.viewOnly"),
        row: true,
        revoke: false,
        manage: [],
        trouble: null,
      },
      "閲覧",
    );
  });

  it("編集を付けると: 「例外を登録する」の欄と「取り消す」が出る", async () => {
    await grant("editor");
    await expectShape(
      checkerScreen,
      {
        tab: true,
        access: null,
        legend: t("exemptions.form.legend"),
        formNote: null,
        row: true,
        revoke: true,
        manage: [],
        trouble: null,
      },
      "編集",
    );
  });

  it("みな外すと: 権限無しの形に戻り、authzdesk の「最近の付け外し」に 4 行が残る", async () => {
    await revoke("editor");
    await revoke("viewer");
    await expectShape(checkerScreen, NONE(), "みな外す");

    await openArea();
    const rows = await logRows();
    const top = rows.findIndex((r) => r.join("\t") === topBefore);
    // 押す前の 1 行目が見えない（前に行が無かった・新しい 20 行の外に押し出された）時は、見える行みなから探す
    const fresh = top < 0 ? rows : rows.slice(0, top);
    // 欄: 時刻・する人・向き・関係・主体・結果。新しい順
    const mine = fresh.filter((r) => r[4] === CHECKER).map((r) => [r[2], r[3], r[5]]);
    expect(mine, "「最近の付け外し」の、この試験の行（新しい順）").toEqual([
      ["外す", LABEL.viewer, "済み"],
      ["外す", LABEL.editor, "済み"],
      ["付ける", LABEL.editor, "済み"],
      ["付ける", LABEL.viewer, "済み"],
    ]);
  });

  it("authzdesk へのリンクは、組の管理者にだけ出る（CAPTURE-522）", async () => {
    await managerScreen.goto(SCREEN, { waitUntil: "networkidle0" });
    const want = [{ text: t("exemptions.manage.link", { org: ORG }), href: AREA_PAGE }];
    const until = Date.now() + 15_000;
    let got = (await shapeOf(managerScreen)).manage;
    while (JSON.stringify(got) !== JSON.stringify(want) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 250));
      got = (await shapeOf(managerScreen)).manage;
    }
    expect(got, `${SUBJECT}（組の管理者）の例外の画面の、authzdesk へのリンク`).toEqual(want);
    // 確かめ役に出ないのは、上の 4 つの形の manage: [] で見ている
  });
});
