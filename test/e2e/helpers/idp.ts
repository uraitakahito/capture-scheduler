/**
 * 手元の IdP (共有の IdP `idp.box` の Floci の Cognito。CAPTURE-618) の管理の API を、e2e から直に呼ぶ手。画面の e2e (`exemptions-screen.e2e.test.ts`)
 * が、本物のサインインの画面を通るために使う。
 *
 * **合言葉はどこにも残さない。** {@link freshPassword} は、でたらめな字を決めてその利用者に付け、試験の memory に
 * だけ返す (file にも log にも書かない)。capture-ledger の `idp:token` が e2e の主体にしているのと同じ扱い
 * (`src/tools/idp-token.ts`「決めたパスワードはどこにも残さない」)。だから、決め直した後は前の合言葉は効かない。
 *
 * プールの ID は秘密でないので、capture-ledger の引き渡しの file (`.dev/idp.env`。ほかの秘密も入る) は読まず、
 * Floci の `ListUserPools` で、共有のプールの名 (`E2E_IDP_POOL_NAME`。既定 `shared-dev`) で引く。共有の IdP には、
 * ほかの製品の試しでプールが増えうるので、「唯一のプール」では選ばない。`E2E_IDP_POOL` (プールの ID) を渡せば、それを使う。
 *
 * 試験の利用者 (`capture-scheduler-e2e`・`capture-scheduler-exemptions-check`) は、共通の DevOps が共有のプールに作り、
 * 群 `acme` に入れておく。この手が置き直してよいのは、その 2 人のパスワードだけ (capture-ledger の docs の「共有の IdP」)。
 */
import { randomBytes } from "node:crypto";

/** ホストから共有の IdP に届く先 (`idp.box` の `127.0.0.1:8814`)。 */
export const IDP = process.env["E2E_IDP_URL"] ?? "http://127.0.0.1:8814";

/** 共有のプールの名 (全ての製品で 1 つ)。 */
const POOL_NAME = process.env["E2E_IDP_POOL_NAME"] ?? "shared-dev";

/** Cognito の管理の API を 1 つ呼ぶ。答えが 2xx でなければ、Floci の本文を理由に投げる。 */
const cognito = async <T>(action: string, body: object): Promise<T> => {
  const res = await fetch(`${IDP}/`, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": `AWSCognitoIdentityProviderService.${action}`,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Floci の ${action} が ${String(res.status)} を返した: ${text}`);
  return JSON.parse(text === "" ? "{}" : text) as T;
};

let pool: string | undefined;

/**
 * 利用者のプールの ID。`E2E_IDP_POOL` か、名が {@link POOL_NAME} のプール (`NextToken` を終わりまで追う)。
 * その名のプールが 1 つでなければ止まる。
 */
export const userPool = async (): Promise<string> => {
  if (pool !== undefined) return pool;
  const given = process.env["E2E_IDP_POOL"];
  if (given !== undefined && given !== "") return (pool = given);
  const found: string[] = [];
  let next: string | undefined;
  do {
    const page = await cognito<{ UserPools: { Id: string; Name: string }[]; NextToken?: string }>(
      "ListUserPools",
      { MaxResults: 60, ...(next === undefined ? {} : { NextToken: next }) },
    );
    found.push(...page.UserPools.filter((one) => one.Name === POOL_NAME).map((one) => one.Id));
    next = page.NextToken === undefined || page.NextToken === "" ? undefined : page.NextToken;
  } while (next !== undefined);
  if (found.length !== 1) {
    throw new Error(
      `共有の IdP に、名が ${POOL_NAME} のプールが ${String(found.length)} 個在る (1 個のはず) —— ` +
        "プールの ID を E2E_IDP_POOL で渡すか、共通の DevOps に確かめる",
    );
  }
  return (pool = String(found[0]));
};

/** 利用者の `sub` (authzdesk の主体は `user:idp/<sub>`)。 */
export const subOf = async (username: string): Promise<string> => {
  const { UserAttributes } = await cognito<{ UserAttributes: { Name: string; Value: string }[] }>(
    "AdminGetUser",
    { UserPoolId: await userPool(), Username: username },
  );
  const sub = UserAttributes.find((a) => a.Name === "sub")?.Value;
  if (sub === undefined) throw new Error(`Floci の ${username} に sub が無い`);
  return sub;
};

/**
 * 利用者の合言葉を、でたらめな字に決め直して返す (Permanent。FORCE_CHANGE_PASSWORD の利用者も、これでサインイン
 * できる)。返した字は呼んだ試験の memory にだけ置き、file・log・画面に出さない。
 */
export const freshPassword = async (username: string): Promise<string> => {
  const password = `E2e-${randomBytes(12).toString("base64url")}9a!`;
  await cognito("AdminSetUserPassword", {
    UserPoolId: await userPool(),
    Username: username,
    Password: password,
    Permanent: true,
  });
  return password;
};
