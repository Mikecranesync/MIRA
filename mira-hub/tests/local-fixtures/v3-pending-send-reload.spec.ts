import { expect, test } from "@playwright/test";
import { NB, oracle } from "../fidelity/harness";
import { assertFixtureOrigin, installSessionCookie } from "./harness/fixture-harness.cjs";

const PORT = 3941;
const USER = "44444444-4444-4444-8444-444444444444";
const TENANT = "11111111-1111-4111-8111-111111111111";
const THREAD = "phone-reload";
const QUESTION = "ok n the pcmcia?";
const ANSWER = "The original question was saved with this fixture answer.";
const CREATED_AT = "2026-11-27T23:25:00.000Z";
const NOTEBOOK_PATH = `/api/equipment-notebooks/${NB}`;
const STORAGE_PREFIX = "factorylm:pending-send:";

type ChatPost = {
  wire: string | null;
  body: { message: string; threadId: string; clientRequestId: string };
};

function savedTurn(post: ChatPost, answerStatus: "answered" | "error" = "answered") {
  return {
    ...oracle.G.detailAfter.turns[0],
    id: `saved-${post.body.clientRequestId}`,
    threadId: THREAD,
    clientRequestId: post.body.clientRequestId,
    question: post.body.message,
    answerStatus,
    answerText: answerStatus === "answered" ? ANSWER : null,
    evidence: [],
    createdAt: CREATED_AT,
  };
}

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });

const scenarios = [
  { savedBeforeReload: null, name: "restores the question for explicit Retry" },
  { savedBeforeReload: "answered", name: "shows the saved answer once" },
  { savedBeforeReload: "error", name: "shows the saved question and offers explicit Retry for a failed answer" },
] as const;

for (const { savedBeforeReload, name: scenario } of scenarios) {
  test(`phone reload during Send ${scenario} (#6143)`, async ({ page, context, baseURL }) => {
    const origin = assertFixtureOrigin(baseURL, PORT);
    await installSessionCookie(context, baseURL, PORT, {
      uid: USER, tid: TENANT, status: "trial", trialExpiresAt: "2099-01-01T00:00:00.000Z",
    });
    await context.route((url) => url.origin !== origin, (route) => route.abort("blockedbyclient"));

    const notebook = {
      ...oracle.detailEmpty.notebook, displayName: "Phone reload fixture", sourceCount: 0,
      manufacturer: null, model: null, identityStatus: "unknown", asset: null,
    };
    const posts: ChatPost[] = [];
    let saved: ReturnType<typeof savedTurn> | undefined;
    let releaseFirstPost!: () => void;
    const firstPostHeld = new Promise<void>((resolve) => { releaseFirstPost = resolve; });

    await page.route("**/api/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname.replace(/\/$/, "");
      const method = request.method();

      if (path === "/api/auth/session") {
        return route.fulfill({ json: { user: { name: "Rosa", id: USER, tenantId: TENANT }, expires: "2099-01-01T00:00:00.000Z" } });
      }
      if (path === "/api/auth/_log") return route.fulfill({ json: {} });
      if (method === "GET" && path === "/api/me") {
        return route.fulfill({ json: { id: USER, tenantId: TENANT, status: "active", name: "Rosa" } });
      }
      if (method === "GET" && path === "/api/assets") return route.fulfill({ json: [] });
      if (method === "GET" && path === "/api/equipment-notebooks") {
        const threads = [{
          id: THREAD, notebookId: NB, title: "Phone reload", turnCount: saved ? 1 : 0,
          createdAt: CREATED_AT, updatedAt: CREATED_AT,
        }];
        return route.fulfill({ json: { notebooks: [{ ...notebook, threads }] } });
      }
      if (method === "GET" && path === NOTEBOOK_PATH && url.searchParams.get("threadId") === THREAD) {
        return route.fulfill({ json: {
          ...oracle.detailEmpty, notebook, sources: [], turns: saved ? [saved] : [], threads: [], photos: [],
        } });
      }
      if (method === "GET" && path === `${NOTEBOOK_PATH}/components`) {
        return route.fulfill({ json: { components: [], selection: null, selectionVersion: null } });
      }
      if (method === "POST" && path === `${NOTEBOOK_PATH}/chat`) {
        const post: ChatPost = { body: request.postDataJSON(), wire: request.postData() };
        posts.push(post);
        if (posts.length === 1) {
          if (savedBeforeReload) saved = savedTurn(post, savedBeforeReload);
          await firstPostHeld;
          // Reload canceled the in-flight browser POST. Release the handler after the test.
          return route.abort().catch(() => undefined);
        }
        saved = savedTurn(post);
        return route.fulfill({
          contentType: "text/event-stream",
          body: `data: ${JSON.stringify({ kind: "content", content: ANSWER })}\n\ndata: {"kind":"status","status":"answered"}\n\ndata: [DONE]\n\n`,
        });
      }
      return route.fulfill({ status: 404, json: { error: "not_in_fixture" } });
    });

    try {
      await page.goto(`/v3/?notebook=${NB}&thread=${THREAD}`);
      const composer = page.getByRole("textbox", { name: "Ask MIRA" });
      const conversation = page.getByRole("region", { name: "Conversation" });
      const question = conversation.getByText(QUESTION, { exact: true });
      const answer = conversation.getByText(ANSWER, { exact: true });
      const banner = page.getByRole("alert", { name: "Send error" });
      const retry = banner.getByRole("button", { name: "Try again", exact: true });
      const pendingSend = (requestId: string) => page.evaluate(({ prefix, id }) => {
        const key = Object.keys(localStorage).find((name) => name.startsWith(prefix) && name.endsWith(`:${id}`));
        return key ? JSON.parse(localStorage.getItem(key) ?? "null") : null;
      }, { prefix: STORAGE_PREFIX, id: requestId });
      await expect(conversation).toBeVisible();
      await composer.fill(QUESTION);
      await page.getByRole("button", { name: "Send", exact: true }).tap();
      await expect.poll(() => posts.length).toBe(1);
      const original = posts[0]!;
      expect(original.body).toMatchObject({ message: QUESTION, threadId: THREAD, clientRequestId: expect.any(String) });
      const pendingBeforeReload = await pendingSend(original.body.clientRequestId);

      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL((url) => url.pathname === "/v3/" && url.searchParams.get("notebook") === NB && url.searchParams.get("thread") === THREAD);

      if (savedBeforeReload !== "answered") {
        if (savedBeforeReload === "error") {
          await expect(question).toHaveCount(1);
          await expect(question).toBeVisible();
          await expect(composer).toHaveValue("");
          await expect(banner).toContainText("Could not complete — Retry");
        } else {
          await expect(composer).toHaveValue(QUESTION);
          await expect(question).toHaveCount(0);
          await expect(banner).toContainText("Not sent — Retry");
        }
        await expect(answer).toHaveCount(0);
        await expect(retry).toBeEnabled();
        expect(pendingBeforeReload).toMatchObject({ body: original.body });
        expect(await pendingSend(original.body.clientRequestId)).toMatchObject({ body: original.body });
        expect(posts).toHaveLength(1);

        await retry.tap();
        await expect.poll(() => posts.length).toBe(2);
        expect(posts[1]).toEqual(original);
      }

      await expect(question).toHaveCount(1);
      await expect(answer).toHaveCount(1);
      await expect(question).toBeVisible();
      await expect(answer).toBeVisible();
      await expect(composer).toHaveValue("");
      await expect(banner).toHaveCount(0);
      await expect.poll(() => pendingSend(original.body.clientRequestId)).toBeNull();
      expect(posts).toHaveLength(savedBeforeReload === "answered" ? 1 : 2);
    } finally {
      releaseFirstPost();
    }
  });
}
