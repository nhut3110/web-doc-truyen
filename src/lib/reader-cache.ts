export type Book = {
  id: string;
  title: string;
  last_read_external_id: string | null;
  last_read_number: number | null;
  updated_at?: string;
};

export type ChapterSummary = {
  id: string;
  external_id: string;
  chapter_number: number | null;
  title: string;
  translation_status: "idle" | "queued" | "translating" | "ready" | "failed";
  translation_progress?: number | null;
  translation_error?: string | null;
};

export type ChapterDetail = ChapterSummary & {
  source_text: string | null;
  translated_text: string | null;
  fetched_at?: number;
  translation_draft?: string | null;
  translation_chunk_draft?: string | null;
  translation_title?: string | null;
  translation_progress?: number | null;
  translation_error?: string | null;
};

type ReaderCache = {
  version: 2;
  userId: string;
  book: Book;
  chapters: ChapterSummary[];
  currentNumber: number | null;
  details: Record<string, ChapterDetail>;
  detailOrder: string[];
  savedAt: number;
};

const memory = new Map<string, ReaderCache>();
const lastPathKey = "xian-reader:last-path";
const maxCachedDetails = 6;
const maxScrollPositions = 32;

function storageKey(userId: string) {
  return `xian-reader:library:v2:${userId}`;
}

function legacyStorageKey(userId: string) {
  return `xian-reader:library:v1:${userId}`;
}

function scrollStorageKey(userId: string) {
  return `xian-reader:scroll:v1:${userId}`;
}

function progressKey(userId: string, bookId: string) {
  return `xian-reader:progress:${userId}:${bookId}`;
}

export function resumeChapterNumber(userId: string, book: Pick<Book, "id" | "updated_at" | "last_read_number">) {
  try {
    const local = JSON.parse(window.localStorage.getItem(progressKey(userId, book.id)) ?? "null") as {
      chapterNumber: number;
      readAt: string;
    } | null;
    if (local && Date.parse(local.readAt) > Date.parse(book.updated_at ?? "")) return local.chapterNumber;
  } catch {
    // Reading still works when storage is unavailable.
  }
  return book.last_read_number;
}

export function rememberReadingProgress(userId: string, bookId: string, chapterNumber: number, readAt: string) {
  try {
    window.localStorage.setItem(progressKey(userId, bookId), JSON.stringify({ chapterNumber, readAt }));
  } catch {
    // The server can still save progress.
  }
}

export function chapterPath(chapterNumber: number | null, bookId?: string | null) {
  if (!chapterNumber) return bookId ? `/books/${bookId}` : "/";
  return bookId ? `/books/${bookId}/chapters/${chapterNumber}` : `/chapters/${chapterNumber}`;
}

export function readLastReaderPath() {
  if (typeof window === "undefined") return "/";
  return window.localStorage.getItem(lastPathKey) ?? "/";
}

export function writeLastReaderPath(chapterNumber: number | null, bookId?: string | null) {
  if (typeof window === "undefined" || !chapterNumber) return;
  window.localStorage.setItem(lastPathKey, chapterPath(chapterNumber, bookId));
  window.dispatchEvent(new Event("reader-path-change"));
}

export function subscribeLastReaderPath(callback: () => void) {
  window.addEventListener("reader-path-change", callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener("reader-path-change", callback);
    window.removeEventListener("storage", callback);
  };
}

export function readReaderCache(userId: string): ReaderCache | null {
  const cached = memory.get(userId);
  if (cached) return cached;
  if (typeof window === "undefined") return null;
  try {
    const persisted = window.localStorage.getItem(storageKey(userId));
    const legacy = window.sessionStorage.getItem(legacyStorageKey(userId));
    const parsed = JSON.parse(persisted ?? legacy ?? "null") as ReaderCache | (Omit<ReaderCache, "version"> & { version: 1 }) | null;
    if (!parsed || parsed.userId !== userId || (parsed.version !== 1 && parsed.version !== 2)) return null;
    const cache: ReaderCache = { ...parsed, version: 2 };
    memory.set(userId, cache);
    return cache;
  } catch {
    return null;
  }
}

function persist(cache: ReaderCache) {
  memory.set(cache.userId, cache);
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey(cache.userId), JSON.stringify(cache));
  } catch {
    // A private browsing quota should never prevent the reader from working.
  }
}

export function rememberLibrary(userId: string, book: Book, chapters: ChapterSummary[], currentNumber: number | null) {
  const previous = readReaderCache(userId);
  const next: ReaderCache = {
    version: 2,
    userId,
    book,
    chapters,
    currentNumber,
    details: previous?.details ?? {},
    detailOrder: previous?.detailOrder ?? [],
    savedAt: Date.now(),
  };
  persist(next);
  return next;
}

export function rememberCurrentChapter(userId: string, currentNumber: number | null, bookId?: string | null) {
  const cache = readReaderCache(userId);
  if (!cache) return;
  persist({ ...cache, currentNumber, savedAt: Date.now() });
  writeLastReaderPath(currentNumber, bookId);
}

export function readCachedDetail(userId: string, chapterId: string) {
  return readReaderCache(userId)?.details[chapterId] ?? null;
}

export function readChapterScrollPosition(userId: string, chapterId: string) {
  if (typeof window === "undefined") return 0;
  try {
    const positions = JSON.parse(window.localStorage.getItem(scrollStorageKey(userId)) ?? "{}") as Record<string, number>;
    return Math.max(0, positions[chapterId] ?? 0);
  } catch {
    return 0;
  }
}

export function rememberChapterScrollPosition(userId: string, chapterId: string, top: number) {
  if (typeof window === "undefined") return;
  try {
    const existing = JSON.parse(window.localStorage.getItem(scrollStorageKey(userId)) ?? "{}") as Record<string, number>;
    const entries = Object.entries({ ...existing, [chapterId]: Math.max(0, Math.round(top)) }).slice(-maxScrollPositions);
    window.localStorage.setItem(scrollStorageKey(userId), JSON.stringify(Object.fromEntries(entries)));
  } catch {
    // Scroll recovery is optional and should never interrupt reading.
  }
}

export function rememberChapterDetail(userId: string, detail: ChapterDetail) {
  const cache = readReaderCache(userId);
  if (!cache) return;
  const detailOrder = [detail.id, ...cache.detailOrder.filter((id) => id !== detail.id)].slice(0, maxCachedDetails);
  const details = Object.fromEntries(detailOrder.map((id) => [id, id === detail.id ? detail : cache.details[id]]).filter((entry) => entry[1]));
  const chapters = cache.chapters.map((chapter) => chapter.id === detail.id ? summaryFromDetail(detail) : chapter);
  persist({ ...cache, chapters, details, detailOrder, savedAt: Date.now() });
}

export function forgetChapterDetail(userId: string, chapterId: string) {
  const cache = readReaderCache(userId);
  if (!cache) return;
  const details = { ...cache.details };
  delete details[chapterId];
  persist({ ...cache, details, detailOrder: cache.detailOrder.filter((id) => id !== chapterId), savedAt: Date.now() });
}

export function summaryFromDetail(detail: ChapterDetail): ChapterSummary {
  return {
    id: detail.id,
    external_id: detail.external_id,
    chapter_number: detail.chapter_number,
    title: detail.title,
    translation_status: detail.translation_status,
    translation_progress: detail.translation_progress,
    translation_error: detail.translation_error,
  };
}
