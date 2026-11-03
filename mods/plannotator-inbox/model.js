// Pure helpers for the Inbox pane: no Herdr calls, so they test under bun.

// Ids the Inbox mints (`msg_` + a 26-character ULID). Checked before an id goes
// into a URL path, so a record can never steer a request elsewhere.
export const isMessageId = (id) => typeof id === "string" && /^msg_[0-9A-Z]{26}$/.test(id);

// The sections the Inbox lists, in its own order (shared/inbox/list.ts).
// Quiet holds what needs nothing from you; it starts folded.
export const SECTIONS = ["stopped", "holding", "waiting", "new", "sent", "quiet"];
export const WAITS_ON_YOU = new Set(["stopped", "holding", "waiting"]);

// A message body as the agent wrote it, minus the question and action blocks
// (they are drawn as cards from the server's parsed `questions`), and with
// images as plain text: TextView would otherwise try to load them, and the
// Inbox serves message images only to its own window.
export function displayBody(body) {
  const out = [];
  let inBlock = false;
  let inCode = false;
  for (const line of String(body ?? "").split("\n")) {
    const t = line.trim();
    if (!inBlock && /^(```|~~~)/.test(t)) inCode = !inCode;
    if (!inCode && !inBlock && /^:::(question(-multi|-text)?|action)\b/.test(t)) {
      inBlock = true;
      continue;
    }
    if (inBlock) {
      if (t === ":::") inBlock = false;
      continue;
    }
    out.push(inCode ? line : line.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => `[image${alt ? `: ${alt}` : ""}]`));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// "just now", "5m", "3h", "2d", else the date.
export function ago(iso, now = Date.now()) {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "";
  const m = Math.floor((now - t) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return d < 7 ? `${d}d` : new Date(t).toLocaleDateString();
}

// The list's rows grouped for drawing: [{id, label, rows}], in SECTIONS order,
// empty sections left out.
export function groupSections(list) {
  const byId = new Map((list?.sections ?? []).map((s) => [s.id, s]));
  return SECTIONS.map((id) => byId.get(id)).filter((s) => s && s.threads?.length)
    .map((s) => ({ id: s.id, label: s.label ?? s.id, rows: s.threads }));
}

// How many threads wait on you (the header count).
export const waitingCount = (list) =>
  (list?.sections ?? []).filter((s) => WAITS_ON_YOU.has(s.id)).reduce((n, s) => n + (s.threads?.length ?? 0), 0);

// A question still takes an answer.
export const isOpen = (q) => q?.state === "open" && ["single", "multi", "text"].includes(q.kind);

// The server's answer shape (core/question-block.ts) from what the person chose
// here: `selected` for single/multi, `text` for free text. Null when nothing.
export function answerOf(q, draft) {
  if (!draft) return null;
  const base = { v: 1, key: q.key, kind: q.kind, prompt: q.prompt };
  if (q.kind === "text") {
    const text = String(draft.text ?? "").trim();
    return text ? { ...base, selected: [], text } : null;
  }
  const labels = new Set((q.choices ?? []).map((c) => c.label));
  const selected = [...(draft.selected ?? [])].filter((l) => labels.has(l));
  if (!selected.length) return null;
  return { ...base, selected: q.kind === "single" ? selected.slice(0, 1) : selected };
}

// What one Send posts, per asking message: the answers drafted on that
// message's open questions. Words go with the first post (or alone, to the
// latest agent message, when nothing is answered).
export function sendPlan(thread, drafts, words) {
  const messages = thread?.messages ?? [];
  const posts = [];
  for (const m of messages) {
    const questions = (m.questions ?? []).filter(isOpen)
      .map((q) => ({ q, answer: answerOf(q, drafts[`${m.id}/${q.key}`]) }))
      .filter((x) => x.answer)
      .map(({ q, answer }) => ({ key: q.key, revision: q.revision ?? 0, answer }));
    if (questions.length) posts.push({ messageId: m.id, questions });
  }
  const text = String(words ?? "").trim();
  if (posts.length) {
    if (text) posts[posts.length - 1].words = text;
    return posts;
  }
  const lastAgent = [...messages].reverse().find((m) => m.author?.kind === "agent");
  return text && lastAgent ? [{ messageId: lastAgent.id, questions: [], words: text }] : [];
}

// `GET /api/inbox/events?once=1` is a finished text/event-stream: a `hello`
// frame (the next cursor, the server session) and one `record` per change.
export function parseEvents(text) {
  let hello = null;
  const records = [];
  for (const frame of String(text ?? "").split(/\n\n+/)) {
    let event = "message";
    const data = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    if (!data.length) continue;
    let payload;
    try { payload = JSON.parse(data.join("\n")); } catch { continue; }
    if (event === "hello") hello = payload;
    else if (event === "record") records.push(payload);
  }
  return { hello, records };
}

// The thread a change record belongs to (a message's thread, or a question's).
export const recordThread = (r) => r?.thread_id ?? r?.message?.thread_id ?? null;

// Kinds that ask something of the person: questions, and action items they must go do.
const ASKS = new Set(["single", "multi", "text", "action"]);

// The open asks in a batch of change records that haven't been announced yet:
// [{id, prompt, kind, thread, from}]. A question shows up in a message record
// when it's asked and in question records as it changes; only "open" counts, so
// picking or sending an answer never announces it again. Malformed records are
// skipped.
export function newQuestions(records, announced) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(records) ? records : []) {
    if (!r || typeof r !== "object") continue;
    const msg = r.kind === "message" && r.message && typeof r.message === "object" ? r.message : null;
    const qs = r.kind === "question" ? [r.question] : msg && Array.isArray(msg.questions) ? msg.questions : [];
    for (const q of qs) {
      if (!q || typeof q !== "object" || q.state !== "open" || !ASKS.has(q.kind)) continue;
      // A question listed under a message belongs to that message: its own
      // message_id, when it has one, must agree.
      if (msg && q.message_id != null && q.message_id !== msg.id) continue;
      const messageId = msg ? msg.id : q.message_id;
      if (!isMessageId(messageId) || typeof q.key !== "string" || typeof q.prompt !== "string") continue;
      const id = `${messageId}/${q.key}`;
      if (announced.has(id) || seen.has(id)) continue;
      seen.add(id);
      const thread = recordThread(r) ?? msg?.thread_id ?? null;
      const from = msg?.author?.kind === "agent" && typeof msg.author.name === "string" ? msg.author.name : null;
      out.push({ id, prompt: q.prompt, kind: q.kind, thread: isMessageId(thread) ? thread : null, from });
    }
  }
  return out;
}

// One notification for a batch: the question itself when there's one.
export function noticeFor(fresh) {
  const clip = (s) => (s.length > 200 ? `${s.slice(0, 197)}…` : s);
  if (fresh.length === 1) {
    const [q] = fresh;
    const who = q.from ?? "An agent";
    return { title: q.kind === "action" ? `${who} needs you to do something` : `${who} asks you`, body: clip(q.prompt) };
  }
  return { title: `${fresh.length} new questions in your Inbox`, body: clip(fresh[0].prompt) };
}

// A fresh key per action, kept for its retries.
export const newKey = () => `herdr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
