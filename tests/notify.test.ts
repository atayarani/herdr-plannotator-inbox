// Which change records announce a notification. Pure: no Inbox needed.
// Run: bun test tests/notify.test.ts  (from the repo root)
import { test, expect } from "bun:test";
import { newQuestions, noticeFor } from "../mods/plannotator-inbox/model.js";

const MSG = "msg_0123456789ABCDEFGHJKMNPQRS";
const q = (key: string, state = "open", kind = "single", prompt = `Prompt ${key}?`) => ({ key, state, kind, prompt, message_id: MSG });
const asked = { kind: "message", message: { id: MSG, thread_id: MSG, author: { kind: "agent", name: "Claude Code" }, questions: [q("q-1"), q("q-2", "open", "text")] } };

test("an agent's new message announces each open question once", () => {
  const fresh = newQuestions([asked, { kind: "question", thread_id: MSG, question: q("q-1") }], new Set());
  expect(fresh.map((f) => f.id)).toEqual([`${MSG}/q-1`, `${MSG}/q-2`]);
  expect(fresh[0]).toMatchObject({ thread: MSG, from: "Claude Code", kind: "single" });
});

test("already announced, answered, sent or unknown kinds stay quiet", () => {
  const records = [
    { kind: "question", thread_id: MSG, question: q("q-1") },
    { kind: "question", thread_id: MSG, question: q("q-3", "picked") },
    { kind: "question", thread_id: MSG, question: q("q-4", "sent") },
    { kind: "question", thread_id: MSG, question: q("q-5", "open", "future-kind") },
  ];
  expect(newQuestions(records, new Set([`${MSG}/q-1`]))).toEqual([]);
});

test("action items count; malformed records are skipped", () => {
  const records = [
    null, "x", { kind: "message" }, { kind: "message", message: { id: "../x", questions: [q("q-9")] } },
    { kind: "question", question: { ...q("a-1", "open", "action"), message_id: MSG } },
    { kind: "question", question: { key: "q-7", state: "open", kind: "single", prompt: 5, message_id: MSG } },
  ];
  const fresh = newQuestions(records, new Set());
  expect(fresh.map((f) => f.id)).toEqual([`${MSG}/a-1`]);
});

test("one notification per batch, with the question as its text", () => {
  const one = newQuestions([asked], new Set()).slice(0, 1);
  expect(noticeFor(one)).toEqual({ title: "Claude Code asks you", body: "Prompt q-1?" });
  expect(noticeFor(newQuestions([asked], new Set())).title).toBe("2 new questions in your Inbox");
  const long = [{ id: "x", prompt: "y".repeat(400), kind: "single", thread: null, from: null }];
  expect(noticeFor(long)).toMatchObject({ title: "An agent asks you" });
  expect(noticeFor(long).body.length).toBe(198);
});
