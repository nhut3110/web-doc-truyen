interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  AI_BASE_URL: string;
  AI_API_KEY: string;
  VAULT_ENCRYPTION_KEY?: string;
  SIGNUP_SECRET: string;
  ALLOW_SIGNUP?: string;
  CRAWL_BRIDGE_URL: string;
  CRAWL_BRIDGE_SECRET: string;
  AI_SAFETY_MODE?: string;
  TRANSLATION_QUEUE: { send(message: { kind: "translation" | "crawl" }): Promise<void> };
}
interface ScheduledEvent { readonly cron: string; readonly scheduledTime: number; }
interface ExecutionContext { waitUntil(promise: Promise<unknown>): void; }
interface TranslationQueueMessage { body?: { kind?: "translation" | "crawl" }; ack(): void; }
interface TranslationQueueBatch { messages: TranslationQueueMessage[]; }

// Liveness limits, not a total translation deadline. The provider can take a
// while to open a healthy SSE stream when busy; after that only a truly silent
// stream is rejected.
// Some providers legitimately need a longer first-token/thinking gap on a
// dense xianxia passage. These are liveness limits, not UX deadlines: cutting
// a healthy slow stream at 20–25 seconds was creating avoidable retries.
const AI_STREAM_START_TIMEOUT_MS = 45_000;
const AI_STREAM_IDLE_TIMEOUT_MS = 45_000;
// A healthy stream writes a heartbeat at least every five seconds and its
// reader aborts after 45 seconds without a token. Two minutes is therefore a
// recovery window, not a normal translation duration.
const TRANSLATION_STALE_AFTER_MS = 2 * 60_000;
// Queue delivery between checkpoints is the dominant latency when the model
// is healthy. A fast first checkpoint may take one more slice in the same
// consumer; a slow one yields immediately so it never becomes a long worker.
const FAST_CHECKPOINT_WINDOW_MS = 22_000;
const MAX_CHECKPOINTS_PER_QUEUE_RUN = 2;
// Initial attempt plus four checkpoint-resume recoveries. The cap is per
// checkpoint (it resets only after a durable slice), and the daily request /
// character budget remains the hard circuit breaker against provider loops.
const MAX_TRANSIENT_TRANSLATION_ATTEMPTS = 5;
const MIN_TRANSLATION_SPLIT_CHARS = 120;
const NORMAL_COMPLETION_TOKENS = 560;
const RECOVERY_COMPLETION_TOKENS = 1_200;
const AI_STREAM_USAGE_GRACE_MS = 1_000;
// Checkpointing and heartbeats must never outlive the Worker invocation. If
// PostgREST stalls, fail this slice, release the lease, and resume from the
// durable cursor instead of holding a chapter in “Đang dịch” indefinitely.
const SUPABASE_REQUEST_TIMEOUT_MS = 12_000;
const CRAWL_EVERY_12_HOURS_CRON = "0 10,22 * * *";
// This is intentionally separate from the five-minute queue wake. It only
// inspects durable job heartbeats and emits work when it actually recovers a
// stale checkpoint; it never contacts an AI provider or refreshes models.
const TRANSLATION_STALE_REAPER_CRON = "* * * * *";
const SIGNUP_SECRET_MIN_LENGTH = 32;
const SIGNUP_WINDOW_MS = 15 * 60_000;
const SIGNUP_ATTEMPT_LIMIT = 5;
const signupAttempts = new Map<string, { count: number; startedAt: number }>();

type CrawlJob = { id: string; book_id: string; kind: "import" | "prefetch" | "backfill"; start_url: string | null; max_chapters: number; attempts: number; chapters_added: number };
type CrawlDiagnostic = { source?: string; stage?: string; host?: string; path?: string; status?: number; durationMs?: number; responseBytes?: number; contentType?: string; error?: string };
class CrawlFailure extends Error {
  constructor(message: string, readonly diagnostics: CrawlDiagnostic[] = []) { super(message); }
}
type TranslationJob = { id: string; chapter_id: string; attempts: number };
type TranslationChunk = {
  id: string;
  chapter_id: string;
  source_start: number;
  source_end: number;
  source_hash: string;
  status: "queued" | "running" | "done" | "failed";
  attempts: number;
  claim_token: string | null;
  translated_text: string | null;
  translated_title: string | null;
};
const translationChunkColumns = "id,chapter_id,source_start,source_end,source_hash,status,attempts,claim_token,translated_text,translated_title";
type TranslationChapter = {
  id: string;
  title: string;
  chapter_number: number | null;
  source_text: string | null;
  translated_text: string | null;
  translation_draft: string | null;
  translation_raw_draft: string | null;
  translation_repair_attempts: number | null;
  translation_cursor: number | null;
  translation_error: string | null;
  translation_title: string | null;
  book_id: string;
};
type Chapter = { externalId: string; number: number | null; title: string; novelTitle: string; sourceUrl: string; sourceText: string; contentHash: string; nextUrl: string | null };
type TokenUsage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
type ProviderConfig = { baseUrl: string; apiKey: string; model: string };
type VaultRow = { id: string; owner_id: string; priority: number; base_url: string; model: string; api_key_ciphertext: string; api_key_iv: string; enabled: boolean };
type TranslationMemoryKind = "person" | "place" | "faction" | "technique" | "artifact" | "realm" | "term";
type TranslationMemoryTerm = { source_term: string; translated_term: string; locked: boolean; kind: TranslationMemoryKind; seen_count: number };
type TranslationMemoryCandidate = { source: string; translation: string; kind: TranslationMemoryKind };
class NonRetriableError extends Error {}
type SafetyLimits = { requestsPerDay: number; charsPerDay: number; charsPerChapter: number; maxTranslationsPerCron: number };
function safetyLimits(env: Env): SafetyLimits {
  // Strict is the default for initial QC. Change only this Worker variable to `normal` later.
  return env.AI_SAFETY_MODE === "normal"
    ? { requestsPerDay: 120, charsPerDay: 1_200_000, charsPerChapter: 80_000, maxTranslationsPerCron: 5 }
    : { requestsPerDay: 12, charsPerDay: 120_000, charsPerChapter: 24_000, maxTranslationsPerCron: 5 };
}

const xianxiaPrompt = `Bạn dịch tiểu thuyết huyền huyễn/tu tiên Trung Quốc sang tiếng Việt như bản truyện đã biên tập.
Dịch đủ mọi câu, đoạn, thoại, tên riêng và chi tiết; không tóm tắt hay thêm bớt. Không để sót bất kỳ chữ Hán nào.
Văn tự nhiên, sắc sảo, đúng vai vế; dùng Hán-Việt nhất quán và không đảo thứ tự từ ghép: 神尸 = Thần Thi, 无头神尸 = Vô Đầu Thần Thi, 尸神 = Thi Thần, 剑魂 = Kiếm Hồn, 神尊 = Thần Tôn, 魔宗 = Ma Tông, 丹田 = Đan Điền.
Tên người, gia tộc/tông môn, địa danh, cảnh giới, công pháp/chiêu thức và pháp bảo là thực thể cố định. Khi đã có Canon, phải dùng chính xác từng chữ và đúng thứ tự của Canon ở mọi lần xuất hiện; không tự đổi biến thể, đảo từ hay Việt hoá khác đi. Canon là quy tắc tuyệt đối: nếu nguyên văn khớp một dòng Canon thì phải chép đúng vế Việt của dòng đó, không được tự dịch lại. Khi nhiều dòng cùng khớp, ưu tiên dòng nguồn dài nhất (tên đầy đủ), không ghép hay thay bằng từ ngắn hơn.
Không dùng Markdown, JSON, lời dẫn hoặc giải thích.`;

const outputLanguageGuard = `Trước khi gửi từng phần, tự rà soát đầu ra: chỉ xuất tiếng Việt tự nhiên. Tuyệt đối không chép lại bất kỳ chữ Hán nào, kể cả tên người, địa danh, công pháp, câu thoại, chú thích hay trích dẫn. Hãy chuyển tên riêng sang Hán-Việt; nếu không chắc, vẫn phải phiên âm Hán-Việt thay vì để nguyên chữ Hán.`;

const memoryFormat = `MEMORY: [{"source":"từ Hán mới","translation":"bản Việt/Hán-Việt","kind":"person"}] (tối đa 3; kind phải là đúng một trong person, place, faction, technique, artifact, realm, term. Chỉ lưu thực thể/canon dài hạn: ưu tiên tên người, gia tộc/tông môn, công pháp/chiêu thức, pháp bảo, địa danh và cảnh giới; không ghi từ phổ thông, động từ hay cụm miêu tả chung. Không có ghi []).`;
const focusedMemoryFormat = `MEMORY: [{"source":"từ Hán mới","translation":"bản Việt/Hán-Việt","kind":"artifact"}] (tối đa 5; kind phải là đúng một trong person, place, faction, technique, artifact, realm, term. Nếu đoạn có nhân vật, pháp bảo, binh khí, công pháp, chiêu thức, tông môn/gia tộc, địa danh hoặc cảnh giới chưa nằm trong Canon, bắt buộc ghi các thực thể mới quan trọng nhất vào MEMORY — đặc biệt không bỏ sót tên nhân vật mới. Ưu tiên person, artifact và technique trước term. Không ghi từ phổ thông, động từ hay cụm miêu tả chung. Không có thực thể mới ghi []).`;
const firstChunkFormat = `Đúng 3 phần: "TITLE: <tiêu đề Việt>", dòng "${focusedMemoryFormat}", một dòng trống rồi nội dung. MEMORY là metadata nội bộ duy nhất được phép có chữ Hán; không lặp lại trong nội dung.`;
const continuationChunkFormat = `Đúng 2 phần: dòng "${focusedMemoryFormat}", một dòng trống rồi phần nội dung dịch nối tiếp. Không TITLE, không lặp lại phần trước.`;

function translationOutputFormat(cursor: number, recoveringLength: boolean) {
  if (!recoveringLength) return cursor === 0 ? firstChunkFormat : continuationChunkFormat;
  // Keep using the established canon. Only skip generating NEW memory on
  // this slice, so metadata cannot crowd out prose in a tight output budget.
  return `${cursor === 0 ? 'Dòng đầu: "TITLE: <tiêu đề Việt>". ' : "Không TITLE. "}` +
    'Tiếp theo ghi đúng "MEMORY: []", một dòng trống rồi dịch đầy đủ đoạn gốc. Không lặp lại phần trước.';
}

const hanzi = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;

function isTranslationTooShort(content: string, sourceText: string) {
  const sourceLength = sourceText.replace(/\s/g, "").length;
  const translationLength = content.replace(/\s/g, "").length;
  return sourceLength >= 250 && translationLength < sourceLength * 0.35;
}

function validateContent(content: string, sourceText: string) {
  if (hanzi.test(content)) throw new Error("AI còn để sót chữ Hán trong bản dịch. Checkpoint không được lưu.");
  if (isTranslationTooShort(content, sourceText)) throw new Error("Bản dịch ngắn bất thường, có thể đã bị lược đoạn. Checkpoint không được lưu.");
  // Only flag an unfinished Vietnamese sentence when the original slice
  // itself ends at a sentence boundary. Some source slices legitimately end
  // mid-sentence (the hard 500-character boundary), so do not reject those.
  const original = sourceText.trim().replace(/[”’」』》）)\]]+$/u, "");
  const translated = content.trim().replace(/[”’」』》）)\]"']+$/u, "");
  if (content.length >= 200 && /[。！？.!?…]$/u.test(original) && !/[.!?…:;。！？]$/u.test(translated)) {
    throw new NonRetriableError("Bản dịch có dấu hiệu bị cắt giữa câu; checkpoint chưa được lưu. Hãy thử lại phần này.");
  }
}

function hasHanzi(value: string) { return hanzi.test(value); }

function residualHanziSpans(title: string, content: string) {
  const combined = `${title}\n${content}`;
  const spans = [...combined.matchAll(/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]+/gu)];
  const unique = new Map<string, string>();
  for (const match of spans) {
    if (!unique.has(match[0])) {
      const start = match.index ?? 0;
      unique.set(match[0], combined.slice(Math.max(0, start - 28), Math.min(combined.length, start + match[0].length + 28)).replace(/\s+/g, " "));
    }
  }
  return [...unique].map(([source, context]) => ({ source, context }));
}

function applyResidualHanziFixes(title: string, content: string, spans: ReturnType<typeof residualHanziSpans>, response: string) {
  const normalized = response.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  let replacements: unknown;
  try { replacements = JSON.parse(normalized); } catch {
    // Some providers surround an otherwise valid JSON array with commentary.
    // Extract only a balanced JSON array; the strict checks below still apply.
    const start = normalized.indexOf("[");
    const end = start < 0 ? -1 : jsonArrayEnd(normalized, start);
    try { replacements = end < 0 ? null : JSON.parse(normalized.slice(start, end)); } catch { replacements = null; }
    if (!replacements) throw new Error("AI trả bản vá chữ Hán không đúng định dạng. Checkpoint được giữ; lần thử tiếp sẽ dịch lại phần chưa hoàn tất.");
  }
  if (!Array.isArray(replacements) || replacements.length !== spans.length || replacements.some((value) => typeof value !== "string" || !value.trim() || hasHanzi(value) || value.length > 80)) {
    throw new Error("AI chưa sửa hết các cụm chữ Hán. Checkpoint được giữ để thử lại thủ công.");
  }
  let fixedTitle = title;
  let fixedContent = content;
  for (const [index, span] of spans.entries()) {
    const replacement = (replacements[index] as string).trim();
    const replaceWithSpacing = (value: string) => value.replaceAll(span.source, (_match, offset: number, whole: string) => {
      const before = whole[offset - 1] ?? "";
      const after = whole[offset + span.source.length] ?? "";
      const leftSpace = /\p{Script=Latin}/u.test(before) && /\p{Script=Latin}/u.test(replacement[0] ?? "") ? " " : "";
      const rightSpace = /\p{Script=Latin}/u.test(after) && /\p{Script=Latin}/u.test(replacement.at(-1) ?? "") ? " " : "";
      return `${leftSpace}${replacement}${rightSpace}`;
    });
    fixedTitle = replaceWithSpacing(fixedTitle);
    fixedContent = replaceWithSpacing(fixedContent);
  }
  if (hasHanzi(fixedTitle) || hasHanzi(fixedContent)) throw new Error("Bản vá vẫn còn chữ Hán. Checkpoint được giữ để thử lại thủ công.");
  return { title: fixedTitle, content: fixedContent };
}

function validateTitle(title: string) {
  if (!title || hasHanzi(title) || /(?:MEMORY\s*:|"source"\s*:|"translation"\s*:)/i.test(title)) throw new Error("AI trả tiêu đề chưa hợp lệ. Checkpoint không được lưu.");
}

// Find the end of a JSON array without mistaking brackets inside JSON strings
// for structure. -1 means incomplete or malformed and must not be displayed.
function jsonArrayEnd(value: string, start: number) {
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; i < value.length; i++) {
    const char = value[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "[") depth++;
    else if (char === "]" && --depth === 0) return i + 1;
  }
  return -1;
}

function parseStreamingTranslation(value: string) {
  const normalized = value.trim().replace(/^```\w*\s*/i, "").replace(/\s*```$/i, "");
  // Metadata is emitted as separate lines, often with a blank line between
  // TITLE and MEMORY. Splitting at the first blank line used to make MEMORY
  // look like reader-facing prose. Aside from flashing in the UI, its Hanzi
  // then tripped the content validator and needlessly failed the checkpoint.
  let remaining = normalized;
  const titleMatch = remaining.match(/^TITLE\s*:\s*(.+?)(?:\r?\n|$)/i);
  const title = titleMatch?.[1]?.trim().replace(/^<([^<>\n]+)>$/, "$1").trim() ?? "";
  if (titleMatch) remaining = remaining.slice(titleMatch[0].length);
  // Do not require perfectly formatted JSON to hide an in-progress metadata
  // line from streaming drafts. Only a completed JSON array is persisted as
  // memory candidates below.
  const memories: TranslationMemoryCandidate[] = [];
  let memoryPrefix: RegExpMatchArray | null;
  while ((memoryPrefix = remaining.match(/^(?:\r?\n)*MEMORY\s*:\s*/i))) {
    const start = memoryPrefix[0].length;
    if (remaining[start] === "[") {
      const end = jsonArrayEnd(remaining, start);
      if (end < 0) return { title, content: "", memories: [] as TranslationMemoryCandidate[] };
      memories.push(...parseMemoryCandidates(remaining.slice(start, end)));
      remaining = remaining.slice(end);
    } else {
      remaining = remaining.slice(start).replace(/^[^\r\n]*(?:\r?\n|$)/, "");
    }
  }
  const content = remaining.trim();
  return { title, content, memories: memories.slice(0, 5) };
}

function parseMemoryCandidates(value: string | undefined): TranslationMemoryCandidate[] {
  if (!value) return [];
  try {
    const rows = JSON.parse(value) as unknown;
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row) => {
      if (!row || typeof row !== "object") return [];
      const source = "source" in row && typeof row.source === "string" ? row.source.trim() : "";
      const translation = "translation" in row && typeof row.translation === "string" ? row.translation.trim() : "";
      const kind = "kind" in row && typeof row.kind === "string" ? row.kind : "term";
      return source && translation && isTranslationMemoryKind(kind) ? [{ source, translation, kind }] : [];
    }).slice(0, 5);
  } catch {
    return [];
  }
}

function isTranslationMemoryKind(value: string): value is TranslationMemoryKind {
  return ["person", "place", "faction", "technique", "artifact", "realm", "term"].includes(value);
}

function clampLimit(value: number | null | undefined, fallback: number, min: number, max: number) {
  if (value == null || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

const worker = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/signup" && request.method === "POST") return signup(request, env);
    if (url.pathname === "/provider-vault" && request.method === "POST") {
      if (!env.CRAWL_BRIDGE_SECRET || !constantTimeEqual(request.headers.get("x-crawl-bridge-secret") ?? "", env.CRAWL_BRIDGE_SECRET)) return new Response("Not found", { status: 404 });
      return providerVault(request, env);
    }
    // The reader's server route invokes this only after it has atomically put
    // a chapter into the DB queue. The shared server secret means a public
    // Worker URL alone cannot spend AI budget or start arbitrary work.
    if (url.pathname === "/run" && request.method === "POST") {
      if (!env.CRAWL_BRIDGE_SECRET || !constantTimeEqual(request.headers.get("x-crawl-bridge-secret") ?? "", env.CRAWL_BRIDGE_SECRET)) return new Response("Not found", { status: 404 });
      await enqueueTranslationWork(env);
      return json({ accepted: true }, 202);
    }
    // Source-only manual crawl wake. Keep this separate from /run so a
    // crawler button can never spend AI quota as a side effect.
    if (url.pathname === "/run-crawl" && request.method === "POST") {
      if (!env.CRAWL_BRIDGE_SECRET || !constantTimeEqual(request.headers.get("x-crawl-bridge-secret") ?? "", env.CRAWL_BRIDGE_SECRET)) return new Response("Not found", { status: 404 });
      await enqueueCrawlWork(env);
      return json({ accepted: true }, 202);
    }
    // This uses the exact same scheduler function as the 12-hour Cron trigger.
    // It is intentionally secret-protected so the owner can verify or run a
    // source-only catch-up without waiting until the next scheduled window.
    if (url.pathname === "/run-crawl-schedule" && request.method === "POST") {
      if (!env.CRAWL_BRIDGE_SECRET || !constantTimeEqual(request.headers.get("x-crawl-bridge-secret") ?? "", env.CRAWL_BRIDGE_SECRET)) return new Response("Not found", { status: 404 });
      await scheduleCrawlJobs(env);
      return json({ accepted: true, scheduled: true }, 202);
    }
    return new Response("Not found", { status: 404 });
  },
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    // Crawling and translation are intentionally isolated. The 12-hour crawl
    // only queues source-only work; it never invokes the AI provider.
    if (event.cron === CRAWL_EVERY_12_HOURS_CRON) {
      ctx.waitUntil(scheduleCrawlJobs(env));
      return;
    }
    if (event.cron === TRANSLATION_STALE_REAPER_CRON) {
      ctx.waitUntil(recoverStaleTranslations(env).then(async (recovered) => {
        // Only a genuinely stale checkpoint creates a queue message. The
        // once-per-minute reaper is therefore a cheap DB liveness check, not
        // a stream/model polling loop and cannot consume translation quota on
        // an otherwise healthy reader.
        if (recovered) await wakeNextTranslationChunk(env);
      }));
      return;
    }
    // The frequent schedule is only a durable queue wake for pending work.
    ctx.waitUntil(enqueueTranslationWork(env));
  },
  async queue(batch: TranslationQueueBatch, env: Env) {
    for (const message of batch.messages) {
      try {
        // A consumer owns this event until the checkpoint has persisted. This
        // is deliberately not waitUntil(), so a healthy stream is not killed
        // when the HTTP wake request has already returned.
        if (message.body?.kind === "crawl") {
          console.info("Crawl queue consumer started");
          await runCrawlQueue(env);
          console.info("Crawl queue consumer completed");
        } else {
          console.info("Translation queue consumer started");
          await runQueue(env, 1);
          console.info("Translation queue consumer completed");
        }
      } catch (error) {
        console.error("Queue consumer failed", error instanceof Error ? error.message : "unknown error");
      }
      // Job state is durable in Supabase. Do not let infrastructure retries
      // replay an upstream call after a provider may already have charged it.
      message.ack();
    }
  },
};

export default worker;

async function signup(request: Request, env: Env) {
  try {
    // This reader normally has a single owner. Re-opening registration now
    // requires an intentional Worker setting instead of leaving a permanent
    // public route that could be brute-forced into an AI-consuming account.
    if (env.ALLOW_SIGNUP !== "true") return json({ error: "Đăng ký hiện đang được khóa bởi chủ hệ thống." }, 403);
    if (!env.SIGNUP_SECRET || env.SIGNUP_SECRET.length < SIGNUP_SECRET_MIN_LENGTH) {
      return json({ error: "Secret tạo tài khoản trên server chưa đạt mức an toàn." }, 503);
    }
    if (!allowSignupAttempt(request)) return json({ error: "Có quá nhiều lần thử tạo tài khoản. Hãy đợi 15 phút." }, 429);
    const { email, password, secretCode } = await request.json() as { email?: string; password?: string; secretCode?: string };
    const normalizedEmail = email?.trim().toLowerCase();
    if (!normalizedEmail || !password || !secretCode) return json({ error: "Điền đủ email, mật khẩu và secret code." }, 400);
    if (!constantTimeEqual(secretCode, env.SIGNUP_SECRET)) return json({ error: "Secret code không hợp lệ." }, 403);
    if (password.length < 10) return json({ error: "Mật khẩu cần ít nhất 10 ký tự." }, 400);
    const response = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/users`, {
      method: "POST", headers: adminHeaders(env), body: JSON.stringify({ email: normalizedEmail, password, email_confirm: true }),
    });
    const data = await response.json() as { id?: string; msg?: string; message?: string };
    if (!response.ok || !data.id) return json({ error: data.msg ?? data.message ?? "Không thể tạo tài khoản." }, response.status === 422 ? 409 : 400);
    await rest(env, "/rest/v1/app_users", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ user_id: data.id, enabled: true }) });
    return json({ ok: true });
  } catch {
    return json({ error: "Không thể tạo tài khoản." }, 400);
  }
}

function allowSignupAttempt(request: Request) {
  // The Worker is still protected by an intentionally long signup secret.
  // This inexpensive per-isolate throttle blocks the common same-IP guessing
  // burst without persisting an attacker-controlled log table in Supabase.
  const key = request.headers.get("cf-connecting-ip") ?? "unknown";
  const now = Date.now();
  const previous = signupAttempts.get(key);
  if (!previous || now - previous.startedAt >= SIGNUP_WINDOW_MS) {
    signupAttempts.set(key, { count: 1, startedAt: now });
    return true;
  }
  if (previous.count >= SIGNUP_ATTEMPT_LIMIT) return false;
  previous.count += 1;
  return true;
}

async function providerVault(request: Request, env: Env) {
  try {
    const body = await request.json() as { action?: string; ownerId?: string; providerId?: string; enabled?: boolean; baseUrl?: string; apiKey?: string; model?: string; priority?: number };
    if (!body.ownerId) return json({ error: "Thiếu user." }, 400);
    if (body.action === "list") {
      const rows = await rest<Array<Pick<VaultRow, "id" | "priority" | "base_url" | "model" | "enabled">>>(env, `/rest/v1/ai_provider_vaults?owner_id=eq.${body.ownerId}&select=id,priority,base_url,model,enabled&order=priority.asc`);
      return json({ providers: rows.map((row) => ({ id: row.id, priority: row.priority, baseUrl: row.base_url, model: row.model, enabled: row.enabled })) });
    }
    if ((body.action === "set-enabled" || body.action === "delete") && !body.providerId) return json({ error: "Không tìm thấy provider." }, 400);
    const providerFilter = `id=eq.${encodeURIComponent(body.providerId ?? "")}&owner_id=eq.${body.ownerId}`;
    if (body.action === "set-enabled") {
      if (typeof body.enabled !== "boolean") return json({ error: "Trạng thái provider không hợp lệ." }, 400);
      await rest(env, `/rest/v1/ai_provider_vaults?${providerFilter}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ enabled: body.enabled, updated_at: new Date().toISOString() }) });
      return json({ ok: true });
    }
    if (body.action === "set-priority") {
      const priority = body.priority === 2 || body.priority === 3 ? body.priority : 1;
      const rows = await rest<VaultRow[]>(env, `/rest/v1/ai_provider_vaults?owner_id=eq.${body.ownerId}&select=id,owner_id,priority,base_url,model,api_key_ciphertext,api_key_iv,enabled&order=priority.asc`);
      const selected = rows.find((row) => row.id === body.providerId);
      if (!selected) return json({ error: "Provider không còn tồn tại." }, 404);
      if (selected.priority === priority) return json({ ok: true });
      const displaced = rows.find((row) => row.priority === priority);
      if (!displaced) {
        await rest(env, `/rest/v1/ai_provider_vaults?${providerFilter}`, { method: "PATCH", body: JSON.stringify({ priority, updated_at: new Date().toISOString() }) });
        return json({ ok: true });
      }
      // PostgREST cannot atomically swap a unique column without a dedicated
      // SQL function. Delete and reinsert just these two ciphertext rows; both
      // copies remain only in Worker memory during the tiny swap window.
      const ids = [selected.id, displaced.id].map(encodeURIComponent).join(",");
      await rest(env, `/rest/v1/ai_provider_vaults?owner_id=eq.${body.ownerId}&id=in.(${ids})`, { method: "DELETE" });
      const now = new Date().toISOString();
      await rest(env, "/rest/v1/ai_provider_vaults", { method: "POST", body: JSON.stringify([
        { ...selected, priority, updated_at: now },
        { ...displaced, priority: selected.priority, updated_at: now },
      ]) });
      return json({ ok: true });
    }
    if (body.action === "delete") {
      await rest(env, `/rest/v1/ai_provider_vaults?${providerFilter}`, { method: "DELETE", headers: { Prefer: "return=representation" } });
      return json({ ok: true });
    }
    const baseUrl = normalizeProviderUrl(body.baseUrl);
    if (!body.apiKey) return json({ error: "Nhập API key." }, 400);
    const models = await fetchProviderModels(baseUrl, body.apiKey);
    if (body.action === "probe") return json({ models });
    if (body.action !== "save" || !body.model || !models.includes(body.model)) return json({ error: "Chọn model hợp lệ từ provider." }, 400);
    const priority = body.priority === 2 || body.priority === 3 ? body.priority : 1;
    const encrypted = await encryptVaultSecret(env, body.apiKey);
    await rest(env, "/rest/v1/ai_provider_vaults?on_conflict=owner_id,priority", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify({ owner_id: body.ownerId, priority, base_url: baseUrl, model: body.model, api_key_ciphertext: encrypted.ciphertext, api_key_iv: encrypted.iv, enabled: true, updated_at: new Date().toISOString(), last_error: null }) });
    return json({ ok: true, models });
  } catch (error) {
    return json({ error: error instanceof Error ? error.message : "Không thể cấu hình provider." }, 400);
  }
}

function normalizeProviderUrl(value: string | undefined) {
  const url = new URL(value?.trim() ?? "");
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") throw new Error("Provider phải dùng HTTPS.");
  return url.toString().replace(/\/$/, "");
}
async function fetchProviderModels(baseUrl: string, apiKey: string) {
  const response = await fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${apiKey}` } });
  const payload = await response.json().catch(() => null) as { data?: Array<{ id?: string }>; error?: { message?: string } } | null;
  if (!response.ok) throw new Error(payload?.error?.message ?? `Provider HTTP ${response.status}.`);
  const models = (payload?.data ?? []).map((item) => item.id).filter((id): id is string => Boolean(id));
  if (!models.length) throw new Error("Provider không trả model nào.");
  return models;
}
async function vaultKey(env: Env) {
  if (!env.VAULT_ENCRYPTION_KEY) throw new Error("Provider vault chưa được bật trên Worker.");
  const raw = Uint8Array.from(atob(env.VAULT_ENCRYPTION_KEY), (char) => char.charCodeAt(0));
  if (raw.byteLength !== 32) throw new Error("VAULT_ENCRYPTION_KEY phải là base64 của 32 bytes.");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
function bytesToBase64(value: Uint8Array) { let text = ""; for (const byte of value) text += String.fromCharCode(byte); return btoa(text); }
function base64ToBytes(value: string) { return Uint8Array.from(atob(value), (char) => char.charCodeAt(0)); }
async function encryptVaultSecret(env: Env, value: string) { const iv = crypto.getRandomValues(new Uint8Array(12)); const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await vaultKey(env), new TextEncoder().encode(value)); return { ciphertext: bytesToBase64(new Uint8Array(cipher)), iv: bytesToBase64(iv) }; }
async function decryptVaultSecret(env: Env, ciphertext: string, iv: string) { const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64ToBytes(iv) }, await vaultKey(env), base64ToBytes(ciphertext)); return new TextDecoder().decode(plain); }

async function runQueue(env: Env, maxTranslations = Number.POSITIVE_INFINITY) {
  const limits = safetyLimits(env);
  const translationsByOwner = new Map<string, number>();
  const recoveredStaleCheckpoint = await recoverStaleTranslations(env);
  // A cancelled/expired job used to leave the chapter labelled "queued" even
  // though nothing could ever claim it. Reconcile that display state before
  // accepting any new reader work; this never queues or calls the provider.
  await rpc(env, "reconcile_translation_states");
  await refreshModels(env).catch((error) => console.error("Model refresh failed", error instanceof Error ? error.message : "Unknown provider error"));
  // Recovery only changes durable state. Send a fresh queue message so the
  // checkpoint resumes promptly rather than waiting for the next five-minute
  // Cron tick; the attempts ceiling still bounds this to one automatic retry.
  if (recoveredStaleCheckpoint) await wakeNextTranslationChunk(env);
  for (let count = 0; count < 1; count += 1) {
    const [job] = await rpc<CrawlJob[]>(env, "claim_crawl_job");
    if (!job) break;
    const continuation = await processCrawlJob(env, job).catch(async (error) => {
      console.error("Crawl job failed", { jobId: job.id, bookId: job.book_id, attempt: job.attempts, error: safeCrawlError(error), diagnostics: crawlDiagnostics(error).slice(0, 8) });
      await handleFailure(env, "crawl_jobs", job.id, job.attempts, error);
      return false;
    });
    // A backfill is deliberately capped to three pages per queue event, but
    // continues immediately in a fresh event until the source has no next
    // chapter. This keeps each fetch bounded without waiting for the next
    // five-minute translation wake.
    if (continuation) await enqueueCrawlWork(env);
  }
  // A full chapter is deliberately checkpointed, but paying a fresh Queue
  // dispatch for every tiny fast slice made reading take minutes. Process a
  // second slice only when the first one completed inside the fast window;
  // slow streams still yield after one slice and retain their durable cursor.
  const translationRunStartedAt = Date.now();
  const checkpointLimit = Math.min(MAX_CHECKPOINTS_PER_QUEUE_RUN, limits.maxTranslationsPerCron, maxTranslations);
  for (let count = 0; count < checkpointLimit; count += 1) {
    if (count > 0 && Date.now() - translationRunStartedAt > FAST_CHECKPOINT_WINDOW_MS) break;
    // Do not call the legacy SQL claimant here. Older Supabase installations
    // hard-coded a three-minute stale cutoff inside that RPC and could mark a
    // healthy, slow SSE stream failed mid-checkpoint. This claimant uses the
    // Worker’s explicit heartbeat policy instead.
    const job = await claimTranslationJob(env);
    if (!job) break;
    let continuation = false;
    try {
      continuation = await processTranslationJob(env, job, translationsByOwner).catch((error) => handleFailure(env, "translation_jobs", job.id, job.attempts, error));
    } finally {
      // Released after every durable checkpoint. A killed invocation simply
      // lets SQL expire this short lease instead of multiplying streams.
      await rpc(env, "release_translation_worker_lease", { p_job_id: job.id }).catch((error) => console.error("Translation lease release failed", error instanceof Error ? error.message : "unknown error"));
    }
    // A terminal failure must not strand a later ready chapter behind it.
    // `hasReadyTranslationJob` also keeps deferrals (budget / future schedule)
    // quiet, so this cannot turn a failed checkpoint into a wake-loop or an
    // extra provider attempt.
    if (continuation || await hasReadyTranslationJob(env)) await wakeNextTranslationChunk(env);
  }
}

type TranslationJobWithOwner = TranslationJob & { chapters: { books: { owner_id: string } | Array<{ owner_id: string }> } | Array<{ books: { owner_id: string } | Array<{ owner_id: string }> }> };

function firstRelation<T>(value: T | T[] | null | undefined): T | null {
  return Array.isArray(value) ? value[0] ?? null : value ?? null;
}

async function claimTranslationJob(env: Env): Promise<TranslationJob | null> {
  // `attempts` is incremented by the conditional claim below. Omitting it
  // serializes `undefined + 1` as null, which violates the DB constraint and
  // leaves an otherwise eligible checkpoint stuck in queued forever.
  const candidates = await rest<TranslationJobWithOwner[]>(env, "/rest/v1/translation_jobs?status=eq.queued&next_run_at=lte.now()&select=id,chapter_id,attempts,chapters!inner(books!inner(owner_id))&order=priority.desc,created_at&limit=8");
  for (const candidate of candidates) {
    const chapter = firstRelation(candidate.chapters);
    const book = firstRelation(chapter?.books);
    const ownerId = book?.owner_id;
    if (!ownerId || !await acquireTranslationLease(env, ownerId)) continue;
    let claimed: TranslationJob | null = null;
    try {
      const cutoff = new Date(Date.now() - TRANSLATION_STALE_AFTER_MS).toISOString();
      const active = await rest<TranslationJobWithOwner[]>(env, `/rest/v1/translation_jobs?status=eq.running&locked_at=gte.${encodeURIComponent(cutoff)}&select=id,chapter_id,chapters!inner(books!inner(owner_id))&limit=20`);
      const hasActiveOwner = active.some((job) => firstRelation(firstRelation(job.chapters)?.books)?.owner_id === ownerId);
      if (hasActiveOwner) continue;
      const rows = await rest<TranslationJob[]>(env, `/rest/v1/translation_jobs?id=eq.${candidate.id}&status=eq.queued`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ status: "running", locked_at: new Date().toISOString(), attempts: candidate.attempts + 1 }) });
      claimed = rows[0] ?? null;
      return claimed;
    } finally {
      if (!claimed) await releaseTranslationLease(env, ownerId);
    }
  }
  return null;
}

async function acquireTranslationLease(env: Env, ownerId: string) {
  const now = new Date();
  // This is only a claim mutex, not the translation heartbeat. A Worker can
  // die between acquiring the owner lease and marking a job as `running`; a
  // long lease then leaves every eligible queued job for that owner invisible
  // even though no upstream request exists. A short expiry is safe because a
  // genuinely running job is independently guarded by its refreshed
  // `locked_at` heartbeat below.
  const lockedUntil = new Date(now.getTime() + 75_000).toISOString();
  const expired = await rest<Array<{ owner_id: string }>>(env, `/rest/v1/translation_worker_leases?owner_id=eq.${ownerId}&locked_until=lt.${encodeURIComponent(now.toISOString())}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ locked_until: lockedUntil, updated_at: now.toISOString() }) });
  if (expired.length) return true;
  const inserted = await rest<Array<{ owner_id: string }>>(env, "/rest/v1/translation_worker_leases", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=representation" }, body: JSON.stringify({ owner_id: ownerId, locked_until: lockedUntil, updated_at: now.toISOString() }) });
  return inserted.length > 0;
}

async function releaseTranslationLease(env: Env, ownerId: string) {
  await rest(env, `/rest/v1/translation_worker_leases?owner_id=eq.${ownerId}`, { method: "PATCH", body: JSON.stringify({ locked_until: new Date().toISOString(), updated_at: new Date().toISOString() }) }).catch(() => undefined);
}

async function recoverStaleTranslations(env: Env) {
  // A Worker can be terminated while an upstream SSE response is still open.
  // Reclaiming it as queued causes the same full AI call to repeat forever.
  // Fail closed instead; the reader exposes the error and requires an explicit
  // retry, protecting both the reading flow and the daily token budget.
  // `locked_at` is refreshed by streaming progress below. A long chapter may
  // legitimately span many checkpoints; only a job with no durable heartbeat
  // for this whole window is considered abandoned.
  const cutoff = new Date(Date.now() - TRANSLATION_STALE_AFTER_MS).toISOString();
  const stale = await rest<Array<{ id: string; chapter_id: string; attempts: number }>>(env, `/rest/v1/translation_jobs?status=eq.running&locked_at=lt.${encodeURIComponent(cutoff)}&select=id,chapter_id,attempts&limit=12`);
  const message = "Lượt dịch bị ngắt giữa chừng; không tự thử lại để tránh tốn token. Hãy bấm ‘Thử dịch lại’ khi sẵn sàng.";
  let requeued = false;
  await Promise.all(stale.map(async (job) => {
    if (job.attempts < MAX_TRANSIENT_TRANSLATION_ATTEMPTS) {
      const retryNumber = job.attempts;
      const retryMessage = `Worker mất heartbeat; sẽ tự khôi phục lần ${retryNumber}/${MAX_TRANSIENT_TRANSLATION_ATTEMPTS - 1} từ checkpoint đã lưu.`;
      await rest(env, `/rest/v1/translation_jobs?id=eq.${job.id}`, { method: "PATCH", body: JSON.stringify({ status: "queued", next_run_at: new Date().toISOString(), locked_at: null, error_message: retryMessage }) });
      await setCurrentTranslationChunkStatus(env, job.id, "queued", retryMessage);
      await setTranslationChapterStatus(env, job.id, "queued", retryMessage);
      requeued = true;
      return;
    }
    await rest(env, `/rest/v1/translation_jobs?id=eq.${job.id}`, { method: "PATCH", body: JSON.stringify({ status: "failed", finished_at: new Date().toISOString(), locked_at: null, error_message: message }) });
    await setCurrentTranslationChunkStatus(env, job.id, "failed", message);
    // Keep the completed checkpoint. A deliberate retry must resume at its
    // cursor instead of paying to translate it again.
    await rest(env, `/rest/v1/chapters?id=eq.${job.chapter_id}`, { method: "PATCH", body: JSON.stringify({ translation_status: "failed", translation_chunk_draft: null, translation_error: message }) });
  }));
  return requeued;
}

async function scheduleCrawlJobs(env: Env) {
  const books = await rest<Array<{ id: string }>>(env, "/rest/v1/books?select=id");
  let queued = false;
  for (const book of books) {
    try {
      // Imported EPUB/PDF books have no remote chapter URL and must never
      // accumulate a scheduled crawl failure.
      const latest = await rest<Array<{ source_url: string | null }>>(env, `/rest/v1/chapters?book_id=eq.${book.id}&select=source_url&order=chapter_number.desc.nullslast&limit=1`);
      if (!latest[0]?.source_url) continue;
      // The partial unique index on crawl_jobs remains the final protection
      // against a race with the manual crawl action. This pre-check avoids
      // treating a normal in-flight job as an error in operational logs.
      const active = await rest<Array<{ id: string }>>(env, `/rest/v1/crawl_jobs?book_id=eq.${book.id}&status=in.(queued,running)&select=id&limit=1`);
      if (active.length) continue;
      await rest(env, "/rest/v1/crawl_jobs", {
        method: "POST",
        body: JSON.stringify({ book_id: book.id, status: "queued", source: "schedule", kind: "backfill", max_chapters: 3 }),
      });
      queued = true;
    } catch (error) {
      // A concurrent manual action can win the unique index race. It is safe
      // to skip; the already-active job will fetch the same newest chapters.
      console.warn("Scheduled crawl skipped", error instanceof Error ? error.message : "unknown error");
    }
  }
  if (queued) await enqueueCrawlWork(env);
}

async function runCrawlQueue(env: Env) {
  const [job] = await rpc<CrawlJob[]>(env, "claim_crawl_job");
  if (!job) return;
  const continuation = await processCrawlJob(env, job).catch(async (error) => {
    console.error("Crawl job failed", { jobId: job.id, bookId: job.book_id, attempt: job.attempts, error: safeCrawlError(error), diagnostics: crawlDiagnostics(error).slice(0, 8) });
    await handleFailure(env, "crawl_jobs", job.id, job.attempts, error);
    return false;
  });
  if (continuation) await enqueueCrawlWork(env);
}

async function processCrawlJob(env: Env, job: CrawlJob): Promise<boolean> {
  let startUrl = job.start_url;
  let latestSourceUrl: string | null = null;
  // Some mirrors occasionally omit chapter metadata while still serving a
  // valid body and next link. For sequential prefetch/backfill jobs we can
  // safely preserve a visible order from the last known chapter instead of
  // creating an invisible `chapter_number = null` record.
  const [latestNumber] = job.kind === "import"
    ? []
    : await rest<Array<{ chapter_number: number | null }>>(env, `/rest/v1/chapters?book_id=eq.${job.book_id}&chapter_number=not.is.null&select=chapter_number&order=chapter_number.desc&limit=1`);
  const inferredStartNumber = latestNumber?.chapter_number != null ? latestNumber.chapter_number + 1 : null;
  if ((job.kind === "prefetch" || job.kind === "backfill") && !startUrl) {
    const latest = await rest<{ source_url: string }[]>(env, `/rest/v1/chapters?book_id=eq.${job.book_id}&select=source_url&order=chapter_number.desc.nullslast&limit=1`);
    if (!latest[0]) throw new Error("Truyện chưa có chương để lấy tiếp.");
    latestSourceUrl = latest[0].source_url;
    try {
      startUrl = (await crawlChapter(env, latest[0].source_url, latestNumber?.chapter_number ?? undefined)).nextUrl;
    } catch (primaryError) {
      const expectedNumber = inferredStartNumber;
      if (expectedNumber == null || (!isHongmengPiaotiaSource(safeHost(latest[0].source_url), latest[0].source_url) && !isHongmengXswSource(latest[0].source_url))) throw primaryError;
      const backupUrl = await selectFresherSource(env, expectedNumber, latestNumber?.chapter_number ?? null, job.id).catch(() => null)
        ?? await backupChapterUrl(env, expectedNumber).catch(() => null);
      if (!backupUrl) throw new CrawlFailure(`Không đọc được chương mốc từ nguồn chính ${safeHost(latest[0].source_url)} và backup chưa có chương ${expectedNumber}: ${safeCrawlError(primaryError)}`, crawlDiagnostics(primaryError));
      console.warn("Primary latest-page fetch failed; resuming from verified Hongmeng backup", { jobId: job.id, chapterNumber: expectedNumber, primaryHost: safeHost(latest[0].source_url), backupHost: "www.85novel.com", error: safeCrawlError(primaryError) });
      startUrl = backupUrl;
    }
  }
  const startHost = startUrl ? safeHost(startUrl) : "";
  if ((job.kind === "prefetch" || job.kind === "backfill") && inferredStartNumber != null && (isHongmengPiaotiaSource(startHost, startUrl) || isHongmengXswSource(startUrl) || isHongmengXswSource(latestSourceUrl) || startHost === "www.85novel.com")) {
    const selectedBackup = await selectFresherSource(env, inferredStartNumber, latestNumber?.chapter_number ?? null, job.id);
    if (selectedBackup) startUrl = selectedBackup;
  }
  // If the stored source is at its frontier, it may return no next URL. Still
  // compare the mirrors before declaring a healthy no-op: Piaotia can be ahead
  // of 85novel and the database while the currently stored page has no next link.
  if (!startUrl && (job.kind === "prefetch" || job.kind === "backfill") && inferredStartNumber != null) {
    const latestHost = safeHost(latestSourceUrl);
    if (isHongmengPiaotiaSource(latestHost, latestSourceUrl) || isHongmengXswSource(latestSourceUrl) || latestHost === "www.85novel.com") {
      startUrl = await selectFresherSource(env, inferredStartNumber, latestNumber?.chapter_number ?? null, job.id) ?? null;
    }
  }
  // A null primary next link can still mean the mirror is behind another
  // verified source. Only mark the job done after the bounded source check.
  if (!startUrl && inferredStartNumber != null && (job.kind === "prefetch" || job.kind === "backfill")) {
    startUrl = await backupChapterUrl(env, inferredStartNumber).catch((error) => {
      console.warn("Crawl backup lookup failed", { jobId: job.id, chapterNumber: inferredStartNumber, error: safeCrawlError(error) });
      return null;
    });
  }
  if (!startUrl) {
    if (job.kind === "prefetch" || job.kind === "backfill") { await done(env, "crawl_jobs", job.id); return false; }
    throw new Error("Không tìm được liên kết chương kế tiếp từ nguồn.");
  }
  const chapters: Chapter[] = [];
  let next: string | null = startUrl;
  while (next && chapters.length < job.max_chapters) {
    // Piaotia's final chapter links back to its directory index rather than
    // omitting the next link. That is a successful source frontier, not a
    // malformed chapter and must not roll back the valid pages before it.
    if (isPiaotiaDirectoryUrl(next) || isHongmengXswDirectoryUrl(next)) {
      next = null;
      break;
    }
    const expectedNumber = inferredStartNumber == null ? undefined : inferredStartNumber + chapters.length;
    const chapter = await crawlWithBackup(env, next, expectedNumber, job.id, job.book_id);
    chapters.push(chapter);
    next = chapter.nextUrl;
  }
  // Reaching the directory link before collecting a chapter means the local
  // database is already at the source frontier. This is a healthy no-op for a
  // scheduled backfill, not an operational failure.
  if (!chapters.length && !next) {
    await done(env, "crawl_jobs", job.id);
    return false;
  }
  if (!chapters.length) throw new Error("Nguồn không trả về chương mới.");
  // Insert chapters and increment the crawl-job counter in one database
  // transaction. This makes the reported count durable even if the Worker
  // terminates immediately after saving a batch, and duplicate chapters count
  // as zero because the RPC uses ON CONFLICT DO NOTHING.
  await rpc<number>(env, "save_crawl_chapters", {
    p_job_id: job.id,
    p_book_id: job.book_id,
    p_chapters: chapters.map((chapter, index) => ({
      external_id: chapter.externalId,
      chapter_number: chapter.number ?? (inferredStartNumber == null ? null : inferredStartNumber + index),
      title: chapter.title,
      source_url: chapter.sourceUrl,
      source_text: chapter.sourceText,
      content_hash: chapter.contentHash,
    })),
  });
  if (job.kind === "import" || job.kind === "backfill") await rest(env, `/rest/v1/books?id=eq.${job.book_id}`, { method: "PATCH", body: JSON.stringify({ updated_at: new Date().toISOString() }) });
  // Crawling is deliberately isolated from AI. It only stores source_text; a
  // translation job is created later when the reader actually opens a chapter.
  if (job.kind === "backfill" && next) {
    await continueBackfill(env, job.id, next);
    return true;
  }
  await done(env, "crawl_jobs", job.id);
  return false;
}

async function processTranslationJob(env: Env, job: TranslationJob, translationsByOwner: Map<string, number>): Promise<boolean> {
  const limits = safetyLimits(env);
  const [chapter] = await rest<TranslationChapter[]>(env, `/rest/v1/chapters?id=eq.${job.chapter_id}&select=id,title,chapter_number,source_text,translated_text,translation_draft,translation_raw_draft,translation_repair_attempts,translation_cursor,translation_title,translation_error,book_id`);
  // A completed translation is immutable: never spend another request on it,
  // including when an old job survived a deploy or a worker retry.
  if (!chapter || chapter.translated_text) {
    if (chapter?.translated_text) await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}`, { method: "PATCH", body: JSON.stringify({ translation_status: "ready" }) });
    await done(env, "translation_jobs", job.id);
    return false;
  }
  if (!chapter.source_text) throw new NonRetriableError("Chương không có nội dung nguồn.");
  const sourceText = chapter.source_text;
  const cursor = Math.max(0, chapter.translation_cursor ?? 0);
  const normalChunk = nextSourceChunk(sourceText, cursor);
  if (!normalChunk) throw new NonRetriableError("Không tìm thấy phần nội dung cần dịch.");
  if (sourceText.length > limits.charsPerChapter) throw new NonRetriableError("Chương quá dài so với giới hạn an toàn; không gọi AI.");
  let durableChunk = await prepareTranslationChunk(env, chapter.id, cursor, sourceText, normalChunk);
  if (durableChunk?.status === "done" && durableChunk.translated_text) {
    // Reconcile a committed slice before considering any paid attempt.
    return commitCompletedTranslationChunk(env, job, chapter, sourceText, durableChunk);
  }
  const legacyLengthFailure = /^AI kết thúc bản dịch chưa hoàn tất \(length\)\. Checkpoint chưa được lưu/.test(chapter.translation_error ?? "");
  // A pre-deploy failure has not yet learned a smaller range. Adapt before
  // sending the first manual retry, even if its attempt counter was reset.
  const preflightSplit = legacyLengthFailure && durableChunk && durableChunk.source_end === cursor + normalChunk.length
    ? shorterTranslationChunk(normalChunk) : null;
  if (durableChunk && preflightSplit) {
    await clearUnfinishedTranslationDraft(env, chapter, cursor, sourceText.length);
    durableChunk = await resizeTranslationChunk(env, durableChunk, preflightSplit);
  }
  const sourceChunk = durableChunk ? sourceText.slice(cursor, durableChunk.source_end) : normalChunk;
  const recoveringLength = legacyLengthFailure || sourceChunk.length < normalChunk.length;
  const savedRepairDraft = preflightSplit ? null : chapter.translation_raw_draft;
  const savedRepairContent = savedRepairDraft ? parseStreamingTranslation(savedRepairDraft).content : "";
  const discardedIncompleteRepair = Boolean(savedRepairDraft && isTranslationTooShort(savedRepairContent, sourceChunk));
  const isRepair = Boolean(savedRepairDraft && !discardedIncompleteRepair);
  const repairAttemptsUsed = discardedIncompleteRepair ? 0 : chapter.translation_repair_attempts ?? 0;
  const repairDraft = isRepair ? parseStreamingTranslation(savedRepairDraft!) : null;
  const repairSpans = repairDraft ? residualHanziSpans(repairDraft.title, repairDraft.content) : [];
  if (discardedIncompleteRepair) {
    // A short draft cannot be repaired into omitted prose when the model only
    // sees that draft. Drop this poisoned seed and translate this one durable
    // source slice again; earlier completed chunks remain immutable.
    await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}`, {
      method: "PATCH",
      body: JSON.stringify({ translation_raw_draft: null, translation_repair_attempts: 0, translation_chunk_draft: null }),
    });
    console.warn("Discarded incomplete translation repair seed", { jobId: job.id, chapterId: chapter.id, cursor, sourceChars: sourceChunk.length, repairChars: savedRepairContent.length });
  }
  console.info("Translation checkpoint starting", { jobId: job.id, chapterId: chapter.id, cursor, sourceChars: sourceChunk.length, repair: isRepair });
  const [book] = await rest<{ owner_id: string }[]>(env, `/rest/v1/books?id=eq.${chapter.book_id}&select=owner_id`);
  const [settings] = book ? await rest<{ ai_model: string | null; daily_request_limit: number | null; daily_input_char_limit: number | null; translations_per_cron: number | null }[]>(env, `/rest/v1/app_settings?owner_id=eq.${book.owner_id}&select=ai_model,daily_request_limit,daily_input_char_limit,translations_per_cron`) : [];
  if (!book) throw new NonRetriableError("Không tìm thấy chủ sở hữu của truyện.");
  // A vault configuration is self-contained: it has its own model and does
  // not depend on the legacy, Worker-global model cache. Resolve it before
  // reserving budget so a configuration failure never consumes a paid slot.
  const providers = await loadProviderConfigs(env, book.owner_id, settings?.ai_model ?? null);
  const perRunLimit = clampLimit(settings?.translations_per_cron, 1, 1, limits.maxTranslationsPerCron);
  const processed = translationsByOwner.get(book.owner_id) ?? 0;
  if (processed >= perRunLimit && cursor === 0) {
    await deferForNextRun(env, job.id, job.attempts);
    return false;
  }
  translationsByOwner.set(book.owner_id, processed + 1);
  await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}`, { method: "PATCH", body: JSON.stringify({ translation_status: "translating", translation_progress: Math.max(1, Math.round((cursor / sourceText.length) * 100)), translation_chunk_draft: null, translation_error: null, ...(!isRepair && cursor === 0 ? { translation_draft: null, translation_title: null } : {}) }) });
  // The setting is user-adjustable, but the SQL RPC has absolute ceilings.
  // This remains authoritative even if a request or Worker configuration is bad.
  const requestLimit = clampLimit(settings?.daily_request_limit, limits.requestsPerDay, 1, 2_147_483_647);
  const charLimit = clampLimit(settings?.daily_input_char_limit, limits.charsPerDay, 1_000, 5_000_000);
  // A nearly complete draft needs only the remaining Hanzi phrases repaired;
  // sending the whole source and draft again was expensive and often copied
  // the same stray characters verbatim on every retry.
  const repairInstruction = isRepair && repairAttemptsUsed < 2 && repairSpans.length > 0 && repairSpans.length <= 12
    ? `Dịch CHỈ các cụm chữ Hán sau sang tiếng Việt tự nhiên theo ngữ cảnh. Trả đúng một JSON array gồm ${repairSpans.length} chuỗi tiếng Việt cùng thứ tự, không Markdown, không giải thích, không chữ Hán.\n${repairSpans.map((span, index) => `${index + 1}. ${span.source} | ${span.context}`).join("\n")}`
    : null;
  const budgetInput = repairInstruction?.length ?? (isRepair ? savedRepairDraft!.length + sourceChunk.length : sourceChunk.length);
  const reserved = await rpc<boolean>(env, "reserve_ai_budget", { p_owner_id: book.owner_id, p_input_chars: budgetInput, p_request_limit: requestLimit, p_char_limit: charLimit, p_chapter_limit: limits.charsPerChapter });
  if (!reserved) {
    await deferForBudget(env, job.id);
    return false;
  }
  const claimToken = durableChunk ? crypto.randomUUID() : null;
  const [claimedChunk] = durableChunk && claimToken
    ? await rest<TranslationChunk[]>(env, `/rest/v1/translation_chunks?${translationChunkClaimFilter(durableChunk)}`, {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ status: "running", attempts: durableChunk.attempts + 1, claim_token: claimToken, locked_at: new Date().toISOString(), updated_at: new Date().toISOString(), error_message: null }),
      })
    : [null];
  if (durableChunk && !claimedChunk) throw new Error("Checkpoint đã được Worker khác tiếp quản.");
  // Streaming makes the upstream connection start delivering data early. This
  // is materially more resilient than waiting for an entire long chapter and
  // avoids the provider/proxy 504s seen with buffered responses.
  const priorTail = cursor > 0 ? chapter.translation_draft?.slice(-700) : null;
  // A chapter is checkpointed in small streaming slices. Learn and apply canon
  // per slice so a name introduced halfway through a chapter is not lost.
  const memory = !isRepair ? await loadTranslationMemory(env, chapter.book_id, chapter.chapter_number, sourceChunk, cursor === 0) : null;
  const outputFormat = translationOutputFormat(cursor, recoveringLength);
  const chunkInstruction = repairInstruction ?? (isRepair
    ? `${outputFormat}\n${outputLanguageGuard}\n\nBản nháp dưới đây đã dịch gần đúng nhưng còn sót chữ Hán. Đối chiếu lại nguyên văn để không bỏ mất câu nào; viết lại đầy đủ, không tóm tắt, giữ đúng định dạng và thay mọi chữ Hán bằng tiếng Việt/Hán-Việt.\n\nNguyên văn cần giữ đủ ý:\n${sourceChunk}\n\nBản nháp cần sửa:\n${savedRepairDraft}`
    : cursor === 0
    ? `${outputFormat}\n${outputLanguageGuard}${memory?.instruction ?? ""}\n\nTiêu đề chương:\n${chapter.title}\n\nNội dung gốc:\n${sourceChunk}`
    : `${outputFormat}\n${outputLanguageGuard}${memory?.instruction ?? ""}${priorTail ? `\n\nĐoạn Việt ngay trước đó để giữ mạch văn (không lặp lại):\n${priorTail}` : ""}\n\nPhần gốc cần dịch tiếp:\n${sourceChunk}`);
  // Cloudflare cancels detached waitUntil work around the 30s mark. Keep a
  // checkpoint comfortably below that runtime ceiling; this remains genuine
  // SSE streaming, just in durable sub-chapter slices.
  const ai = await openTranslationStream(providers, { temperature: 0.05, max_completion_tokens: repairInstruction ? 220 : recoveringLength ? RECOVERY_COMPLETION_TOKENS : NORMAL_COMPLETION_TOKENS, stream: true, messages: [{ role: "system", content: repairInstruction ? "Bạn là biên tập viên Hán-Việt. Chỉ trả JSON array theo yêu cầu, không thêm nội dung khác." : xianxiaPrompt }, { role: "user", content: chunkInstruction }] });
  const streamed = await readOpenAIStream(ai, async (partial) => {
    if (repairInstruction) return;
    // Continuation checkpoints use the same MEMORY header as the first one.
    // Parse every partial before publishing it, otherwise that internal header
    // can flash in the reader and be mistaken for unfinished prose.
    const draft = parseStreamingTranslation(partial).content;
    if (!draft) return;
    const estimated = Math.min(95, Math.max(2, Math.round(((cursor + sourceChunk.length * 0.85) / sourceText.length) * 100)));
    // Publish the reader draft and heartbeat together. Sequential writes used
    // to pause SSE consumption behind a slow DB request, making a healthy
    // stream look dead and eventually leaving the job locked.
    await Promise.all([
      rest(env, `/rest/v1/chapters?id=eq.${chapter.id}`, { method: "PATCH", body: JSON.stringify({ translation_chunk_draft: draft, translation_progress: estimated }) }),
      rest(env, `/rest/v1/translation_jobs?id=eq.${job.id}&status=eq.running`, { method: "PATCH", body: JSON.stringify({ locked_at: new Date().toISOString() }) }),
      ...(claimedChunk && claimToken ? [rest(env, `/rest/v1/translation_chunks?id=eq.${claimedChunk.id}&claim_token=eq.${claimToken}&status=eq.running`, { method: "PATCH", body: JSON.stringify({ draft_text: draft, locked_at: new Date().toISOString(), updated_at: new Date().toISOString() }) })] : []),
    ]);
  }, async () => {
    // Provider output can arrive in tiny deltas for minutes. Lease liveness
    // must follow incoming tokens, not only the less-frequent UI draft batch.
    await Promise.all([
      rest(env, `/rest/v1/translation_jobs?id=eq.${job.id}&status=eq.running`, { method: "PATCH", body: JSON.stringify({ locked_at: new Date().toISOString() }) }),
      ...(claimedChunk && claimToken ? [rest(env, `/rest/v1/translation_chunks?id=eq.${claimedChunk.id}&claim_token=eq.${claimToken}&status=eq.running`, { method: "PATCH", body: JSON.stringify({ locked_at: new Date().toISOString(), updated_at: new Date().toISOString() }) })] : []),
    ]);
  });
  console.info("Translation checkpoint stream completed", { jobId: job.id, chapterId: chapter.id, cursor, outputChars: streamed.content.length });
  const raw = streamed.content;
  if (streamed.usage) await recordTokenUsage(env, book.owner_id, streamed.usage);
  if (streamed.finishReason === "length" && streamed.incompleteReason === unfinishedTranslationReason("length")) {
    const shorter = shorterTranslationChunk(sourceChunk);
    if (claimedChunk && shorter) {
      // Clear the failed stream/repair seed, never the committed chapter
      // draft. The new end and hash survive a crash or manual job retry.
      await clearUnfinishedTranslationDraft(env, chapter, cursor, sourceText.length);
      await resizeTranslationChunk(env, claimedChunk, shorter);
      await rest(env, `/rest/v1/translation_jobs?id=eq.${job.id}&status=eq.running`, { method: "PATCH", body: JSON.stringify({ status: "queued", next_run_at: new Date().toISOString(), locked_at: null, error_message: null }) });
      console.warn("Translation checkpoint shortened after output limit", { jobId: job.id, chapterId: chapter.id, cursor, fromChars: sourceChunk.length, toChars: shorter.length });
      return true;
    }
    await clearUnfinishedTranslationDraft(env, chapter, cursor, sourceText.length);
    throw new NonRetriableError("AI chạm giới hạn đầu ra (length). Đã giữ các phần hoàn tất; phần hiện tại chưa được lưu để tránh mất nội dung.");
  }
  if (streamed.incompleteReason) {
    const message = `${streamed.incompleteReason} Checkpoint chưa được lưu; hãy thử lại phần này.`;
    // An interrupted connection is transient, but is never a completed
    // checkpoint. The bounded retry policy resumes exactly this source slice.
    if (streamed.incompleteReason === "Stream AI bị ngắt trước tín hiệu hoàn tất."
      || /^AI provider báo lỗi khi stream:.*(?:overload|temporarily unavailable|try again later)/i.test(streamed.incompleteReason)) throw new Error(message);
    throw new NonRetriableError(message);
  }
  if (!raw) throw new Error("AI provider không trả bản dịch.");
  let checkpoint: ReturnType<typeof parseStreamingTranslation>;
  try {
    checkpoint = repairInstruction && repairDraft
      ? { ...applyResidualHanziFixes(repairDraft.title, repairDraft.content, repairSpans, raw), memories: repairDraft.memories }
      : parseStreamingTranslation(raw);
  } catch (error) {
    if (repairInstruction) {
      // One bounded fallback: if the provider cannot produce the patch JSON,
      // keep the paid draft and retry this checkpoint once as a full rewrite.
      // It still goes through the same daily budget reservation on the next run.
      await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}`, { method: "PATCH", body: JSON.stringify({ translation_repair_attempts: 2 }) });
      await rest(env, `/rest/v1/translation_jobs?id=eq.${job.id}`, { method: "PATCH", body: JSON.stringify({ status: "queued", attempts: 0, next_run_at: new Date().toISOString(), locked_at: null, error_message: null }) });
      return true;
    }
    throw error;
  }
  // Preserve resilience with providers that occasionally omit optional
  // metadata on a continuation; an omitted MEMORY must not discard prose.
  const parsed = cursor === 0 ? checkpoint : { title: chapter.translation_title ?? "", content: checkpoint.content, memories: checkpoint.memories };
  if (!parsed.content) throw new Error("AI trả thiếu nội dung bản dịch.");
  if (/^(?:MEMORY\s*:|\[\s*\{\s*"(?:source|translation|kind)"\s*:)/im.test(parsed.content)) throw new Error("AI trả metadata lẫn trong nội dung; checkpoint không được lưu.");
  // Never turn a truncated answer into a repair seed. Repairing only a short
  // answer deterministically preserves the omission and wastes the next paid
  // request; a manual retry must instead start from this source checkpoint.
  if (isTranslationTooShort(parsed.content, sourceChunk)) throw new Error("Bản dịch ngắn bất thường, có thể đã bị lược đoạn. Checkpoint không được lưu.");
  const hasResidualHanzi = hasHanzi(parsed.title) || hasHanzi(parsed.content);
  if (hasResidualHanzi && repairAttemptsUsed < 1) {
    // A provider can leave one Han character even after a repair. Preserve the
    // normal no-Hanzi guarantee with at most two bounded repairs of this one
    // checkpoint; never restart the chapter or create an unbounded paid loop.
    const repairAttempts = repairAttemptsUsed + 1;
    await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}`, { method: "PATCH", body: JSON.stringify({ translation_raw_draft: raw, translation_repair_attempts: repairAttempts, translation_chunk_draft: null, translation_error: null }) });
    await rest(env, `/rest/v1/translation_jobs?id=eq.${job.id}`, { method: "PATCH", body: JSON.stringify({ status: "queued", attempts: 0, next_run_at: new Date().toISOString(), locked_at: null, error_message: null }) });
    console.info("Translation checkpoint queued for Hanzi repair", { jobId: job.id, chapterId: chapter.id, cursor, repairAttempts });
    return true;
  }
  if (hasResidualHanzi && isRepair) {
    // A failed rewrite must not poison every subsequent manual retry with the
    // same draft. Drop only this unfinished seed; completed checkpoints stay.
    await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}`, { method: "PATCH", body: JSON.stringify({ translation_raw_draft: null, translation_repair_attempts: 0, translation_chunk_draft: null }) });
    throw new NonRetriableError("AI vẫn để sót chữ Hán sau khi sửa. Đã giữ các checkpoint hoàn tất; bấm thử lại để dịch mới phần còn lỗi.");
  }
  if (cursor === 0) validateTitle(parsed.title);
  validateContent(parsed.content, sourceChunk);
  if (!isRepair) {
    await rememberTranslationMemory(env, chapter.book_id, chapter.id, sourceChunk, parsed.memories, memory?.matchedTerms ?? []).catch((error) => {
      // Memory is an optional cache. A cache-write failure must never discard
      // an otherwise valid checkpoint or create a paid retry.
      console.error("Translation memory update failed", error instanceof Error ? error.message : "unknown error");
    });
  }
  const completed = [chapter.translation_draft, parsed.content].filter(Boolean).join("\n\n").trim();
  if (!claimedChunk || !claimToken) {
    return commitCompletedTranslationChunk(env, job, { ...chapter, translation_title: parsed.title }, sourceText, {
      id: "legacy",
      chapter_id: chapter.id,
      source_start: cursor,
      source_end: cursor + sourceChunk.length,
      source_hash: "legacy",
      status: "done",
      attempts: 1,
      claim_token: null,
      translated_text: parsed.content,
      translated_title: parsed.title,
    }, completed);
  }
  const [committedChunk] = await rest<TranslationChunk[]>(env, `/rest/v1/translation_chunks?id=eq.${claimedChunk.id}&claim_token=eq.${claimToken}&status=eq.running`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ status: "done", translated_text: parsed.content, translated_title: cursor === 0 ? parsed.title : chapter.translation_title, draft_text: null, claim_token: null, locked_at: null, error_message: null, updated_at: new Date().toISOString(), finished_at: new Date().toISOString() }),
  });
  if (!committedChunk) throw new Error("Checkpoint hết quyền ghi trước khi commit.");
  return commitCompletedTranslationChunk(env, job, { ...chapter, translation_draft: chapter.translation_draft, translation_title: parsed.title }, sourceText, { ...committedChunk, translated_text: parsed.content, translated_title: parsed.title }, completed);
}

async function prepareTranslationChunk(env: Env, chapterId: string, sourceStart: number, sourceText: string, normalChunk: string): Promise<TranslationChunk | null> {
  const filter = `chapter_id=eq.${chapterId}&source_start=eq.${sourceStart}`;
  let chunks: TranslationChunk[];
  try {
    chunks = await rest<TranslationChunk[]>(env, `/rest/v1/translation_chunks?${filter}&select=${translationChunkColumns}&order=source_end.asc`);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/PGRST205/.test(message)) {
      console.warn("Durable chunk migration is not available; using legacy checkpoint columns.");
      return null;
    }
    throw error;
  }
  const existing = await findMatchingTranslationChunk(chunks, sourceText, sourceStart);
  if (existing) return existing;
  const sourceHash = await sha256(normalChunk);
  await rest(env, "/rest/v1/translation_chunks", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates" },
    body: JSON.stringify({ chapter_id: chapterId, source_start: sourceStart, source_end: sourceStart + normalChunk.length, source_hash: sourceHash, status: "queued", attempts: 0 }),
  });
  const [chunk] = await rest<TranslationChunk[]>(env, `/rest/v1/translation_chunks?${filter}&source_hash=eq.${sourceHash}&select=${translationChunkColumns}&limit=1`);
  if (!chunk) throw new Error("Không thể tạo checkpoint bền vững.");
  return chunk;
}

async function findMatchingTranslationChunk(chunks: TranslationChunk[], sourceText: string, cursor: number) {
  let unfinished: TranslationChunk | undefined;
  for (const chunk of chunks) {
    if (chunk.source_start !== cursor || chunk.source_end <= cursor || chunk.source_end > sourceText.length) continue;
    if (chunk.status === "done" && !chunk.translated_text) continue;
    if (await sha256(sourceText.slice(cursor, chunk.source_end)) !== chunk.source_hash) continue;
    if (chunk.status === "done") return chunk;
    if (!unfinished || chunk.source_end < unfinished.source_end) unfinished = chunk;
  }
  return unfinished;
}

function shorterTranslationChunk(source: string) {
  if (source.length < 2 * MIN_TRANSLATION_SPLIT_CHARS) return null;
  // Prefer a sentence near the halfway mark, but always make a substantial
  // reduction. With normal ~500-char slices this permits at most two splits
  // at the same cursor, regardless of restarts and resetting attempt counts.
  const midpoint = Math.floor(source.length / 2);
  const lower = Math.max(MIN_TRANSLATION_SPLIT_CHARS, midpoint - 45);
  const upper = Math.min(source.length - MIN_TRANSLATION_SPLIT_CHARS, midpoint + 45);
  let split = midpoint;
  let distance = Infinity;
  const boundaries = /(?:\n+|[。！？.!?]+[”’」』）)"]*)/gu;
  for (const match of source.matchAll(boundaries)) {
    const end = match.index + match[0].length;
    if (end >= lower && end <= upper && Math.abs(end - midpoint) < distance) {
      split = end;
      distance = Math.abs(end - midpoint);
    }
  }
  // Use UTF-16 offsets throughout; don't cut a supplementary character in half.
  if (/[\uDC00-\uDFFF]/u.test(source[split])) {
    if (split + 1 <= upper) split++;
    else if (split - 1 >= lower) split--;
    else return null;
  }
  return source.slice(0, split);
}

function translationChunkClaimFilter(chunk: TranslationChunk) {
  const claimFilter = chunk.claim_token ? `claim_token=eq.${chunk.claim_token}` : "claim_token=is.null";
  return `id=eq.${chunk.id}&status=eq.${chunk.status}&source_hash=eq.${chunk.source_hash}&attempts=eq.${chunk.attempts}&${claimFilter}&translated_text=is.null`;
}

async function resizeTranslationChunk(env: Env, chunk: TranslationChunk, shorterSource: string) {
  const [resized] = await rest<TranslationChunk[]>(env, `/rest/v1/translation_chunks?${translationChunkClaimFilter(chunk)}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ source_end: chunk.source_start + shorterSource.length, source_hash: await sha256(shorterSource), status: "queued", draft_text: null, locked_at: null, claim_token: null, next_run_at: new Date().toISOString(), updated_at: new Date().toISOString(), finished_at: null, error_message: null }),
  });
  if (!resized) throw new NonRetriableError("Checkpoint đã đổi quyền xử lý; không lưu đầu ra bị ngắt.");
  return resized;
}

async function clearUnfinishedTranslationDraft(env: Env, chapter: TranslationChapter, cursor: number, sourceLength: number) {
  await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}&translation_cursor=eq.${cursor}&translated_text=is.null`, {
    method: "PATCH",
    body: JSON.stringify({ translation_raw_draft: null, translation_repair_attempts: 0, translation_chunk_draft: null, translation_progress: Math.max(1, Math.min(95, Math.round(cursor / sourceLength * 100))) }),
  });
}

async function commitCompletedTranslationChunk(
  env: Env,
  job: TranslationJob,
  chapter: TranslationChapter,
  sourceText: string,
  chunk: TranslationChunk,
  completedOverride?: string,
) {
  if (!chunk.translated_text) throw new Error("Checkpoint đã commit nhưng thiếu nội dung.");
  const translatedTitle = chunk.translated_title || chapter.translation_title || chapter.title;
  const completed = completedOverride ?? [chapter.translation_draft, chunk.translated_text].filter(Boolean).join("\n\n").trim();
  const nextCursor = chunk.source_end;
  if (nextCursor < sourceText.length) {
    await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}&translation_cursor=eq.${chunk.source_start}`, {
      method: "PATCH",
      body: JSON.stringify({ translation_draft: completed, translation_chunk_draft: null, translation_raw_draft: null, translation_repair_attempts: 0, translation_cursor: nextCursor, translation_title: translatedTitle, translation_progress: Math.min(95, Math.round((nextCursor / sourceText.length) * 100)), translation_error: null }),
    });
    await rest(env, `/rest/v1/translation_jobs?id=eq.${job.id}`, { method: "PATCH", body: JSON.stringify({ status: "queued", attempts: 0, next_run_at: new Date().toISOString(), locked_at: null, error_message: null }) });
    return true;
  }
  validateTitle(translatedTitle);
  validateContent(completed, sourceText);
  await rest(env, `/rest/v1/chapters?id=eq.${chapter.id}&translation_cursor=eq.${chunk.source_start}`, {
    method: "PATCH",
    body: JSON.stringify({ title: translatedTitle, translated_text: completed, translation_draft: null, translation_chunk_draft: null, translation_raw_draft: null, translation_repair_attempts: 0, translation_cursor: 0, translation_title: null, translation_progress: 100, translation_error: null, translation_status: "ready" }),
  });
  await done(env, "translation_jobs", job.id);
  console.info("Translation chapter completed", { jobId: job.id, chapterId: chapter.id });
  const [book] = await rest<Array<{ owner_id: string }>>(env, `/rest/v1/books?id=eq.${chapter.book_id}&select=owner_id`);
  if (!book) return hasReadyTranslationJob(env);
  const seededContinuousSuccessor = await seedContinuousSuccessor(env, book.owner_id, chapter.book_id, chapter.chapter_number);
  return seededContinuousSuccessor || hasReadyTranslationJob(env);
}

async function seedContinuousSuccessor(env: Env, ownerId: string, bookId: string, completedChapterNumber: number | null) {
  if (completedChapterNumber == null) return false;
  let settings: Array<{ translation_mode: string | null }>;
  try {
    settings = await rest<Array<{ translation_mode: string | null }>>(env, `/rest/v1/app_settings?select=translation_mode&owner_id=eq.${encodeURIComponent(ownerId)}&limit=1`);
  } catch (error) {
    // The feature migration can land independently of the Worker. Until then
    // preserve the older bounded reader behaviour rather than failing a job.
    console.warn("Continuous translation settings unavailable", error instanceof Error ? error.message : "unknown error");
    return false;
  }
  if (settings[0]?.translation_mode !== "continuous") return false;
  const [next] = await rest<Array<{ id: string; translation_status: string; translated_text: string | null }>>(env, `/rest/v1/chapters?book_id=eq.${bookId}&chapter_number=gt.${completedChapterNumber}&source_text=not.is.null&select=id,translation_status,translated_text&order=chapter_number&limit=1`);
  if (!next || next.translated_text || next.translation_status === "failed") return false;
  const existing = await rest<Array<{ status: string }>>(env, `/rest/v1/translation_jobs?chapter_id=eq.${next.id}&select=status&order=created_at.desc&limit=1`);
  if (existing[0]?.status === "failed" || existing[0]?.status === "cancelled") return false;
  if (existing[0]?.status === "queued" || existing[0]?.status === "running") return true;
  await rest(env, "/rest/v1/translation_jobs", { method: "POST", body: JSON.stringify({ chapter_id: next.id, status: "queued", attempts: 0, next_run_at: new Date().toISOString(), priority: 1 }) });
  await rest(env, `/rest/v1/chapters?id=eq.${next.id}`, { method: "PATCH", body: JSON.stringify({ translation_status: "queued", translation_error: null }) });
  return true;
}

function nextSourceChunk(source: string, cursor: number) {
  // Finish safely inside Cloudflare's detached-work window while preserving
  // sentence boundaries for the next checkpoint's prose context.
  const end = Math.min(source.length, cursor + 500);
  if (end >= source.length) return source.slice(cursor);
  const breakpoint = Math.max(source.lastIndexOf("\n", end), source.lastIndexOf("。", end), source.lastIndexOf("！", end), source.lastIndexOf("？", end));
  return source.slice(cursor, breakpoint > cursor + 300 ? breakpoint + 1 : end);
}

async function loadTranslationMemory(env: Env, bookId: string, chapterNumber: number | null, sourceChunk: string, includePreviousTail: boolean) {
  let terms: TranslationMemoryTerm[];
  try {
    // This is deliberately much larger than the prompt budget below. A long
    // serial introduces and retires people constantly; we need the complete
    // compact glossary available before filtering it against this checkpoint.
    terms = await rest<TranslationMemoryTerm[]>(env, `/rest/v1/translation_memory_terms?book_id=eq.${bookId}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=source_term,translated_term,locked,kind,seen_count&order=locked.desc,kind.asc,seen_count.desc,last_used_at.desc&limit=600`);
  } catch (error) {
    // Deploys and SQL migration are independent. A brief old-schema window
    // must not block a paid translation job; it simply uses legacy terms until
    // the migration has completed.
    console.warn("Translation memory kind unavailable; using legacy terms", error instanceof Error ? error.message : "unknown error");
    const legacy = await rest<Array<Omit<TranslationMemoryTerm, "kind">>>(env, `/rest/v1/translation_memory_terms?book_id=eq.${bookId}&expires_at=gt.${encodeURIComponent(new Date().toISOString())}&select=source_term,translated_term,locked,seen_count&order=locked.desc,seen_count.desc,last_used_at.desc&limit=600`);
    terms = legacy.map((term) => ({ ...term, kind: "term" }));
  }
  const kindRank: Record<TranslationMemoryKind, number> = { person: 0, faction: 1, technique: 2, artifact: 3, realm: 4, place: 5, term: 6 };
  const candidateTerms = terms.filter((term) => (
    sourceChunk.includes(term.source_term)
    // Legacy rows predate entity kinds. Do not inject tiny unlocked generic
    // compounds such as 祭阵 as if they were permanent character or technique
    // names; a deliberately locked two-character canon remains respected.
    && (term.kind !== "term" || term.source_term.length >= 3 || term.locked)
  )).sort((left, right) => (
    Number(right.locked) - Number(left.locked)
    || right.source_term.length - left.source_term.length
    || kindRank[left.kind] - kindRank[right.kind]
    || right.seen_count - left.seen_count
  ));
  const matchedTerms: TranslationMemoryTerm[] = [];
  let termChars = 0;
  for (const term of candidateTerms) {
    const lineLength = term.source_term.length + term.translated_term.length + 5;
    if (matchedTerms.length >= 18 || termChars + lineLength > 650) break;
    matchedTerms.push(term);
    termChars += lineLength;
  }
  const previous = !includePreviousTail || chapterNumber == null ? [] : await rest<Array<{ translated_text: string }>>(env, `/rest/v1/chapters?book_id=eq.${bookId}&chapter_number=lt.${chapterNumber}&translated_text=not.is.null&select=translated_text&order=chapter_number.desc&limit=1`);
  const tail = previous[0]?.translated_text.slice(-420).trim();
  const pieces = [
    tail ? `\n\nNgữ cảnh cuối chương trước (chỉ để giữ mạch, không lặp lại):\n${tail}` : "",
    matchedTerms.length ? `\n\nCanon của truyện — bắt buộc dùng đúng chính tả và thứ tự từ này nếu xuất hiện:\n${matchedTerms.map((term) => `- [${term.kind}] ${term.source_term} = ${term.translated_term}`).join("\n")}` : "",
  ];
  return { instruction: pieces.join(""), matchedTerms };
}

async function rememberTranslationMemory(env: Env, bookId: string, chapterId: string, sourceChunk: string, candidates: TranslationMemoryCandidate[], matchedTerms: TranslationMemoryTerm[]) {
  if (matchedTerms.length) await rpc(env, "touch_translation_memory", { p_book_id: bookId, p_terms: matchedTerms.map((term) => term.source_term) });
  const known = new Set(matchedTerms.map((term) => term.source_term));
  const fresh = candidates.filter((candidate) => (
    !known.has(candidate.source)
    && sourceChunk.includes(candidate.source)
    && hasHanzi(candidate.source)
    && !hasHanzi(candidate.translation)
    && candidate.source.length >= 2 && candidate.source.length <= 16
    && candidate.translation.length >= 2 && candidate.translation.length <= 60
    // Two-character generic compounds create noisy canon (for example, a
    // ritual verb). Short names should be categorized as an entity instead.
    && (candidate.kind !== "term" || candidate.source.length >= 3)
  ));
  if (!fresh.length) return;
  const path = "/rest/v1/translation_memory_terms?on_conflict=book_id,source_term";
  const headers = { Prefer: "resolution=ignore-duplicates" };
  try {
    await rest(env, path, {
      method: "POST",
      headers,
      body: JSON.stringify(fresh.map((candidate) => ({ book_id: bookId, source_term: candidate.source, translated_term: candidate.translation, kind: candidate.kind, confidence: candidate.kind === "term" ? 50 : 70, source_chapter_id: chapterId }))),
    });
  } catch (error) {
    // See loadTranslationMemory: keep legacy production databases writable
    // while a matching migration is being applied.
    console.warn("Translation memory kind unavailable; writing legacy terms", error instanceof Error ? error.message : "unknown error");
    await rest(env, path, {
      method: "POST",
      headers,
      body: JSON.stringify(fresh.map((candidate) => ({ book_id: bookId, source_term: candidate.source, translated_term: candidate.translation, confidence: candidate.kind === "term" ? 50 : 70, source_chapter_id: chapterId }))),
    });
  }
  await rpc(env, "prune_translation_memory", { p_book_id: bookId });
}

async function loadProviderConfigs(env: Env, ownerId: string, legacyModel: string | null) {
  let rows: VaultRow[] = [];
  try {
    rows = await rest<VaultRow[]>(env, `/rest/v1/ai_provider_vaults?owner_id=eq.${ownerId}&enabled=eq.true&select=id,owner_id,priority,base_url,model,api_key_ciphertext,api_key_iv,enabled&order=priority.asc`);
  } catch (error) {
    // A code deploy may arrive before the independently applied Supabase
    // migration. Treat only that known schema-cache miss as "no vault yet" so
    // the proven legacy provider continues to serve the reader. Other DB
    // failures still surface instead of silently hiding an outage.
    const message = error instanceof Error ? error.message : "";
    if (!/PGRST205|ai_provider_vaults/.test(message)) throw error;
    console.warn("Provider vault migration is not available; using legacy provider.");
  }
  if (rows.length) return Promise.all(rows.map(async (row) => ({ baseUrl: row.base_url, model: row.model, apiKey: await decryptVaultSecret(env, row.api_key_ciphertext, row.api_key_iv) })));
  if (!legacyModel || !env.AI_BASE_URL || !env.AI_API_KEY) throw new NonRetriableError("Chưa cấu hình provider và model dịch.");
  return [{ baseUrl: env.AI_BASE_URL, apiKey: env.AI_API_KEY, model: legacyModel }];
}

function isOpenRouterBaseUrl(baseUrl: string) {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

async function openTranslationStream(providers: ProviderConfig[], payload: Record<string, unknown>) {
  let lastError = "Không thể kết nối provider.";
  for (const provider of providers) {
    const baseUrl = provider.baseUrl.replace(/\/$/, "");
    const responsesEndpoint = `${baseUrl}/responses`;
    const chatEndpoint = `${baseUrl}/chat/completions`;
    const headers = { "content-type": "application/json", authorization: `Bearer ${provider.apiKey}` };
    const openRouter = isOpenRouterBaseUrl(provider.baseUrl);
    const baseMaxTokens = typeof payload.max_completion_tokens === "number" ? payload.max_completion_tokens : NORMAL_COMPLETION_TOKENS;
    // Use the tested non-thinking Chat API for TokenRouter DeepSeek. Reasoning
    // can exhaust a small output budget even on the last, unsplittable slice.
    if (baseUrl === "https://api.tokenrouter.com/v1" && provider.model.startsWith("deepseek/deepseek-")) {
      const chat: Record<string, unknown> = {
        ...payload, model: provider.model, thinking: { type: "disabled" },
        max_tokens: Math.max(baseMaxTokens, 2048), stream_options: { include_usage: true },
      };
      delete chat.max_completion_tokens;
      const result = await fetchWithStreamStartDeadline(chatEndpoint, headers, chat).catch(() => null);
      if (result?.ok) return result;
      lastError = result ? `AI provider HTTP ${result.status}.` : "Provider không phản hồi trước khi bắt đầu stream.";
      if (!result || result.status === 408 || result.status === 429 || result.status >= 500) continue;
      throw new Error(lastError);
    }
    const chatPayload: Record<string, unknown> = openRouter
      ? { ...payload, max_completion_tokens: Math.max(baseMaxTokens, 1800), reasoning: { effort: "none" } }
      : payload;
    const responsePayload = toResponsesPayload(payload, provider.model, openRouter ? { effort: "none" } : undefined);
    let response: Response;
    try {
      // Prefer the newer Responses protocol. Some OpenAI-compatible gateways
      // expose /models but not /responses, so failure before stream start is
      // safely downgraded to Chat Completions without duplicating prose.
      response = await fetchWithStreamStartDeadline(responsesEndpoint, headers, responsePayload);
    } catch {
      response = new Response(null, { status: 599 });
    }
    if (response.ok) return response;
    lastError = `AI Responses provider HTTP ${response.status}.`;
    // A gateway can support Chat Completions only. Try it only before a
    // Responses stream exists; a 503 on Responses must not strand the job.
    let errorText = "";
    try { errorText = await response.text(); } catch { /* no body */ }
    let fallback: Response;
    try {
      fallback = await fetchWithStreamStartDeadline(chatEndpoint, headers, { ...chatPayload, model: provider.model, stream_options: { include_usage: true } });
    } catch {
      lastError = "Provider không phản hồi trước khi bắt đầu stream.";
      continue;
    }
    if (fallback.ok) return fallback;
    lastError = `AI provider HTTP ${fallback.status}.`;
    if (fallback.status === 400 && (/stream_options|include_usage/i.test(errorText) || openRouter)) {
      const retryPayload: Record<string, unknown> = { ...chatPayload, model: provider.model };
      if (openRouter) retryPayload.reasoning = { effort: "none" };
      const retry = await fetchWithStreamStartDeadline(chatEndpoint, headers, retryPayload).catch(() => null);
      if (retry?.ok) return retry;
    }
    if (fallback.status === 408 || fallback.status === 429 || fallback.status >= 500) continue;
    throw new Error(lastError);
  }
  throw new Error(lastError);
}

function toResponsesPayload(payload: Record<string, unknown>, model: string, reasoning?: Record<string, unknown>) {
  const messages = Array.isArray(payload.messages) ? payload.messages as Array<{ role: string; content: unknown }> : [];
  const input = messages.map((message) => ({
    role: message.role,
    content: [{ type: "input_text", text: extractTextContent(message.content) }],
  }));
  const maxTokens = typeof payload.max_completion_tokens === "number" ? payload.max_completion_tokens : NORMAL_COMPLETION_TOKENS;
  return { model, input, stream: true, max_output_tokens: maxTokens, ...(reasoning ? { reasoning } : {}) };
}

async function fetchWithStreamStartDeadline(endpoint: string, headers: Record<string, string>, payload: Record<string, unknown>) {
  const controller = new AbortController();
  // This deadline covers only connection/first response. Once SSE has begun,
  // readOpenAIStream enforces an idle deadline instead of killing healthy,
  // actively streaming prose after an arbitrary total duration.
  const timer = setTimeout(() => controller.abort(), AI_STREAM_START_TIMEOUT_MS);
  try {
    return await fetch(endpoint, { method: "POST", headers, signal: controller.signal, body: JSON.stringify(payload) });
  } finally {
    clearTimeout(timer);
  }
}

function extractTextContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function unfinishedTranslationReason(finishReason: string | null) {
  return finishReason && finishReason !== "stop" ? `AI kết thúc bản dịch chưa hoàn tất (${finishReason}).` : null;
}

async function readOpenAIStream(response: Response, onProgress: (partial: string) => Promise<void>, onHeartbeat: () => Promise<void>) {
  if (!response.body) throw new Error("AI provider không trả stream bản dịch.");
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const payload = await response.json().catch(() => null) as {
      choices?: Array<{ message?: { content?: unknown }; text?: unknown; finish_reason?: string | null }>;
      usage?: TokenUsage | null;
      error?: { message?: string } | string;
    } | null;
    if (payload?.error) {
      const msg = typeof payload.error === "string" ? payload.error : payload.error.message ?? JSON.stringify(payload.error);
      throw new Error(`AI provider trả lỗi: ${msg}`);
    }
    const choice = payload?.choices?.[0];
    const content = extractTextContent(choice?.message?.content) || (typeof choice?.text === "string" ? choice.text : "");
    const finishReason = choice?.finish_reason ?? null;
    const incompleteReason = unfinishedTranslationReason(finishReason);
    if (!content && !incompleteReason) {
      throw new Error(`AI provider không trả nội dung${choice?.finish_reason ? ` (finish_reason: ${choice.finish_reason})` : ""}.`);
    }
    if (content && !incompleteReason) await onProgress(content);
    return { content, usage: normalizeTokenUsage(payload?.usage ?? null), finishReason, incompleteReason };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let rawFallback = "";
  let sawSseData = false;
  let content = "";
  let receivedFirstToken = false;
  let usage: TokenUsage | null = null;
  let finishReason: string | null = null;
  let reasoningChars = 0;
  let providerError: string | null = null;
  let sawDone = false;
  let lastReported = 0;
  let tokenSinceHeartbeat = false;
  let lastHeartbeatAt = 0;
  let terminalDeadline: number | null = null;
  let responsesProtocol = false;
  const readWithIdleDeadline = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<null>((resolve, reject) => {
          timer = setTimeout(() => terminalDeadline !== null ? resolve(null) : reject(new Error("AI stream không có token mới quá 45 giây.")),
            terminalDeadline === null ? AI_STREAM_IDLE_TIMEOUT_MS : Math.max(0, terminalDeadline - Date.now()));
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const consume = (line: string) => {
    if (line.startsWith(":")) {
      // SSE keepalive comment (e.g. OpenRouter's `: OPENROUTER PROCESSING`).
      tokenSinceHeartbeat = true;
      return false;
    }
    if (!line.startsWith("data:")) return false;
    sawSseData = true;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") { if (data === "[DONE]") sawDone = true; return data === "[DONE]"; }
    try {
      const chunk = JSON.parse(data) as {
        type?: string;
        delta?: unknown;
        response?: { status?: string; error?: { message?: string; code?: string } | null; incomplete_details?: { reason?: string } | null; usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number } | null };
        choices?: Array<{
          delta?: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown };
          message?: { content?: unknown };
          text?: unknown;
          finish_reason?: string | null;
        }>;
        usage?: TokenUsage | null;
        error?: { message?: string } | string;
      };
      if (chunk.error) {
        providerError = typeof chunk.error === "string" ? chunk.error : chunk.error.message ?? JSON.stringify(chunk.error);
        return true;
      }
      if (typeof chunk.type === "string" && chunk.type.startsWith("response.")) {
        responsesProtocol = true;
        if (chunk.type === "response.output_text.delta" && typeof chunk.delta === "string") {
          content += chunk.delta;
          tokenSinceHeartbeat = true;
          if (!receivedFirstToken) { receivedFirstToken = true; console.info("AI Responses stream received first token"); }
        }
        if (["response.completed", "response.incomplete", "response.failed"].includes(chunk.type)) {
          const status = chunk.response?.status;
          const reason = chunk.response?.incomplete_details?.reason;
          if (chunk.response?.usage) usage = {
            prompt_tokens: chunk.response.usage.input_tokens,
            completion_tokens: chunk.response.usage.output_tokens,
            total_tokens: chunk.response.usage.total_tokens,
          };
          if (chunk.type === "response.failed" || status === "failed") {
            providerError = `Responses thất bại${chunk.response?.error?.code ? ` (${chunk.response.error.code})` : ""}.`;
            return true;
          }
          if (chunk.type === "response.incomplete" || status === "incomplete" || reason) finishReason = reason === "max_output_tokens" ? "length" : reason ?? "incomplete";
          else if (status === "completed") finishReason = "stop";
          else finishReason = "unknown_status";
          terminalDeadline = Date.now() + AI_STREAM_USAGE_GRACE_MS;
        }
        return Boolean(finishReason && usage);
      }
      const choice = chunk.choices?.[0];
      const delta = extractTextContent(choice?.delta?.content)
        || extractTextContent(choice?.message?.content)
        || (typeof choice?.text === "string" ? choice.text : "");
      const reasoning = extractTextContent(choice?.delta?.reasoning) || extractTextContent(choice?.delta?.reasoning_content);
      if (reasoning) {
        reasoningChars += reasoning.length;
        tokenSinceHeartbeat = true;
      }
      if (delta && !receivedFirstToken) {
        receivedFirstToken = true;
        console.info("AI stream received first token");
      }
      content += delta;
      if (delta) tokenSinceHeartbeat = true;
      if (chunk.usage) usage = chunk.usage;
      if (choice?.finish_reason && !finishReason) {
        finishReason = choice.finish_reason;
        terminalDeadline = Date.now() + AI_STREAM_USAGE_GRACE_MS;
      }
      // Usage may arrive in a separate SSE packet after finish_reason.
      // Never let a missing usage trailer hold a completed stream open.
      return Boolean(finishReason && usage);
    } catch {
      // Ignore provider keepalives or non-JSON SSE metadata; valid content
      // arrives in regular `data: { ... }` messages.
      return false;
    }
  };
  let finished = false;
  while (true) {
    let packet: ReadableStreamReadResult<Uint8Array> | null;
    try {
      packet = await readWithIdleDeadline();
    } catch (error) {
      if (terminalDeadline === null) {
        void reader.cancel().catch(() => undefined);
        throw error;
      }
      // A transport error after the terminal event only loses the optional
      // usage trailer. It cannot undo a stop or turn a length into a success.
      packet = null;
    }
    if (!packet) { void reader.cancel().catch(() => undefined); break; }
    const { done, value } = packet;
    const decoded = decoder.decode(value, { stream: !done });
    if (!sawSseData && rawFallback.length < 16_384) rawFallback += decoded;
    buffer += decoded;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) finished = consume(line) || finished;
    if (!terminalDeadline && !finished && tokenSinceHeartbeat && Date.now() - lastHeartbeatAt >= 5_000) {
      await onHeartbeat();
      lastHeartbeatAt = Date.now();
      tokenSinceHeartbeat = false;
    }
    // Persist at useful reading increments without pausing SSE consumption for
    // several Supabase writes every few tokens. The final partial is always
    // flushed below, so this only reduces write amplification.
    if (!terminalDeadline && !finished && content.length - lastReported >= 360) { await onProgress(content); lastReported = content.length; }
    if (done || finished || (terminalDeadline !== null && Date.now() >= terminalDeadline)) {
      if (!done) void reader.cancel().catch(() => undefined);
      break;
    }
  }
  if (buffer) consume(buffer);
  if (!sawSseData && !content && rawFallback.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawFallback) as {
        choices?: Array<{ message?: { content?: unknown }; text?: unknown; finish_reason?: string | null }>;
        usage?: TokenUsage | null;
        error?: { message?: string } | string;
      };
      if (parsed.error) {
        providerError = typeof parsed.error === "string" ? parsed.error : parsed.error.message ?? JSON.stringify(parsed.error);
      } else {
        const choice = parsed.choices?.[0];
        content = extractTextContent(choice?.message?.content) || (typeof choice?.text === "string" ? choice.text : "");
        if (parsed.usage) usage = parsed.usage;
        if (choice?.finish_reason) finishReason = choice.finish_reason;
      }
    } catch {
      // Fall through to diagnostic error below.
    }
  }
  const incompleteReason = providerError ? `AI provider báo lỗi khi stream: ${providerError.slice(0, 200)}.`
    : unfinishedTranslationReason(finishReason)
      ?? (sawSseData && !finishReason && (responsesProtocol || !sawDone) ? "Stream AI bị ngắt trước tín hiệu hoàn tất." : null);
  if (incompleteReason) console.warn("AI stream ended without a valid completion", { protocol: responsesProtocol ? "responses" : "chat", finishReason, sawDone, outputChars: content.length, providerError: Boolean(providerError) });
  if (content.length > lastReported && !incompleteReason) await onProgress(content);
  if (!content && !incompleteReason) {
    if (finishReason === "content_filter") {
      throw new Error("AI provider chặn nội dung chương này (content_filter).");
    }
    throw new Error(`AI provider không trả nội dung stream${finishReason ? ` (finish_reason: ${finishReason})` : ""}${reasoningChars > 0 ? ` [reasoning: ${reasoningChars} ký tự]` : ""}.`);
  }
  return { content, usage: normalizeTokenUsage(usage), finishReason, incompleteReason };
}

function normalizeTokenUsage(usage: TokenUsage | null): { promptTokens: number; completionTokens: number; totalTokens: number } | null {
  if (!usage) return null;
  const promptTokens = usage.prompt_tokens;
  const completionTokens = usage.completion_tokens;
  const totalTokens = usage.total_tokens;
  if (
    typeof promptTokens !== "number" || !Number.isInteger(promptTokens) || promptTokens < 0
    || typeof completionTokens !== "number" || !Number.isInteger(completionTokens) || completionTokens < 0
    || typeof totalTokens !== "number" || !Number.isInteger(totalTokens) || totalTokens < 0
  ) return null;
  return { promptTokens, completionTokens, totalTokens };
}

async function recordTokenUsage(env: Env, ownerId: string, usage: { promptTokens: number; completionTokens: number; totalTokens: number }) {
  await rpc(env, "record_ai_token_usage", {
    p_owner_id: ownerId,
    p_prompt_tokens: usage.promptTokens,
    p_completion_tokens: usage.completionTokens,
    p_total_tokens: usage.totalTokens,
  });
}

async function refreshModels(env: Env) {
  const response = await fetch(`${env.AI_BASE_URL.replace(/\/$/, "")}/models`, { headers: { authorization: `Bearer ${env.AI_API_KEY}` } });
  if (!response.ok) throw new Error("Không thể đồng bộ model.");
  const payload = await response.json() as { data?: Array<{ id?: string }> };
  const models = (payload.data ?? []).map((model) => model.id).filter((id): id is string => Boolean(id));
  if (!models.length) return;
  await rest(env, "/rest/v1/provider_models", { method: "POST", headers: { Prefer: "resolution=merge-duplicates" }, body: JSON.stringify(models.map((id) => ({ id, refreshed_at: new Date().toISOString() }))) });
}

async function crawlChapter(env: Env, sourceUrl: string, expectedNumber?: number, bookId?: string): Promise<Chapter> {
  const url = new URL(sourceUrl);
  const isXsw = ["m.xsw.tw", "www.xsw.tw"].includes(url.hostname) && /^\/\d+\/\d+\.html$/.test(url.pathname);
  const isPiaotia = ["www.piaotia.com", "piaotia.com"].includes(url.hostname) && /^\/html\/\d+\/\d+\/\d+\.html$/.test(url.pathname);
  const is85Novel = url.hostname === "www.85novel.com" && /^\/book\/2500946\/\d+\.html$/.test(url.pathname);
  const isXiaoshuoren = url.hostname === "www.xiaoshuoren.com" && /^\/hongmengbatijue\/\d+(?:_\d+)?\/$/.test(url.pathname);
  const isHongmengSource = is85Novel || isPiaotia || isXiaoshuoren;
  if (url.protocol !== "https:" || (!isXsw && !isHongmengSource)) throw new Error("Nguồn không được hỗ trợ.");
  if (!env.CRAWL_BRIDGE_URL || !env.CRAWL_BRIDGE_SECRET) throw new NonRetriableError("Crawler bridge chưa được cấu hình.");
  const params = new URLSearchParams({ url: url.toString() });
  if (expectedNumber != null) params.set("expectedNumber", String(expectedNumber));
  const payload = await requestCrawlBridge(env, params);
  if (typeof payload.sourceText !== "string" || !payload.sourceText || typeof payload.externalId !== "string") {
    const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics.slice(0, 8) as CrawlDiagnostic[] : [];
    throw new CrawlFailure(typeof payload.error === "string" ? payload.error : `Crawler bridge trả payload thiếu dữ liệu (HTTP ${String(payload.status ?? "?")}).`, diagnostics);
  }
  const chapter = payload as unknown as Omit<Chapter, "contentHash">;
  // 85novel is the Hongmeng backup. Short partial DOM subtrees can contain
  // 500+ characters and previously passed validation as complete chapters.
  const minChapterChars = isXiaoshuoren ? 1_600 : is85Novel || isHongmengPiaotiaSource(url.hostname, url.toString()) || isHongmengXswSource(url.toString()) ? 1_200 : 80;
  if (!chapter.number || !/^第\s*\d+\s*章/.test(chapter.title) || chapter.sourceText.trim().length < minChapterChars) {
    throw new CrawlFailure(`Dữ liệu chương không đạt kiểm tra chất lượng: title=${chapter.title.slice(0, 80)}, number=${chapter.number ?? "null"}, chars=${chapter.sourceText.length}.`, []);
  }
  if (isHongmengSource && bookId && expectedNumber != null) {
    await validateHongmengChapterOrder(env, bookId, expectedNumber, chapter.sourceText);
  }
  const sourceText = chapter.sourceText;
  return { ...chapter, sourceText, contentHash: await sha256(sourceText) };
}

async function crawlWithBackup(env: Env, sourceUrl: string, expectedNumber: number | undefined, jobId: string, bookId: string): Promise<Chapter> {
  try {
    const primary = await crawlChapter(env, sourceUrl, expectedNumber, bookId);
    if (expectedNumber != null && primary.number !== expectedNumber) throw new CrawlFailure(`Số chương lệch: cần ${expectedNumber}, nguồn trả ${primary.number ?? "không có"}.`, []);
    return primary;
  } catch (primaryError) {
    const host = safeHost(sourceUrl);
    const isHongmengPrimary = isHongmengPiaotiaSource(host, sourceUrl) || isHongmengXswSource(sourceUrl)
      || host === "www.85novel.com"
      || host === "www.xiaoshuoren.com";
    if (!isHongmengPrimary || expectedNumber == null) throw primaryError;

    const candidates: Array<{ name: string; lookup: () => Promise<string | null> }> = [];
    if (!isHongmengXswSource(sourceUrl)) candidates.push({ name: "XSW", lookup: async () => {
      const result = await requestCrawlBridge(env, new URLSearchParams({ sourceChapter: "xsw", number: String(expectedNumber) }));
      return typeof result.chapterUrl === "string" ? result.chapterUrl : null;
    } });
    if (host !== "www.85novel.com") candidates.push({ name: "85novel", lookup: () => backupChapterUrl(env, expectedNumber) });
    if (host !== "www.xiaoshuoren.com") candidates.push({ name: "Xiaoshuoren", lookup: () => xiaoshuorenChapterUrl(env, expectedNumber) });
    const errors = [`Nguồn chính (${host}): ${safeCrawlError(primaryError)}`];
    const diagnostics = [...crawlDiagnostics(primaryError)];

    for (const candidate of candidates) {
      try {
        const backupUrl = await candidate.lookup();
        if (!backupUrl) {
          errors.push(`${candidate.name}: chưa liệt kê chương ${expectedNumber}`);
          continue;
        }
        console.warn("Hongmeng crawl source rejected; trying backup", { jobId, chapterNumber: expectedNumber, failedHost: host, backupHost: new URL(backupUrl).hostname, source: candidate.name, error: safeCrawlError(primaryError) });
        const chapter = await crawlChapter(env, backupUrl, expectedNumber, bookId);
        if (chapter.number !== expectedNumber) throw new CrawlFailure(`Backup lệch số chương: cần ${expectedNumber}, nguồn trả ${chapter.number ?? "không có"}.`);
        return chapter;
      } catch (backupError) {
        errors.push(`${candidate.name}: ${safeCrawlError(backupError)}`);
        diagnostics.push(...crawlDiagnostics(backupError));
      }
    }
    throw new CrawlFailure(`Crawl chương ${expectedNumber} thất bại. ${errors.join(". ")}`, diagnostics);
  }
}

async function validateHongmengChapterOrder(env: Env, bookId: string, chapterNumber: number, sourceText: string): Promise<void> {
  if (chapterNumber <= 1) return;
  const [previous] = await rest<Array<{ source_text: string | null }>>(
    env,
    `/rest/v1/chapters?book_id=eq.${bookId}&chapter_number=eq.${chapterNumber - 1}&select=source_text&limit=1`,
  );
  if (!previous?.source_text) return;

  const lastPreviousParagraph = previous.source_text.split(/\n\s*\n+/).filter(Boolean).at(-1) ?? "";
  const quotedAnchors = [...lastPreviousParagraph.matchAll(/[“"「『]([^”"」』]{4,80})[”"」』]/g)];
  const anchor = quotedAnchors.at(-1)?.[1]?.trim();
  if (!anchor) return;

  const normalize = (value: string) => value.normalize("NFKC").replace(/[\s“”"「」『』，。！？、：；,.!?;:…]/g, "");
  const normalizedAnchor = normalize(anchor);
  const paragraphs = sourceText.split(/\n\s*\n+/).filter(Boolean);
  const anchorIndex = paragraphs.findIndex((paragraph) => normalize(paragraph).includes(normalizedAnchor));
  if (anchorIndex <= 0) return;

  const precedingLength = paragraphs.slice(0, anchorIndex).join("\n\n").length;
  // A chapter may quote the previous chapter naturally. Treat a deep hand-off
  // point as suspicious, but do not try to rotate it: the source can interleave
  // groups rather than provide one simple cyclic rotation. Failing closed is
  // safer than saving a readable-length chapter in the wrong narrative order.
  if (precedingLength < sourceText.length * 0.6) return;

  throw new CrawlFailure(`Nguồn truyện trả chương ${chapterNumber} có điểm nối với chương trước nằm sâu ở đoạn ${anchorIndex + 1}/${paragraphs.length}; thứ tự nội dung không đáng tin nên đã dừng trước khi lưu/dịch.`, []);
}

async function selectFresherSource(env: Env, expectedNumber: number, primaryLatest: number | null, jobId: string) {
  try {
    const [primaryResult, backup85Result, backupXiaoshuorenResult, xswResult] = await Promise.allSettled([
      requestCrawlBridge(env, new URLSearchParams({ sourceLatest: "piaotia" })),
      requestCrawlBridge(env, new URLSearchParams({ backup: "hongmeng", latest: "1" })),
      requestCrawlBridge(env, new URLSearchParams({ backup: "xiaoshuoren", latest: "1" })),
      requestCrawlBridge(env, new URLSearchParams({ sourceChapter: "xsw", number: String(expectedNumber) })),
    ]);
    const primary = primaryResult.status === "fulfilled" ? primaryResult.value : null;
    const backup85 = backup85Result.status === "fulfilled" ? backup85Result.value : null;
    const backupXiaoshuoren = backupXiaoshuorenResult.status === "fulfilled" ? backupXiaoshuorenResult.value : null;
    const xsw = xswResult.status === "fulfilled" ? xswResult.value : null;
    if (primaryResult.status === "rejected") console.warn("Hongmeng primary latest lookup failed", { jobId, error: safeCrawlError(primaryResult.reason) });
    if (backup85Result.status === "rejected") console.warn("Hongmeng 85novel latest lookup failed", { jobId, error: safeCrawlError(backup85Result.reason) });
    if (backupXiaoshuorenResult.status === "rejected") console.warn("Hongmeng Xiaoshuoren latest lookup failed", { jobId, error: safeCrawlError(backupXiaoshuorenResult.reason) });
    if (xswResult.status === "rejected") console.warn("Hongmeng XSW lookup failed", { jobId, error: safeCrawlError(xswResult.reason) });
    const primaryLatestNumber = primary && "latestNumber" in primary && typeof primary.latestNumber === "number" ? primary.latestNumber : primaryLatest ?? 0;
    const backup85LatestNumber = backup85 && "latestNumber" in backup85 && typeof backup85.latestNumber === "number" ? backup85.latestNumber : 0;
    const backupXiaoshuorenLatestNumber = backupXiaoshuoren && "latestNumber" in backupXiaoshuoren && typeof backupXiaoshuoren.latestNumber === "number" ? backupXiaoshuoren.latestNumber : 0;
    const xswLatestNumber = xsw && typeof xsw.latestNumber === "number" ? xsw.latestNumber : 0;

    const newestAvailable = Math.max(primaryLatestNumber, backup85LatestNumber, backupXiaoshuorenLatestNumber, xswLatestNumber);
    if (newestAvailable < expectedNumber || newestAvailable <= (primaryLatest ?? 0)) return null;
    if (xswLatestNumber === newestAvailable && xsw && typeof xsw.chapterUrl === "string") {
      console.info("Hongmeng freshness check selected XSW", { jobId, expectedNumber, xswLatestNumber, primaryLatestNumber, backup85LatestNumber, backupXiaoshuorenLatestNumber });
      return xsw.chapterUrl;
    }

    // Pick the freshest mirror that actually lists the next required chapter.
    // In particular, resolve Piaotia from its index when the last saved 85novel
    // page has no next link; otherwise the crawler incorrectly reports done.
    if (backupXiaoshuorenLatestNumber === newestAvailable) {
      const xiaoshuorenUrl = await xiaoshuorenChapterUrl(env, expectedNumber);
      if (xiaoshuorenUrl) {
        console.info("Hongmeng freshness check selected Xiaoshuoren", { jobId, expectedNumber, primaryLatestNumber, backup85LatestNumber, backupXiaoshuorenLatestNumber, selectedHost: "www.xiaoshuoren.com" });
        return xiaoshuorenUrl;
      }
      console.warn("Xiaoshuoren is freshest but does not expose the next expected chapter", { jobId, expectedNumber, primaryLatestNumber, backup85LatestNumber, backupXiaoshuorenLatestNumber });
    }
    if (backup85LatestNumber === newestAvailable) {
      const backupUrl = await backupChapterUrl(env, expectedNumber);
      if (backupUrl) {
        console.info("Hongmeng freshness check selected 85novel", { jobId, expectedNumber, primaryLatestNumber, backup85LatestNumber, backupXiaoshuorenLatestNumber, selectedHost: "www.85novel.com" });
        return backupUrl;
      }
      console.warn("85novel is ahead but does not expose the next expected chapter", { jobId, expectedNumber, primaryLatestNumber, backup85LatestNumber, backupXiaoshuorenLatestNumber });
    }
    if (primaryLatestNumber === newestAvailable) {
      const piaotiaUrl = await piaotiaChapterUrl(env, expectedNumber);
      if (piaotiaUrl) {
        console.info("Hongmeng freshness check selected Piaotia", { jobId, expectedNumber, primaryLatestNumber, backup85LatestNumber, backupXiaoshuorenLatestNumber, selectedHost: "www.piaotia.com" });
        return piaotiaUrl;
      }
      console.warn("Piaotia is freshest but does not expose the next expected chapter", { jobId, expectedNumber, primaryLatestNumber, backup85LatestNumber, backupXiaoshuorenLatestNumber });
    }
    return null;
  } catch (error) {
    console.warn("Hongmeng source freshness comparison failed; keeping primary", { jobId, expectedNumber, error: safeCrawlError(error) });
    return null;
  }
}

async function backupChapterUrl(env: Env, number: number) {
  const payload = await requestCrawlBridge(env, new URLSearchParams({ backup: "hongmeng", number: String(number) }));
  return "chapterUrl" in payload && typeof payload.chapterUrl === "string" ? payload.chapterUrl : null;
}
async function piaotiaChapterUrl(env: Env, number: number) {
  const payload = await requestCrawlBridge(env, new URLSearchParams({ sourceChapter: "piaotia", number: String(number) }));
  return "chapterUrl" in payload && typeof payload.chapterUrl === "string" ? payload.chapterUrl : null;
}

async function xiaoshuorenChapterUrl(env: Env, number: number) {
  const payload = await requestCrawlBridge(env, new URLSearchParams({ backup: "xiaoshuoren", number: String(number) }));
  return "chapterUrl" in payload && typeof payload.chapterUrl === "string" ? payload.chapterUrl : null;
}

async function requestCrawlBridge(env: Env, params: URLSearchParams): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 18_000);
  try {
    const response = await fetch(`${env.CRAWL_BRIDGE_URL.replace(/\/$/, "")}?${params}`, { headers: { "x-crawl-bridge-secret": env.CRAWL_BRIDGE_SECRET }, signal: controller.signal });
    const text = await response.text();
    let payload: Record<string, unknown>;
    try { payload = JSON.parse(text) as Record<string, unknown>; }
    catch { throw new CrawlFailure(`Crawler bridge trả HTTP ${response.status} nhưng body không phải JSON (${text.slice(0, 120)}).`); }
    if (!response.ok) throw new CrawlFailure(`Crawler bridge HTTP ${response.status}: ${String(payload.error ?? response.statusText).slice(0, 400)}`, Array.isArray(payload.diagnostics) ? payload.diagnostics.slice(0, 8) as CrawlDiagnostic[] : []);
    return payload;
  } catch (error) {
    if (controller.signal.aborted) throw new CrawlFailure("Crawler bridge timeout sau 18 giây.");
    throw error;
  } finally { clearTimeout(timer); }
}

function isHongmengPiaotiaSource(host: string, sourceUrl: string | null) {
  return ["www.piaotia.com", "piaotia.com"].includes(host) && Boolean(sourceUrl && /\/html\/15\/15390\//.test(sourceUrl));
}
function isHongmengXswSource(value: string | null) {
  try { const url = new URL(value ?? ""); return url.protocol === "https:" && ["m.xsw.tw", "www.xsw.tw"].includes(url.hostname) && /^\/1713265\/\d+\.html$/.test(url.pathname); } catch { return false; }
}
function isHongmengXswDirectoryUrl(value: string) {
  try { const url = new URL(value); return url.protocol === "https:" && ["m.xsw.tw", "www.xsw.tw"].includes(url.hostname) && /^\/1713265\/(?:page-\d+(?:-1)?\.html)?$/.test(url.pathname); } catch { return false; }
}
function safeHost(value: string | null) { try { return value ? new URL(value).hostname : ""; } catch { return "invalid-url"; } }
function crawlDiagnostics(error: unknown) { return error instanceof CrawlFailure ? error.diagnostics : []; }
function safeCrawlError(error: unknown) { return (error instanceof Error ? error.message : "Lỗi không xác định").replace(/https?:\/\/[^\s"']+/gi, "[url]").replace(/[\r\n]+/g, " ").slice(0, 1_400); }
function isPiaotiaDirectoryUrl(value: string) {
  try {
    const url = new URL(value);
    return (url.hostname === "www.piaotia.com" || url.hostname === "piaotia.com")
      && /^\/html\/\d+\/\d+\/(?:index\.html)?$/i.test(url.pathname);
  } catch {
    return false;
  }
}
async function sha256(value: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((byte) => byte.toString(16).padStart(2, "0")).join(""); }
function constantTimeEqual(left: string, right: string) { const a = new TextEncoder().encode(left); const b = new TextEncoder().encode(right); if (!a.length || !b.length) return false; let diff = a.length ^ b.length; for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i % a.length] ?? 0) ^ (b[i % b.length] ?? 0); return diff === 0; }
function adminHeaders(env: Env) { return { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, "content-type": "application/json" }; }
async function rest<T = unknown>(env: Env, path: string, init: RequestInit = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SUPABASE_REQUEST_TIMEOUT_MS);
  let response: Response;
  let text: string;
  try {
    response = await fetch(`${env.SUPABASE_URL}${path}`, { ...init, headers: { ...adminHeaders(env), ...init.headers }, signal: controller.signal });
    text = await response.text();
  } catch (error) {
    if (controller.signal.aborted) throw new Error("Supabase request timeout.");
    throw error;
  } finally {
    clearTimeout(timer);
  }
  // A short PostgREST error is sufficient to diagnose schema/RPC issues. Secrets
  // only live in request headers, never in this response or log line.
  if (!response.ok) throw new Error(`Supabase HTTP ${response.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}
async function rpc<T>(env: Env, name: string, body: unknown = {}) { return rest<T>(env, `/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(body) }); }
async function done(env: Env, table: string, id: string) { await rest(env, `/rest/v1/${table}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "done", finished_at: new Date().toISOString(), locked_at: null, error_message: null }) }); }
async function continueBackfill(env: Env, id: string, nextUrl: string) {
  await rest(env, `/rest/v1/crawl_jobs?id=eq.${id}`, {
    method: "PATCH",
    body: JSON.stringify({ status: "queued", start_url: nextUrl, attempts: 0, next_run_at: new Date().toISOString(), locked_at: null, error_message: null }),
  });
}
async function setTranslationChapterStatus(env: Env, jobId: string, status: "queued" | "failed", errorMessage: string | null = null) {
  const [job] = await rest<{ chapter_id: string }[]>(env, `/rest/v1/translation_jobs?id=eq.${jobId}&select=chapter_id`);
  if (job) await rest(env, `/rest/v1/chapters?id=eq.${job.chapter_id}`, { method: "PATCH", body: JSON.stringify({ translation_status: status, translation_error: errorMessage, ...(status === "failed" ? { translation_chunk_draft: null } : {}) }) });
}

async function setCurrentTranslationChunkStatus(env: Env, jobId: string, status: "queued" | "failed", errorMessage: string | null) {
  try {
    const [job] = await rest<Array<{ chapter_id: string; chapters: { translation_cursor: number | null } | Array<{ translation_cursor: number | null }> }>>(env, `/rest/v1/translation_jobs?id=eq.${jobId}&select=chapter_id,chapters!inner(translation_cursor)&limit=1`);
    const chapter = firstRelation(job?.chapters);
    if (!job || !chapter) return;
    await rest(env, `/rest/v1/translation_chunks?chapter_id=eq.${job.chapter_id}&source_start=eq.${Math.max(0, chapter.translation_cursor ?? 0)}&status=eq.running`, {
      method: "PATCH",
      body: JSON.stringify({ status, claim_token: null, locked_at: null, error_message: errorMessage, updated_at: new Date().toISOString(), ...(status === "failed" ? { finished_at: new Date().toISOString() } : {}) }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (!/PGRST205|translation_chunks/.test(message)) throw error;
  }
}

async function wakeNextTranslationChunk(env: Env) {
  try {
    await enqueueTranslationWork(env);
  } catch (error) {
    // The durable queued checkpoint will still be claimed by the 5-minute
    // cron signal. It is never retried here as a paid AI call.
    console.error("Checkpoint queue wake failed", error instanceof Error ? error.message : "unknown error");
  }
}

async function enqueueTranslationWork(env: Env) {
  await env.TRANSLATION_QUEUE.send({ kind: "translation" });
}
async function enqueueCrawlWork(env: Env) {
  await env.TRANSLATION_QUEUE.send({ kind: "crawl" });
}

async function hasReadyTranslationJob(env: Env) {
  const rows = await rest<Array<{ id: string }>>(env, "/rest/v1/translation_jobs?status=eq.queued&next_run_at=lte.now()&select=id&limit=1");
  return rows.length > 0;
}
async function retry(env: Env, table: string, id: string, attempts: number, error: unknown): Promise<boolean> {
  const maxMessageLength = table === "crawl_jobs" ? 1_600 : 500;
  const message = safeCrawlError(error).slice(0, maxMessageLength);
  // Retry only known transient transport failures. A checkpoint is at most
  // ~500 source characters, so the worst case is two duplicate requests —
  // never an unbounded paid loop. Validation, quota and malformed output stay
  // terminal and require explicit recovery.
  const retryableTranslationFailure = table === "translation_jobs"
    && attempts < MAX_TRANSIENT_TRANSLATION_ATTEMPTS
    && /AI stream|Stream AI bị ngắt trước tín hiệu hoàn tất|AI provider HTTP (?:408|409|429|5\d\d)|AI provider báo lỗi khi stream|overloaded|overload|temporarily unavailable|try again later|network|fetch|timeout|aborted/i.test(message);
  const retryableCrawlFailure = table === "crawl_jobs"
    && attempts < 3
    && /HTTP (?:408|425|429|5\d\d)|network|fetch|timeout|aborted|bridge timeout/i.test(message);
  if (retryableCrawlFailure) {
    const retryNumber = attempts;
    const delayMs = Math.min(15 * 60_000, 30_000 * 2 ** Math.max(0, retryNumber - 1));
    const retryMessage = `Crawler gặp lỗi kết nối tạm thời; tự thử lại lần ${retryNumber}/2 sau ${Math.ceil(delayMs / 1000)} giây. ${message}`;
    await rest(env, `/rest/v1/crawl_jobs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "queued", next_run_at: new Date(Date.now() + delayMs).toISOString(), locked_at: null, error_message: retryMessage }) });
    return true;
  }
  if (retryableTranslationFailure) {
    const retryNumber = attempts;
    // Provider overload is transient but immediate retries amplify the outage.
    // Back off from 30s to 15m while resuming only the unfinished checkpoint.
    const delayMs = Math.min(15 * 60_000, 30_000 * 2 ** Math.max(0, retryNumber - 1));
    const retryMessage = `Provider tạm gián đoạn; Worker sẽ tự thử lại lần ${retryNumber}/${MAX_TRANSIENT_TRANSLATION_ATTEMPTS - 1} sau ${Math.ceil(delayMs / 1000)} giây từ checkpoint đã lưu.`;
    await rest(env, `/rest/v1/${table}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "queued", next_run_at: new Date(Date.now() + delayMs).toISOString(), locked_at: null, error_message: retryMessage }) });
    await setCurrentTranslationChunkStatus(env, id, "queued", retryMessage);
    await setTranslationChapterStatus(env, id, "queued", retryMessage);
    return true;
  }
  await rest(env, `/rest/v1/${table}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "failed", finished_at: new Date().toISOString(), locked_at: null, error_message: message }) });
  if (table === "translation_jobs") {
    await setCurrentTranslationChunkStatus(env, id, "failed", message);
    await setTranslationChapterStatus(env, id, "failed", message);
  }
  return false;
}
async function handleFailure(env: Env, table: string, id: string, attempts: number, error: unknown): Promise<boolean> {
  if (error instanceof NonRetriableError) {
    await rest(env, `/rest/v1/${table}?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "failed", finished_at: new Date().toISOString(), locked_at: null, error_message: error.message.slice(0, 500) }) });
    if (table === "translation_jobs") {
      await setCurrentTranslationChunkStatus(env, id, "failed", error.message);
      await setTranslationChapterStatus(env, id, "failed", error.message);
    }
    return false;
  }
  return retry(env, table, id, attempts, error);
}
function nextVietnamBudgetReset() {
  // Vietnam has no DST. Build the next 00:05 Asia/Ho_Chi_Minh instant rather
  // than using Date#setUTCHours(), which previously resumed at 07:05 local.
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const value = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)]));
  return new Date(Date.UTC(value.year, value.month - 1, value.day + 1, 0, 5) - 7 * 60 * 60 * 1000);
}

async function deferForBudget(env: Env, id: string) { const resetAt = nextVietnamBudgetReset(); const message = "Đã chạm ngân sách AI hôm nay; tăng giới hạn trong Settings để tiếp tục ngay, hoặc chờ ngày mai."; await rest(env, `/rest/v1/translation_jobs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "queued", attempts: 0, next_run_at: resetAt.toISOString(), locked_at: null, error_message: message }) }); await setTranslationChapterStatus(env, id, "queued", message); }
async function deferForNextRun(env: Env, id: string, attempts: number) { const message = "Đã đạt số chương dịch cho lần chạy Worker này; sẽ tiếp tục ở lượt kế tiếp."; await rest(env, `/rest/v1/translation_jobs?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ status: "queued", attempts: Math.max(0, attempts - 1), next_run_at: new Date(Date.now() + 4 * 60_000).toISOString(), locked_at: null, error_message: message }) }); await setTranslationChapterStatus(env, id, "queued", message); }
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } }); }
