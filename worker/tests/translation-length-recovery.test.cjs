/* eslint-disable @typescript-eslint/no-require-imports -- Node's built-in test runner loads CJS directly. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const { join } = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const src = readFileSync(join(__dirname, "../src/index.ts"), "utf8");
const section = (start, end) => src.slice(src.indexOf(start), src.indexOf(end));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const vmSource = ts.transpile([
  src.match(/^const translationChunkColumns = .+$/m)[0],
  section("const MIN_TRANSLATION_SPLIT_CHARS", "// Checkpointing and heartbeats"),
  section("const xianxiaPrompt", "const worker ="),
  section("async function processTranslationJob(", "async function seedContinuousSuccessor("),
  section("function nextSourceChunk(", "async function loadTranslationMemory("),
  section("function extractTextContent(", "async function refreshModels("),
].join("\n"), { target: ts.ScriptTarget.ES2022 });

function harness({ cursor = 0, length = 500, legacy = false, outcomes = ["length", "stop"] } = {}) {
  const original = "甲".repeat(cursor) + "文".repeat(length - 1) + "。";
  const chapter = {
    id: "chapter", book_id: "book", title: "第一章", source_text: original, translated_text: null,
    translation_cursor: cursor, translation_draft: cursor ? "Phần trước đã dịch." : null,
    translation_title: cursor ? "Chương một" : null,
    translation_error: legacy ? "AI kết thúc bản dịch chưa hoàn tất (length). Checkpoint chưa được lưu; hãy thử lại phần này." : null,
  };
  const job = { id: "job", chapter_id: chapter.id, attempts: 1, status: "running" };
  const chunks = [];
  const requests = [];
  const reservations = [];
  const usage = [];
  const messages = [];
  const runtime = { budget: true, deferred: false };
  const context = vm.createContext({
    TextDecoder, setTimeout, clearTimeout, AI_STREAM_IDLE_TIMEOUT_MS: 1_000, console: { info() {}, warn() {}, error() {} },
    crypto: { randomUUID }, sha256: hash, NonRetriableError: class extends Error {},
    safetyLimits: () => ({ charsPerChapter: 24_000, requestsPerDay: 12, charsPerDay: 12_000, maxTranslationsPerCron: 5 }),
    loadProviderConfigs: () => [{}],
    loadTranslationMemory: async () => null, rememberTranslationMemory: async () => {},
    seedContinuousSuccessor: async () => false, hasReadyTranslationJob: async () => false,
    deferForBudget: async () => { runtime.deferred = true; },
    done: async () => { job.status = "done"; },
    rpc: async (_env, name, args) => {
      if (name === "reserve_ai_budget") { reservations.push(args); return runtime.budget; }
      if (name === "record_ai_token_usage") { usage.push(args); return; }
      throw new Error("Unexpected RPC: " + name);
    },
    openTranslationStream: async (_providers, payload) => {
      requests.push(payload);
      const outcome = outcomes[requests.length - 1];
      assert.ok(outcome, "unexpected provider request");
      const title = payload.messages[1].content.includes("Tiêu đề chương:") ? "TITLE: Chương một\n" : "";
      const prose = outcome === "stop" ? title + "MEMORY: []\n\n" + "Bản dịch đầy đủ. ".repeat(25) : "Bản chưa hết";
      return new Response([
        { choices: [{ delta: { content: prose }, finish_reason: outcome }] },
        { usage: { prompt_tokens: 50, completion_tokens: 200, total_tokens: 250 } },
      ].map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""));
    },
    rest: async (_env, path, opts = {}) => {
      const url = new URL(path, "http://local.test");
      const table = url.pathname.split("/").at(-1);
      const body = opts.body && JSON.parse(opts.body);
      messages.push({ table, body });
      if (table === "books") return [{ owner_id: "owner" }];
      if (table === "app_settings") return [];
      const rows = { chapters: [chapter], translation_jobs: [job], translation_chunks: chunks }[table];
      assert.ok(rows, "unexpected table: " + table);
      if (opts.method === "POST") { chunks.push({ id: randomUUID(), claim_token: null, translated_text: null, ...body }); return null; }
      const selected = rows.filter((row) => [...url.searchParams].every(([column, filter]) => {
        if (filter.startsWith("eq.")) return String(row[column]) === filter.slice(3);
        if (filter === "is.null") return row[column] == null;
        return true;
      }));
      if (opts.method === "PATCH") for (const row of selected) Object.assign(row, body);
      return selected.map((row) => ({ ...row }));
    },
  });
  vm.runInContext(vmSource + "\nglobalThis.run = processTranslationJob; globalThis.pick = findMatchingTranslationChunk; globalThis.split = shorterTranslationChunk;", context);
  return { run: () => { job.status = "running"; return context.run({}, { ...job }, new Map()); }, context, chapter, job, chunks, requests, reservations, usage, runtime, messages };
}

test("length adapts the checkpoint durably; resume saves every source character without saving the partial output", async () => {
  const h = harness({ cursor: 498, outcomes: ["length", "stop", "stop"] });
  const priorDraft = h.chapter.translation_draft;
  assert.equal(await h.run(), true);
  assert.equal(h.chapter.translation_cursor, 498);
  assert.equal(h.chapter.translation_draft, priorDraft);
  assert.equal(h.chunks.length, 1);
  assert.equal(h.chunks[0].source_end, 748);
  assert.equal(h.chunks[0].status, "queued");
  assert.equal(h.chunks[0].translated_text, null);
  assert.equal(h.chunks[0].source_hash, hash(h.chapter.source_text.slice(498, 748)));
  assert.equal(h.usage.length, 1);
  assert.equal(h.requests[0].max_completion_tokens, 560);
  // A manual retry may reset counters, but the range is still learned.
  h.chunks[0].attempts = 0;
  assert.equal(await h.run(), true);
  assert.equal(h.chapter.translation_cursor, 748);
  assert.equal(h.requests[1].max_completion_tokens, 1200);
  assert.match(h.requests[1].messages[1].content, /MEMORY: \[\]/);
  assert.equal(h.requests[1].stream, true);
  await h.run();
  assert.equal(h.job.status, "done");
  assert.equal(h.chapter.translation_status, "ready");
  assert.ok(h.chapter.translated_text.startsWith(priorDraft));
  assert.ok(!h.chapter.translated_text.includes("Bản chưa hết"));
  assert.deepEqual(h.chunks.map((c) => [c.source_start, c.source_end, c.status]), [[498, 748, "done"], [748, 998, "done"]]);
  assert.deepEqual(h.reservations.map((r) => r.p_input_chars), [500, 250, 250]);
});

test("legacy length failures shrink before the first paid call; a denied quota never contacts AI", async () => {
  const h = harness({ cursor: 498, legacy: true, outcomes: [] });
  h.chunks.push({ id: "failed", chapter_id: "chapter", source_start: 498, source_end: 998, source_hash: hash(h.chapter.source_text.slice(498)), status: "failed", attempts: 1, claim_token: null, translated_text: null });
  h.runtime.budget = false;
  assert.equal(await h.run(), false);
  assert.equal(h.requests.length, 0);
  assert.equal(h.runtime.deferred, true);
  assert.equal(h.chunks[0].source_end, 748);
  assert.equal(h.chapter.translation_cursor, 498);
});

test("reconciles a valid completed split in preference to a shorter pending row, ignoring stale hashes", async () => {
  const h = harness({ outcomes: [] });
  h.chunks.push(
    { id: "stale", chapter_id: "chapter", source_start: 0, source_end: 120, source_hash: "old source", status: "done", translated_text: "Không hợp lệ." },
    { id: "pending", chapter_id: "chapter", source_start: 0, source_end: 150, source_hash: hash(h.chapter.source_text.slice(0, 150)), status: "queued" },
    { id: "done", chapter_id: "chapter", source_start: 0, source_end: 200, source_hash: hash(h.chapter.source_text.slice(0, 200)), status: "done", translated_text: "Bản đã lưu.", translated_title: "Chương một" },
  );
  assert.equal(await h.run(), true);
  assert.equal(h.chapter.translation_cursor, 200);
  assert.equal(h.chapter.translation_draft, "Bản đã lưu.");
  assert.equal(h.reservations.length, 0);
  assert.equal(h.requests.length, 0);
});

test("length retries stop once the slice cannot be split safely", async () => {
  const h = harness({ outcomes: ["length", "length", "length"] });
  assert.equal(await h.run(), true);
  assert.equal(await h.run(), true);
  await assert.rejects(h.run(), /chạm giới hạn đầu ra/);
  assert.equal(h.chunks[0].source_end, 125);
  assert.equal(h.chapter.translation_cursor, 0);
  assert.equal(h.chapter.translated_text, null);
  assert.equal(h.reservations.length, 3);
});

test("splits on a nearby sentence boundary and not inside a surrogate pair", () => {
  const { context } = harness();
  assert.equal(context.split("文".repeat(224) + "。”" + "文".repeat(274)).length, 226);
  const text = "文".repeat(249) + "𠀀" + "文".repeat(249);
  assert.equal(context.split(text).endsWith("𠀀"), true);
  assert.equal(context.split("文".repeat(239)), null);
});

test("TokenRouter DeepSeek uses non-thinking Chat and one output cap, other routes retain Responses", async () => {
  const calls = [];
  const api = src.slice(src.indexOf("function isOpenRouterBaseUrl("), src.indexOf("async function fetchWithStreamStartDeadline("));
  const sandbox = {
    URL, Response, extractTextContent: String,
    fetchWithStreamStartDeadline: async (url, headers, data) => {
      calls.push({ url, data });
      return new Response("ok");
    },
  };
  vm.runInNewContext(ts.transpile(api, {target: ts.ScriptTarget.ES2022}), sandbox);
  const provider = {baseUrl: "https://api.tokenrouter.com/v1/", model: "deepseek/deepseek-v4.1-flash-1214-free", apiKey: "test"};
  const body = {messages: [{role: "user", content: "test"}], stream: true, max_completion_tokens: 560};
  await sandbox.openTranslationStream([provider], body);
  assert.equal(calls[0].url, provider.baseUrl + "chat/completions");
  assert.equal(calls[0].data.max_tokens, 2048);
  assert.equal(calls[0].data.thinking.type, "disabled");
  assert.equal(calls[0].data.max_completion_tokens, undefined);
  await sandbox.openTranslationStream([{...provider,model:"other"}], body);
  assert.equal(calls[1].url, provider.baseUrl + "responses");
  assert.equal(calls[1].data.max_output_tokens, 560);
});
