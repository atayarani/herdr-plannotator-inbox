// Run: INBOX_DATA_DIR=<throwaway data dir under /tmp> bun test tests/  (from the repo root;
// start one with: PLANNOTATOR_DATA_DIR=/tmp/x/data plannotator inbox --background)
// End to end against a throwaway Plannotator Inbox (never the real one).
// INBOX_DATA_DIR names its data dir; the test seeds its own thread.
import { test, expect, mock, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";

const DATA = process.env.INBOX_DATA_DIR!;
if (!DATA || !DATA.startsWith("/tmp/") && !DATA.startsWith("/private/tmp/")) throw new Error("INBOX_DATA_DIR must be a throwaway dir under /tmp");

mock.module("herdr", () => ({
  readTextFile: async (p: string) => readFileSync(p, "utf8"),
  home: () => "/nonexistent-home",
}));
const M = await import("../mods/plannotator-inbox/model.js");
const A = await import("../mods/plannotator-inbox/api.js");

const BODY = `Pick a few things.

![diagram](./arch.png)

:::question
Which database?
- Postgres
- MySQL
Recommended: Postgres
:::

:::question-multi
Which regions?
- us-east-2
- us-west-2
:::

:::question-text
Any naming rules?
:::

\`\`\`
:::question
not a real block (inside code)
:::
\`\`\`
Done.`;

// Each run is its own agent session and subject: the Inbox continues a thread
// when one session sends to the same subject again.
const RUN = Date.now().toString(36);
const SUBJECT = `Pane test ${RUN}`;
let inbox: any, threadId: string;

beforeAll(async () => {
  const seed = Bun.spawnSync(["env", "-u", "PLANNOTATOR_SESSION_TAG", "plannotator", "inbox", "call", "--session", `claude:pane-test-${RUN}`, "send_message", "-"], {
    env: { ...process.env, PLANNOTATOR_DATA_DIR: DATA, PLANNOTATOR_BROWSER: "none" },
    stdin: new TextEncoder().encode(JSON.stringify({ body: BODY, subject: SUBJECT, project_path: "/tmp" })),
  });
  const out = JSON.parse(seed.stdout.toString());
  threadId = out.thread_id;
  const found = await A.findInbox(DATA);
  expect(found?.base).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  inbox = new A.Inbox(found!.base);
});

test("displayBody drops question blocks, keeps code, turns images into text", () => {
  const shown = M.displayBody(BODY);
  expect(shown).not.toContain("Which database?");
  expect(shown).not.toContain("Any naming rules?");
  expect(shown).toContain("[image: diagram]");
  expect(shown).toContain("not a real block (inside code)");
  expect(shown).toContain("Done.");
});

test("isMessageId refuses anything but an Inbox id", () => {
  expect(M.isMessageId(threadId)).toBe(true);
  for (const bad of ["../health", "msg_short", "msg_01M6HDW86JWEQ7JKWJXSJE4HA5/../x", 5, null]) expect(M.isMessageId(bad)).toBe(false);
  expect(() => inbox.thread("../health")).toThrow();
});

test("the list shows the seeded thread waiting on you", async () => {
  const list = await inbox.threads();
  const groups = M.groupSections(list);
  const row = groups.flatMap((g: any) => g.rows).find((r: any) => r.thread_id === threadId);
  expect(row?.subject).toBe(SUBJECT);
  expect(M.WAITS_ON_YOU.has(row.section)).toBe(true);
  expect(M.waitingCount(list)).toBeGreaterThanOrEqual(1);
});

test("open, seen, answer two questions with words; the agent gets one reply", async () => {
  const { thread, cursor } = await inbox.thread(threadId);
  const ask = thread.messages[0];
  expect(ask.questions.map((q: any) => q.kind)).toEqual(["single", "multi", "text"]);
  const maxSeq = Math.max(...thread.messages.map((m: any) => m.seq));
  const seen = await inbox.seen(threadId, maxSeq, M.newKey());
  expect(seen.thread.unseen).toBe(0);

  const [single, multi, text] = ask.questions;
  const drafts = {
    [`${ask.id}/${multi.key}`]: { selected: ["us-west-2", "us-east-2", "eu-west-1"] },
    [`${ask.id}/${text.key}`]: { text: "  snake_case  " },
  };
  const plan = M.sendPlan(thread, drafts, "Thanks!");
  expect(plan).toHaveLength(1);
  expect(plan[0].questions.map((q: any) => q.key)).toEqual([multi.key, text.key]);
  expect(plan[0].questions[0].answer.selected).toEqual(["us-west-2", "us-east-2"]); // unknown label dropped
  expect(plan[0].questions[1].answer.text).toBe("snake_case");

  const key = M.newKey();
  const res = await inbox.reply(plan[0].messageId, plan[0], key);
  expect(res.reply.author.kind).toBe("person");
  expect(res.reply.body).toContain("Thanks!");
  expect(res.reply.body).toContain("snake_case");

  const again = await inbox.reply(plan[0].messageId, plan[0], key); // a retried click: same answer, no second reply
  expect(again.reply.id).toBe(res.reply.id);

  const after = await inbox.thread(threadId);
  const states = Object.fromEntries(after.thread.messages[0].questions.map((q: any) => [q.key, q.state]));
  expect(states[multi.key]).toBe("sent");
  expect(states[text.key]).toBe("sent");
  expect(states[single.key]).toBe("open");

  const { hello, records } = await inbox.events(cursor);
  expect(hello.cursor).toBeGreaterThan(cursor);
  expect(records.some((r: any) => M.recordThread(r) === threadId)).toBe(true);
});

test("words alone go to the latest agent message; nothing to send is nothing", () => {
  const thread = { messages: [{ id: "msg_A", author: { kind: "agent" }, questions: [] }, { id: "msg_B", author: { kind: "person" } }] };
  expect(M.sendPlan(thread, {}, "hi")).toEqual([{ messageId: "msg_A", questions: [], words: "hi" }]);
  expect(M.sendPlan(thread, {}, "  ")).toEqual([]);
});
