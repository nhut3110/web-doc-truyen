import { requireAllowedUser } from "@/lib/access";
import { NextRequest, NextResponse } from "next/server";

// Keep monitor reporting aligned with the Worker and reader recovery policy.
const STALE_AFTER_MS = 2 * 60_000;

type ChapterRow = {
  id: string;
  chapter_number: number | null;
  title: string;
  translation_status: "idle" | "queued" | "translating" | "ready" | "failed";
  translation_progress: number;
  translation_error: string | null;
  translation_cursor: number;
};

function vietnamToday() {
  const parts = new Intl.DateTimeFormat("en", { timeZone: "Asia/Ho_Chi_Minh", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const value = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireAllowedUser(request);
    const { id } = await context.params;
    const database = user.database;
    const { data: book, error: bookError } = await database
      .from("books")
      .select("id,title,source_domain,last_read_number,updated_at")
      .eq("id", id)
      .maybeSingle();
    if (bookError) throw bookError;
    if (!book) return NextResponse.json({ error: "Không tìm thấy truyện." }, { status: 404 });

    const statuses = ["idle", "queued", "translating", "ready", "failed"] as const;
    const chapterFields = "id,chapter_number,title,translation_status,translation_progress,translation_error,translation_cursor";
    const chunkStatuses = ["queued", "running", "done", "failed"] as const;
    const [countResults, failedResult, pendingResult, jobsResult, crawlResult, usageResult, memoryResult, chunkResults] = await Promise.all([
      Promise.all(statuses.map((status) => database.from("chapters").select("id", { count: "exact", head: true }).eq("book_id", id).eq("translation_status", status))),
      database.from("chapters").select(chapterFields).eq("book_id", id).eq("translation_status", "failed").order("chapter_number").limit(12),
      database.from("chapters").select(chapterFields).eq("book_id", id).in("translation_status", ["queued", "translating"]).order("chapter_number").limit(12),
      database.from("translation_jobs").select("id,chapter_id,status,attempts,next_run_at,locked_at,error_message,created_at,finished_at,chapters!inner(book_id,chapter_number,title)").eq("chapters.book_id", id).order("created_at", { ascending: false }).limit(20),
      database.from("crawl_jobs").select("id,status,kind,source,attempts,next_run_at,locked_at,error_message,chapters_added,created_at,finished_at").eq("book_id", id).order("created_at", { ascending: false }).limit(10),
      database.from("ai_daily_usage").select("request_count,input_chars,prompt_tokens,completion_tokens,total_tokens,token_usage_request_count").eq("owner_id", user.id).eq("usage_date", vietnamToday()).maybeSingle(),
      database.from("translation_memory_terms").select("source_term", { count: "exact", head: true }).eq("book_id", id),
      Promise.all(chunkStatuses.map((status) => database.from("translation_chunks").select("chapters!inner(book_id)", { count: "exact", head: true }).eq("chapters.book_id", id).eq("status", status))),
    ]);
    for (const result of [...countResults, failedResult, pendingResult, jobsResult, crawlResult, usageResult, memoryResult]) if (result.error) throw result.error;
    for (const result of chunkResults) if (result.error && !/PGRST205|translation_chunks/i.test(result.error.message)) throw result.error;

    const chapters = [...(failedResult.data ?? []), ...(pendingResult.data ?? [])] as ChapterRow[];
    const jobs = jobsResult.data ?? [];
    const now = Date.now();
    const counts = Object.fromEntries(statuses.map((status, index) => [status, countResults[index].count ?? 0]));
    const activeJobs = jobs.filter((job) => job.status === "queued" || job.status === "running");
    const queuedJobs = activeJobs.filter((job) => job.status === "queued");
    // A queued record older than the Worker heartbeat window is just as
    // actionable as a stale running lease: it means no queue message reached
    // the consumer. Surface both states to the recovery controls.
    const staleJobs = jobs.filter((job) => (job.status === "running" && job.locked_at && now - new Date(job.locked_at).getTime() > STALE_AFTER_MS)
      || (job.status === "queued" && now - new Date(job.created_at).getTime() > STALE_AFTER_MS));
    const oldestQueued = queuedJobs.reduce<string | null>((oldest, job) => !oldest || new Date(job.created_at).getTime() < new Date(oldest).getTime() ? job.created_at : oldest, null);
    const chapterById = new Map(chapters.map((chapter) => [chapter.id, chapter]));
    const chunkCounts = Object.fromEntries(chunkStatuses.map((status, index) => [status, chunkResults[index].count ?? 0]));
    const attention = chapters
      .slice(0, 12)
      .map((chapter) => {
        const job = jobs.find((item) => item.chapter_id === chapter.id && (item.status === "running" || item.status === "queued"))
          ?? jobs.find((item) => item.chapter_id === chapter.id);
        return { ...chapter, jobStatus: job?.status ?? null, attempts: job?.attempts ?? 0, jobError: job?.error_message ?? null, lockedAt: job?.locked_at ?? null };
      });

    return NextResponse.json({
      book,
      counts,
      queue: { active: activeJobs.length, queued: queuedJobs.length, stale: staleJobs.length, oldestQueuedAt: oldestQueued },
      attention,
      jobs: jobs.map((job) => ({ ...job, chapter: chapterById.get(job.chapter_id) ?? job.chapters })),
      crawlJobs: crawlResult.data ?? [],
      memoryTerms: memoryResult.count ?? 0,
      chunks: chunkCounts,
      usage: usageResult.data ?? { request_count: 0, input_chars: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, token_usage_request_count: 0 },
      generatedAt: new Date().toISOString(),
    }, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Không thể tải bảng theo dõi." }, { status: 400 });
  }
}
