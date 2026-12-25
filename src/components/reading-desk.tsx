"use client";

import { ArrowLeft, ArrowRight, ArrowsDownUp, Books, CaretLeft, CaretRight, Eye, EyeSlash, GearSix, List, MagnifyingGlass, Minus, Pulse, PictureInPicture, Plus, X } from "@phosphor-icons/react";
import { type Session } from "@supabase/supabase-js";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createPortal } from "react-dom";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
  chapterPath,
  readChapterScrollPosition,
  readCachedDetail,
  rememberChapterScrollPosition,
  readReaderCache,
  rememberChapterDetail,
  rememberCurrentChapter,
  rememberLibrary,
  rememberReadingProgress,
  resumeChapterNumber,
  summaryFromDetail,
  writeLastReaderPath,
  type Book,
  type ChapterDetail,
  type ChapterSummary,
} from "@/lib/reader-cache";
import {
  readerColorPresets,
  readerFontOptions,
  readerFontStack,
  readerPreferencesServerSnapshot,
  readerPreferencesSnapshot,
  subscribeReaderPreferences,
  writeReaderPreferences,
} from "@/lib/reader-preferences";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";

type TranslationResult = { state: "ready" | "queued" | "translating"; message: string; chapterIds?: string[] };
type DocumentPiP = { requestWindow: (options?: { width?: number; height?: number }) => Promise<Window> };
const subscribeDocumentPiP = () => () => {};
const documentPiPSnapshot = () => typeof window !== "undefined" && Boolean((window as Window & { documentPictureInPicture?: DocumentPiP }).documentPictureInPicture);
const documentPiPServerSnapshot = () => false;

export function ReadingDesk({ initialChapterNumber = null, initialBookId = null }: { initialChapterNumber?: number | null; initialBookId?: string | null }) {
  const pathname = usePathname();
  const router = useRouter();
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [book, setBook] = useState<Book | null>(null);
  const [chapters, setChapters] = useState<ChapterSummary[]>([]);
  const [chapterId, setChapterId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ChapterDetail | null>(null);
  const [menu, setMenu] = useState(false);
  const [quickSettingsOpen, setQuickSettingsOpen] = useState(false);
  const [topbarHidden, setTopbarHidden] = useState(false);
  const [tocDescending, setTocDescending] = useState(false);
  const [chapterSearch, setChapterSearch] = useState("");
  const [chapterPage, setChapterPage] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [indexLoading, setIndexLoading] = useState(true);
  const [contentLoading, setContentLoading] = useState(false);
  const [contentError, setContentError] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [prefetchCycle, setPrefetchCycle] = useState(0);
  const [pageVisible, setPageVisible] = useState(true);
  const [realtimeConnected, setRealtimeConnected] = useState(false);
  const [readingProgress, setReadingProgress] = useState(0);
  const [pipRoot, setPipRoot] = useState<HTMLElement | null>(null);
  const pipSupported = useSyncExternalStore(subscribeDocumentPiP, documentPiPSnapshot, documentPiPServerSnapshot);
  const preferences = useSyncExternalStore(subscribeReaderPreferences, readerPreferencesSnapshot, readerPreferencesServerSnapshot);
  const chapterIdRef = useRef<string | null>(null);
  const chaptersRef = useRef<ChapterSummary[]>([]);
  const initialChapterNumberRef = useRef(initialChapterNumber);
  const autoKey = useRef<string | null>(null);
  const autoRunning = useRef(false);
  const activeChapterRef = useRef<HTMLButtonElement | null>(null);
  const restoredChapterRef = useRef<string | null>(null);
  const scrollSaveTimer = useRef<number | null>(null);
  const quickPanelRef = useRef<HTMLDivElement | null>(null);
  const lastScrollY = useRef(0);
  const pipWindowRef = useRef<Window | null>(null);
  const tapScrollStartTimer = useRef<number | null>(null);
  const tapScrollFrame = useRef<number | null>(null);
  const tapScrollLastFrame = useRef<number | null>(null);
  const tapScrollTriggered = useRef(false);
  const tapScrollStartPoint = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange((_, next) => {
      setSession(next);
      setAuthReady(true);
      if (!next) {
        setBook(null);
        setChapters([]);
        setChapterId(null);
        setDetail(null);
      }
    });
    return () => data.subscription.unsubscribe();
  }, [supabase]);

  useEffect(() => () => {
    const pipWindow = pipWindowRef.current;
    if (pipWindow && !pipWindow.closed) pipWindow.close();
  }, []);

  const stopTapAutoScroll = useCallback(() => {
    if (tapScrollStartTimer.current) window.clearTimeout(tapScrollStartTimer.current);
    if (tapScrollFrame.current) window.cancelAnimationFrame(tapScrollFrame.current);
    tapScrollStartTimer.current = null;
    tapScrollFrame.current = null;
    tapScrollLastFrame.current = null;
    tapScrollStartPoint.current = null;
  }, []);

  useEffect(() => () => stopTapAutoScroll(), [stopTapAutoScroll]);

  const isInteractiveReaderTarget = useCallback((target: EventTarget | null) => target instanceof Element && Boolean(target.closest("a, button, input, select, textarea, [contenteditable='true']")), []);
  const scrollReaderByPage = useCallback((direction: 1 | -1) => {
    window.scrollBy({ top: Math.round(window.innerHeight * 0.74) * direction, behavior: "smooth" });
  }, []);

  useEffect(() => {
    if (!preferences.tapToScroll) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== " " || event.metaKey || event.ctrlKey || event.altKey || isInteractiveReaderTarget(event.target)) return;
      event.preventDefault();
      scrollReaderByPage(event.shiftKey ? -1 : 1);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isInteractiveReaderTarget, preferences.tapToScroll, scrollReaderByPage]);

  useEffect(() => {
    chapterIdRef.current = chapterId;
  }, [chapterId]);

  useEffect(() => {
    chaptersRef.current = chapters;
  }, [chapters]);

  useEffect(() => {
    const syncVisibility = () => setPageVisible(document.visibilityState === "visible");
    syncVisibility();
    document.addEventListener("visibilitychange", syncVisibility);
    return () => document.removeEventListener("visibilitychange", syncVisibility);
  }, []);

  const readerUserId = session?.user.id;
  useEffect(() => {
    if (!supabase || !readerUserId) return;
    let active = true;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void (async () => {
      const userId = readerUserId;
      const cacheCandidate = readReaderCache(userId);
      const cached = cacheCandidate && (!initialBookId || cacheCandidate.book.id === initialBookId) ? cacheCandidate : null;
      // Resolve the server resume point before painting cache. A stale cache
      // used to visibly flash chapter 3142 before correcting itself to 3150.
      setIndexLoading(true);

      const selectedBookQuery = initialBookId
        ? await supabase.from("books").select("id,title,last_read_external_id,last_read_number,updated_at").eq("id", initialBookId).single()
        : await supabase.from("books").select("id,title,last_read_external_id,last_read_number,updated_at").order("created_at").limit(1).single();
      if (!active) return;
      if (selectedBookQuery.error || !selectedBookQuery.data) {
        setNotice(selectedBookQuery.error?.message ?? "Không tìm thấy truyện.");
        setIndexLoading(false);
        return;
      }

      const selectedBook = selectedBookQuery.data as Book;
      const requestedNumber = routeChapterNumber(window.location.pathname) ?? initialChapterNumberRef.current;
      const resumeNumber = resumeChapterNumber(userId, selectedBook);
      const targetNumber = requestedNumber ?? resumeNumber;
      const useCachedIndex = cached && (!targetNumber || cached.chapters.some((chapter) => chapter.chapter_number === targetNumber));
      if (useCachedIndex) {
        const cachedPreferredNumber = requestedNumber
          ?? resumeNumber
          ?? cached.currentNumber
          ?? cached.book.last_read_number;
        const cachedSelected = findChapter(cached.chapters, cachedPreferredNumber, selectedBook.last_read_external_id ?? cached.book.last_read_external_id);
        setBook(selectedBook);
        setChapters(cached.chapters);
        setChapterId(cachedSelected?.id ?? null);
        const cachedDetail = cachedSelected ? readCachedDetail(userId, cachedSelected.id) : null;
        setDetail(cachedDetail);
        setContentLoading(!cachedDetail);
        setIndexLoading(false);
      }
      const chapterFields = "id,external_id,chapter_number,title,translation_status,translation_progress,translation_error";
      const pageSize = 500;
      const chapterQuery = (offset: number, first = false) => supabase
        .from("chapters")
        .select(chapterFields, first ? { count: "exact" } : undefined)
        .eq("book_id", selectedBook.id)
        .order("chapter_number")
        .order("id")
        .range(offset, offset + pageSize - 1)
        .abortSignal(controller.signal);
      let indexResolved = false;
      const firstPageRequest = chapterQuery(0, true).then((result) => result);
      if (!useCachedIndex && targetNumber) {
        void supabase.from("chapters").select(chapterFields).eq("book_id", selectedBook.id)
          .eq("chapter_number", targetNumber).limit(1).abortSignal(controller.signal).maybeSingle()
          .then(({ data }) => {
            if (!active || indexResolved || !data || (routeChapterNumber(window.location.pathname) ?? targetNumber) !== targetNumber) return;
            const chapter = data as ChapterSummary;
            const cachedDetail = readCachedDetail(userId, chapter.id);
            setBook(selectedBook);
            setChapters([chapter]);
            setChapterId(chapter.id);
            setDetail(cachedDetail);
            setContentLoading(!cachedDetail);
            replaceReaderUrl(chapter.chapter_number, selectedBook.id);
          });
      }
      const firstPage = await firstPageRequest;
      const next = (firstPage.data ?? []) as ChapterSummary[];
      let chapterError = firstPage.error;
      if (!chapterError && active) {
        const total = firstPage.count ?? next.length;
        const stride = next.length || pageSize;
        for (let offset = stride; offset < total && active; offset += stride * 4) {
          const offsets = Array.from({ length: 4 }, (_, index) => offset + index * stride).filter((index) => index < total);
          const pages = await Promise.all(offsets.map((index) => chapterQuery(index)));
          chapterError = pages.find((page) => page.error)?.error ?? null;
          if (chapterError) break;
          for (const page of pages) next.push(...(page.data ?? []) as ChapterSummary[]);
        }
      }
      if (!active) return;
      indexResolved = true;
      if (chapterError) {
        setNotice("Không tải được mục lục. Hãy tải lại trang để thử lại.");
        setIndexLoading(false);
        return;
      }

      const explicitNumber = routeChapterNumber(window.location.pathname) ?? initialChapterNumberRef.current;
      const selected = explicitNumber
        ? next.find((chapter) => chapter.chapter_number === explicitNumber) ?? null
        : findChapter(next, resumeChapterNumber(userId, selectedBook) ?? cached?.currentNumber ?? null, selectedBook.last_read_external_id);
      if (explicitNumber && !selected) setNotice(`Không tìm thấy chương ${explicitNumber} trong truyện này.`);
      setBook(selectedBook);
      setChapters(next);
      setChapterId(selected?.id ?? null);
      if (selected) {
        const cachedDetail = readCachedDetail(userId, selected.id);
        if (cachedDetail) {
          setDetail(cachedDetail);
          setContentLoading(false);
        } else if (chapterIdRef.current !== selected.id) {
          setDetail(null);
          setContentLoading(true);
        }
      }
      setIndexLoading(false);
      rememberLibrary(userId, selectedBook, next, selected?.chapter_number ?? null);
      if (selected) replaceReaderUrl(selected.chapter_number, selectedBook.id);
    })(), 0);

    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [initialBookId, readerUserId, supabase]);

  useEffect(() => {
    const number = routeChapterNumber(window.location.pathname);
    if (!number || !chapters.length) return;
    const selected = chapters.find((chapter) => chapter.chapter_number === number);
    if (selected && selected.id !== chapterIdRef.current) setChapterId(selected.id);
  }, [pathname, chapters]);

  const currentIndex = chapters.findIndex((chapter) => chapter.id === chapterId);
  const current = currentIndex >= 0 ? chapters[currentIndex] : null;
  const chapterPageSize = 60;
  const filteredChapters = useMemo(() => {
    const query = chapterSearch.trim().toLocaleLowerCase("vi");
    const base = !query
      ? chapters
      : /^\d+$/.test(query)
        ? chapters.filter((chapter) => chapter.chapter_number === Number(query))
        : chapters.filter((chapter) => cleanTitle(chapter.title).toLocaleLowerCase("vi").includes(query));
    return tocDescending ? [...base].reverse() : base;
  }, [chapterSearch, chapters, tocDescending]);
  const orderedCurrentIndex = filteredChapters.findIndex((chapter) => chapter.id === chapterId);
  const chapterPageCount = Math.max(1, Math.ceil(filteredChapters.length / chapterPageSize));
  const visibleChapterPage = Math.min(chapterPageCount - 1, chapterPage ?? Math.max(0, Math.floor(Math.max(0, orderedCurrentIndex) / chapterPageSize)));
  useEffect(() => {
    if (!menu) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key === "Escape") setMenu(false);
    }
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [menu]);
  useEffect(() => {
    if (!quickSettingsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setQuickSettingsOpen(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (quickPanelRef.current?.contains(target) || target?.closest("[data-quick-settings-trigger]")) return;
      setQuickSettingsOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown);
    };
  }, [quickSettingsOpen]);
  useEffect(() => {
    if (menu || quickSettingsOpen) return;
    const onScroll = () => {
      const y = window.scrollY;
      if (y < 80) {
        setTopbarHidden(false);
        lastScrollY.current = y;
        return;
      }
      if (y - lastScrollY.current > 18) {
        setTopbarHidden(true);
        lastScrollY.current = y;
      } else if (lastScrollY.current - y > 14) {
        setTopbarHidden(false);
        lastScrollY.current = y;
      }
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, [menu, quickSettingsOpen]);
  const pendingChapterIds = useMemo(() => chapters
    .slice(Math.max(currentIndex, 0), Math.max(currentIndex, 0) + 3)
    .filter((chapter) => chapter.translation_status === "queued" || chapter.translation_status === "translating")
    .map((chapter) => chapter.id), [chapters, currentIndex]);
  const pendingChapterKey = pendingChapterIds.join(",");
  const headers = useCallback(() => ({ authorization: `Bearer ${session?.access_token ?? ""}`, "content-type": "application/json" }), [session]);

  useEffect(() => {
    if (!menu || !current?.id) return;

    const frame = window.requestAnimationFrame(() => {
      activeChapterRef.current?.scrollIntoView({
        block: "center",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      });
    });

    return () => window.cancelAnimationFrame(frame);
  }, [menu, current?.id]);

  const loadChapterDetail = useCallback(async (chapter: ChapterSummary, options: { force?: boolean; display?: boolean; fromRealtime?: boolean } = {}) => {
    if (!supabase || !session) return null;
    const { force = false, display = true, fromRealtime = false } = options;
    let cached = readCachedDetail(session.user.id, chapter.id);
    let invalidatedIdleTranslation = false;
    // Recover caches written by older clients which changed a ready chapter's
    // status to idle but left its previous Vietnamese text behind.
    if (chapter.translation_status === "idle" && cached?.translated_text) {
      cached = {
        ...cached,
        translation_status: "idle",
        translation_progress: chapter.translation_progress,
        translation_error: chapter.translation_error,
        translated_text: null,
        translation_draft: null,
        translation_chunk_draft: null,
        translation_title: null,
      };
      invalidatedIdleTranslation = true;
      rememberChapterDetail(session.user.id, cached);
    }
    const cacheMatches = cached
      && cached.title === chapter.title
      && cached.translation_status === chapter.translation_status
      && cached.translation_progress === chapter.translation_progress
      && cached.translation_error === chapter.translation_error;
    // Finished chapters rarely change, but a corrected translation must not
    // remain stale forever in localStorage. Revalidate at most once per day
    // while continuing to show the cached text without a loading flash.
    const staleReadyCache = chapter.translation_status === "ready"
      && (!cached?.fetched_at || Date.now() - cached.fetched_at > 24 * 60 * 60_000);
    if (cacheMatches && !force && !staleReadyCache && !invalidatedIdleTranslation) {
      if (display && chapterIdRef.current === chapter.id) {
        setDetail(cached);
        setContentLoading(false);
      }
      return cached;
    }

    // A translation signal only contains status/progress, never the current
    // Vietnamese draft. Replacing the cached detail with that partial row
    // made the renderer fall back to source_text (Chinese) until its next
    // full fetch. Keep the reader's durable draft on incremental updates, but
    // do not preserve a completed translation across a reset/re-crawl: the
    // database may have deliberately cleared it while localStorage still has
    // the previous result.
    if (fromRealtime && cached && chapter.translation_status !== "ready" && cached.translation_status === chapter.translation_status) {
      const next: ChapterDetail = {
        ...cached,
        title: chapter.title,
        translation_status: chapter.translation_status,
        translation_progress: chapter.translation_progress,
        translation_error: chapter.translation_error,
      };
      rememberChapterDetail(session.user.id, next);
      if (display && chapterIdRef.current === next.id) {
        setDetail(next);
        setContentLoading(false);
      }
      return next;
    }

    if (fromRealtime && cached?.translation_status === "ready" && chapter.translation_status !== "ready") {
      const invalidated: ChapterDetail = {
        ...cached,
        title: chapter.title,
        translation_status: chapter.translation_status,
        translation_progress: chapter.translation_progress,
        translation_error: chapter.translation_error,
        translated_text: null,
        translation_draft: null,
        translation_chunk_draft: null,
        translation_title: null,
      };
      cached = invalidated;
      invalidatedIdleTranslation = true;
      rememberChapterDetail(session.user.id, invalidated);
      if (display && chapterIdRef.current === chapter.id) {
        setDetail(invalidated);
        setContentLoading(false);
      }
    }

    if (display && chapterIdRef.current === chapter.id) {
      setContentError(false);
      setDetail(cached ?? null);
      setContentLoading(!cached);
    }
    const includeSource = chapter.translation_status !== "ready" && (!fromRealtime || invalidatedIdleTranslation);
    const response = includeSource
      ? await supabase.from("chapters").select("id,external_id,chapter_number,title,translation_status,source_text,translated_text,translation_draft,translation_chunk_draft,translation_title,translation_progress,translation_error").eq("id", chapter.id).single()
      : await supabase.from("chapters").select("id,external_id,chapter_number,title,translation_status,translated_text").eq("id", chapter.id).single();
    const { data, error } = response;
    if (error || !data) {
      if (display && chapterIdRef.current === chapter.id) {
        setContentError(!cached);
        setContentLoading(false);
      }
      return null;
    }
    // The compact ready/realtime query intentionally omits drafts. Merge it
    // over cache so an omitted field never erases Vietnamese content.
    const next = {
      ...cached,
      ...(data as unknown as ChapterDetail),
      ...(chapter.translation_status === "idle" ? { translated_text: null, translation_draft: null, translation_chunk_draft: null, translation_title: null } : {}),
      fetched_at: Date.now(),
      source_text: includeSource ? (data as unknown as ChapterDetail).source_text ?? cached?.source_text ?? null : cached?.source_text ?? null,
    } as ChapterDetail;
    rememberChapterDetail(session.user.id, next);
    setChapters((items) => items.map((item) => item.id === next.id ? summaryFromDetail(next) : item));
    if (display && chapterIdRef.current === next.id) {
      setDetail(next);
      setContentLoading(false);
    }
    return next;
  }, [session, supabase]);

  useEffect(() => {
    if (!supabase || !session || !book || !pageVisible) return;
    const channel = supabase.channel(`translation-signal:${book.id}`)
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "translation_signals", filter: `book_id=eq.${book.id}` }, (payload) => {
        const signal = payload.new as { chapter_id?: string; title?: string; translation_status?: ChapterSummary["translation_status"]; translation_progress?: number; translation_error?: string | null };
        const status = signal.translation_status;
        if (!signal.chapter_id || !status) return;
        setChapters((items) => items.map((chapter) => chapter.id === signal.chapter_id ? {
          ...chapter,
          ...(typeof signal.title === "string" ? { title: signal.title } : {}),
          translation_status: status,
          translation_progress: typeof signal.translation_progress === "number" ? signal.translation_progress : chapter.translation_progress,
          translation_error: signal.translation_error ?? null,
        } : chapter));
        if (chapterIdRef.current === signal.chapter_id) {
          const updated = chaptersRef.current.find((chapter) => chapter.id === signal.chapter_id);
          if (updated) void loadChapterDetail({
            ...updated,
            ...(typeof signal.title === "string" ? { title: signal.title } : {}),
            translation_status: status,
            translation_progress: typeof signal.translation_progress === "number" ? signal.translation_progress : updated.translation_progress,
            translation_error: signal.translation_error ?? null,
          }, { force: true, display: true, fromRealtime: true });
        }
      })
      .subscribe((status) => setRealtimeConnected(status === "SUBSCRIBED"));
    return () => { void supabase.removeChannel(channel); };
  }, [book, loadChapterDetail, pageVisible, session, supabase]);

  useEffect(() => {
    if (!current) return;
    const timer = window.setTimeout(() => void loadChapterDetail(current, { display: true }), 0);
    return () => window.clearTimeout(timer);
  }, [current, loadChapterDetail]);

  useLayoutEffect(() => {
    if (!session || !current || detail?.id !== current.id || restoredChapterRef.current === current.id) return;
    restoredChapterRef.current = current.id;
    const position = readChapterScrollPosition(session.user.id, current.id);
    // The detail is already mounted (normally from the local reader cache), so
    // restore before paint rather than letting browser scroll restoration flash
    // at the beginning of the document first.
    window.scrollTo({ top: position, behavior: "auto" });
  }, [current, detail?.id, session]);

  useEffect(() => {
    if (!session || !current) return;
    const updateProgress = () => {
      const scrollable = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      setReadingProgress(Math.min(100, Math.max(0, (window.scrollY / scrollable) * 100)));
      if (scrollSaveTimer.current) window.clearTimeout(scrollSaveTimer.current);
      scrollSaveTimer.current = window.setTimeout(() => rememberChapterScrollPosition(session.user.id, current.id, window.scrollY), 600);
    };
    updateProgress();
    window.addEventListener("scroll", updateProgress, { passive: true });
    return () => {
      window.removeEventListener("scroll", updateProgress);
      if (scrollSaveTimer.current) window.clearTimeout(scrollSaveTimer.current);
      rememberChapterScrollPosition(session.user.id, current.id, window.scrollY);
    };
  }, [current, session]);

  const progressBookId = book?.id;
  const progressNumber = current?.chapter_number;
  const progressExternalId = current?.external_id;
  const progressUserId = session?.user.id;
  useEffect(() => {
    if (!progressBookId || !progressNumber || !progressExternalId || !progressUserId) return;
    if (window.location.pathname !== readerPath(progressNumber, progressBookId)) return;
    const readAt = new Date().toISOString();
    rememberReadingProgress(progressUserId, progressBookId, progressNumber, readAt);
    rememberCurrentChapter(progressUserId, progressNumber, progressBookId);
    void fetch(`/api/books/${progressBookId}/progress`, {
      method: "PUT",
      headers: headers(),
      keepalive: true,
      body: JSON.stringify({ externalId: progressExternalId, chapterNumber: progressNumber, readAt }),
    }).then((response) => {
      if (!response.ok) throw new Error("Progress request failed");
    }).catch(() => {
      if (window.location.pathname === readerPath(progressNumber, progressBookId)) {
        setNotice("Chưa đồng bộ được tiến độ đọc với máy chủ.");
      }
    });
  }, [progressBookId, progressNumber, progressExternalId, progressUserId, pathname, headers]);

  const requestTranslation = useCallback(async (chapter: ChapterSummary, windowChapterIds?: string[], manualRetry = false): Promise<TranslationResult> => {
    try {
      const response = await fetch(`/api/chapters/${chapter.id}/translate`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ ...(windowChapterIds ? { windowChapterIds } : {}), ...(manualRetry ? { manualRetry: true } : {}) }),
      });
      const payload = await response.json().catch(() => ({})) as { state?: TranslationResult["state"]; chapterIds?: string[]; error?: string; message?: string };
      if (!response.ok || !payload.state) throw new Error(payload.error ?? payload.message ?? "Không thể xếp chương vào hàng đợi dịch.");
      const queuedIds = new Set(payload.chapterIds ?? [chapter.id]);
      setChapters((items) => items.map((item) => queuedIds.has(item.id) && item.translation_status !== "ready" ? { ...item, translation_status: item.id === chapter.id && payload.state === "translating" ? "translating" : "queued" } : item));
      return { state: payload.state, chapterIds: payload.chapterIds, message: payload.message ?? "Đã xếp chương vào hàng đợi dịch." };
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : "Không thể kết nối tới hàng đợi dịch.");
    }
  }, [headers]);

  useEffect(() => {
    if (!supabase || !session || !pageVisible || currentIndex < 0 || !pendingChapterIds.length) return;
    let active = true;
    const check = async () => {
      const { data, error } = await supabase
        .from("chapters")
        .select("id,title,translation_status,translation_progress,translation_draft,translation_error")
        .in("id", pendingChapterIds);
      if (!active || error || !data) return;
      const updates = new Map((data as Pick<ChapterSummary, "id" | "title" | "translation_status" | "translation_progress" | "translation_error">[]).map((chapter) => [chapter.id, chapter]));
      setChapters((items) => {
        let changed = false;
        const next = items.map((chapter) => {
        const update = updates.get(chapter.id);
          if (!update || (
            update.title === chapter.title
            && update.translation_status === chapter.translation_status
            && update.translation_progress === chapter.translation_progress
            && update.translation_error === chapter.translation_error
          )) return chapter;
          changed = true;
          return { ...chapter, ...update };
        });
        return changed ? next : items;
      });
      if (current) {
        const currentUpdate = updates.get(current.id);
        if (currentUpdate?.translation_status === "ready" || currentUpdate?.translation_status === "translating") void loadChapterDetail(current, { force: true, display: true });
      }
    };
    void check();
    // Realtime delivers tiny checkpoint signals. Keep the old query only as a
    // conservative backstop for unsupported or disconnected WebSockets.
    const interval = window.setInterval(() => void check(), realtimeConnected ? 120_000 : preferences.dataSaver ? 45_000 : 15_000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [current, currentIndex, loadChapterDetail, pageVisible, pendingChapterIds, pendingChapterKey, preferences.dataSaver, realtimeConnected, session, supabase]);

  useEffect(() => {
    if (!current || !book || !session || currentIndex < 0 || indexLoading) return;
    const key = `${book.id}:${current.id}`;
    if (autoKey.current === key || autoRunning.current) return;
    autoKey.current = key;
    // Send enough local candidates for the server-selected prefetch window
    // (up to N+5). The server remains authoritative and trims this according
    // to the saved mode, so the browser cannot fan out translation jobs.
    const windowChapters = chapters.slice(currentIndex, currentIndex + 6);
    if (!windowChapters.length) return;

    void (async () => {
      autoRunning.current = true;
      try {
        // The visible chapter must never be held behind a speculative N+1 or
        // N+2 prefetch. The API retains the same bounded three-chapter window.
        // Failed chapters wait for an explicit user retry. Prefetch must never
        // silently turn a provider outage into repeated paid requests.
        const currentChapter = windowChapters[0];
        // Ping even when the visible chapter is already translated: continuous
        // mode uses it to seed the nearest untranslated successor.
        if (currentChapter) await requestTranslation(currentChapter, windowChapters.map((chapter) => chapter.id));
        if (currentChapter && currentChapter.translation_status !== "ready" && chapterIdRef.current === currentChapter.id) await loadChapterDetail(currentChapter, { force: true, display: true });
        const nextChapter = windowChapters[1];
        if (nextChapter?.translation_status === "ready" && chapterIdRef.current === currentChapter?.id) await loadChapterDetail(nextChapter, { display: false });
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "Không thể giữ cửa sổ dịch N đến N+2.");
      } finally {
        autoRunning.current = false;
        setPrefetchCycle((cycle) => cycle + 1);
      }
    })();
  }, [current, book, session, currentIndex, chapters, loadChapterDetail, preferences.dataSaver, requestTranslation, prefetchCycle, indexLoading]);

  function openChapter(chapter: ChapterSummary) {
    if (!chapter.chapter_number) return;
    const cached = session ? readCachedDetail(session.user.id, chapter.id) : null;
    setDetail(cached);
    setContentError(false);
    setContentLoading(!cached);
    setChapterId(chapter.id);
    setNotice(null);
    setMenu(false);
    setQuickSettingsOpen(false);
    setTopbarHidden(false);
    const nextPath = readerPath(chapter.chapter_number, book?.id ?? initialBookId);
    if (session && book) rememberReadingProgress(session.user.id, book.id, chapter.chapter_number, new Date().toISOString());
    writeLastReaderPath(chapter.chapter_number, book?.id ?? initialBookId);
    window.history.pushState(null, "", nextPath);
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function onReaderContentClick(event: React.MouseEvent<HTMLElement>) {
    if (!preferences.tapToScroll || !window.matchMedia("(pointer: fine)").matches || isInteractiveReaderTarget(event.target)) return;
    if (tapScrollTriggered.current) {
      tapScrollTriggered.current = false;
      return;
    }
    if (window.getSelection()?.toString()) return;
    scrollReaderByPage(1);
  }

  function onReaderContentPointerDown(event: React.PointerEvent<HTMLElement>) {
    if (!preferences.tapToScroll || !window.matchMedia("(pointer: fine)").matches || event.button !== 0 || isInteractiveReaderTarget(event.target)) return;
    stopTapAutoScroll();
    tapScrollStartPoint.current = { x: event.clientX, y: event.clientY };
    tapScrollStartTimer.current = window.setTimeout(() => {
      tapScrollTriggered.current = true;
      const tick = (time: number) => {
        const previous = tapScrollLastFrame.current ?? time;
        tapScrollLastFrame.current = time;
        window.scrollBy({ top: Math.min(7, Math.max(1, (time - previous) * 0.045)), behavior: "auto" });
        tapScrollFrame.current = window.requestAnimationFrame(tick);
      };
      tapScrollFrame.current = window.requestAnimationFrame(tick);
    }, 420);
  }

  function onReaderContentPointerMove(event: React.PointerEvent<HTMLElement>) {
    const start = tapScrollStartPoint.current;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) stopTapAutoScroll();
  }

  function preserveReaderPosition() {
    if (!session || !current) return;
    rememberChapterScrollPosition(session.user.id, current.id, window.scrollY);
    rememberCurrentChapter(session.user.id, current.chapter_number, book?.id ?? initialBookId);
    writeLastReaderPath(current.chapter_number, book?.id ?? initialBookId);
  }

  function openSettings() {
    preserveReaderPosition();

    // A Document PiP portal belongs to this React tree. Navigating the same
    // tab unmounts that tree and Chrome closes the PiP window, so leave the
    // reader tab mounted while its floating reader is open.
    const pipWindow = pipRoot?.ownerDocument.defaultView;
    if (pipWindow && !pipWindow.closed) {
      const settingsWindow = window.open("/settings", "_blank");
      if (settingsWindow) {
        settingsWindow.opener = null;
      } else {
        setNotice("Trình duyệt đã chặn tab Cài đặt. Hãy cho phép pop-up để giữ cửa sổ đọc nổi mở.");
      }
      return;
    }

    router.push("/settings");
  }

  async function openFloatingReader() {
    const pip = (window as Window & { documentPictureInPicture?: DocumentPiP }).documentPictureInPicture;
    if (!pip || !current) return;
    const existing = pipRoot?.ownerDocument.defaultView;
    if (existing && !existing.closed) {
      existing.focus();
      return;
    }
    try {
      const pipWindow = await pip.requestWindow({ width: 470, height: 720 });
      pipWindowRef.current = pipWindow;
      // Style links are copied instead of serializing the reader content. The
      // portal below stays in this React tree, so chapter and preferences keep
      // synchronizing in both directions without a second data session.
      for (const node of Array.from(document.head.querySelectorAll('link[rel="stylesheet"], style'))) {
        pipWindow.document.head.appendChild(node.cloneNode(true));
      }
      pipWindow.document.title = "Tàng Thư Các — Cửa sổ đọc";
      pipWindow.document.body.className = "reader-pip-body";
      const root = pipWindow.document.createElement("div");
      root.className = "reader-pip-root";
      pipWindow.document.body.appendChild(root);
      pipWindow.addEventListener("pagehide", () => {
        pipWindowRef.current = null;
        setPipRoot((value) => value === root ? null : value);
      }, { once: true });
      setPipRoot(root);
    } catch (error) {
      setNotice(error instanceof Error ? "Không thể mở cửa sổ nổi." : "Không thể mở cửa sổ nổi.");
    }
  }

  async function login() {
    if (!supabase) return;
    setBusy(true);
    setNotice(null);
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) setNotice(error.message);
    setBusy(false);
  }

  async function translate() {
    if (!current || !session) return;
    setBusy(true);
    setNotice(null);
    try {
      const result = await requestTranslation(current, chapters.slice(Math.max(0, currentIndex), Math.max(0, currentIndex) + 3).map((chapter) => chapter.id), true);
      setNotice(result.message);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể xếp chương vào hàng đợi dịch.");
    }
    setBusy(false);
  }

  if (!supabase) return <EmptyLibrary notice="Kiểm tra cấu hình Supabase của ứng dụng." />;
  if (!authReady) return <ReaderSkeleton />;
  if (!session) return <Login email={email} password={password} busy={busy} notice={notice} setEmail={setEmail} setPassword={setPassword} submit={login} />;
  if (indexLoading && !chapters.length) return <ReaderSkeleton />;
  if (!current && !indexLoading) return <EmptyLibrary notice={notice} />;

  const renderedDetail = detail?.id === current?.id ? detail : null;
  const translated = Boolean(renderedDetail?.translated_text);
  const readerColorStyle = readerColorVariables(preferences.backgroundColor, preferences.textColor);
  const isTopbarHidden = topbarHidden && !menu && !quickSettingsOpen;

  return (
    <main className="reader-shell" style={readerColorStyle}>
      <header className={`reader-topbar ${isTopbarHidden ? "is-hidden" : ""}`}>
        <Link aria-label="Thư viện" title="Thư viện" href="/" onClick={preserveReaderPosition} className="reader-icon-button"><Books size={20} weight="duotone" /></Link>
        <div className="reader-topbar__identity"><p className="reader-topbar__title">{book?.title}</p>{current && <small>Chương {current.chapter_number}</small>}</div>
        <nav className="reader-topbar__actions" aria-label="Công cụ đọc">
          {book && <Link aria-label="Theo dõi dịch" title="Theo dõi dịch" href={`/books/${book.id}/monitor`} onClick={preserveReaderPosition} className="reader-icon-button reader-monitor-link"><Pulse size={19} /></Link>}
          {pipSupported && <button aria-label="Mở cửa sổ đọc nổi" title="Mở cửa sổ đọc nổi" onClick={() => void openFloatingReader()} className="reader-icon-button reader-pip-toggle"><PictureInPicture size={19} /></button>}
          <button type="button" data-quick-settings-trigger="true" aria-label="Cài đặt nhanh" aria-expanded={quickSettingsOpen} title="Cài đặt nhanh" onClick={() => setQuickSettingsOpen((value) => !value)} className="reader-icon-button"><GearSix size={19} /></button>
          <button aria-label="Mở mục lục" aria-expanded={menu} title="Mục lục" onClick={() => { setQuickSettingsOpen(false); setChapterSearch(""); setChapterPage(null); setMenu(true); }} className="reader-icon-button reader-toc-toggle"><List size={19} /><span>Mục lục</span></button>
        </nav>
      </header>
      <div className={`reader-progress ${isTopbarHidden ? "is-hidden" : ""}`} aria-hidden="true"><span style={{ transform: `scaleX(${readingProgress / 100})` }} /></div>
      {quickSettingsOpen && (
        <div ref={quickPanelRef} className="reader-quick-panel" role="dialog" aria-label="Cài đặt hiển thị nhanh">
          <div className="reader-quick-panel__head">
            <strong>Hiển thị đọc</strong>
            <button type="button" aria-label="Đóng cài đặt nhanh" onClick={() => setQuickSettingsOpen(false)} className="reader-icon-button" style={{ width: "2rem", height: "2rem", minWidth: "2rem", minHeight: "2rem" }}><X size={16} /></button>
          </div>
          <div className="reader-quick-panel__row">
            <div className="reader-quick-panel__label"><span>Cỡ chữ</span><span>{preferences.fontSize}px</span></div>
            <div className="reader-quick-panel__size">
              <button type="button" aria-label="Giảm cỡ chữ" disabled={preferences.fontSize <= 16} onClick={() => writeReaderPreferences({ ...preferences, fontSize: preferences.fontSize - 1 })} className="reader-icon-button" style={{ width: "2.5rem", height: "2.5rem", minWidth: "2.5rem", minHeight: "2.5rem" }}><Minus size={15} /></button>
              <input type="range" aria-label="Cỡ chữ" min="16" max="28" step="1" value={preferences.fontSize} onChange={(event) => writeReaderPreferences({ ...preferences, fontSize: Number(event.target.value) })} />
              <button type="button" aria-label="Tăng cỡ chữ" disabled={preferences.fontSize >= 28} onClick={() => writeReaderPreferences({ ...preferences, fontSize: preferences.fontSize + 1 })} className="reader-icon-button" style={{ width: "2.5rem", height: "2.5rem", minWidth: "2.5rem", minHeight: "2.5rem" }}><Plus size={15} /></button>
            </div>
          </div>
          <div className="reader-quick-panel__row">
            <div className="reader-quick-panel__label"><span>Kiểu chữ</span></div>
            <div className="reader-quick-panel__fonts">
              {readerFontOptions.map((option) => (
                <button key={option.id} type="button" onClick={() => writeReaderPreferences({ ...preferences, font: option.id })} className={`reader-quick-panel__chip ${preferences.font === option.id ? "is-active" : ""}`} style={{ fontFamily: option.stack }}>{option.label}</button>
              ))}
            </div>
          </div>
          <div className="reader-quick-panel__row">
            <div className="reader-quick-panel__label"><span>Màu nền</span></div>
            <div className="reader-quick-panel__presets">
              {readerColorPresets.map((preset) => {
                const active = preferences.backgroundColor.toLowerCase() === preset.backgroundColor && preferences.textColor.toLowerCase() === preset.textColor;
                return (
                  <button key={preset.id} type="button" onClick={() => writeReaderPreferences({ ...preferences, backgroundColor: preset.backgroundColor, textColor: preset.textColor })} className={`reader-quick-panel__preset ${active ? "is-active" : ""}`}>
                    <span className="reader-quick-panel__swatch" style={{ backgroundColor: preset.backgroundColor }} />
                    <span>{preset.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="reader-quick-panel__footer">
            <span className="text-xs" style={{ color: "var(--reader-muted)" }}>Tự động lưu</span>
            <button type="button" onClick={() => { setQuickSettingsOpen(false); openSettings(); }} className="reader-quick-panel__link">Cài đặt nâng cao <ArrowRight size={14} /></button>
          </div>
        </div>
      )}

      {current && (
        <section key={current.id} className="reader-document">
          <div>
            <p className="reader-chapter-meta">Chương {current.chapter_number}</p>
            <h1 className="reader-chapter-title">{cleanTitle(renderedDetail?.translation_title ?? current.title)}</h1>
            <p className="reader-chapter-state">
              {translated
                ? "Bản dịch AI"
                : current.translation_status === "translating"
                  ? `Đang dịch — ${renderedDetail?.translation_progress ?? 0}%`
                  : current.translation_status === "queued"
                    ? "Đang chờ dịch"
                    : current.translation_status === "failed"
                      ? "Dịch chưa thành công"
                      : "Chưa dịch"}
            </p>
            {current.translation_status === "translating" && (
              <div className="reader-translation-progress" aria-label={`Bản dịch đang hoàn thành ${renderedDetail?.translation_progress ?? current.translation_progress ?? 1}%`}>
                <span style={{ width: `${renderedDetail?.translation_progress ?? current.translation_progress ?? 1}%` }} />
              </div>
            )}
          </div>

          {current.translation_status === "failed" && (
            <div role="alert" className="reader-notice flex flex-wrap items-center justify-between gap-3">
              <span><strong>Dịch chương này chưa hoàn tất.</strong>{renderedDetail?.translation_error ? ` ${renderedDetail.translation_error}` : " Bạn có thể thử lại ngay; phần checkpoint hợp lệ sẽ được giữ lại."}</span>
              <button type="button" disabled={busy} onClick={() => void translate()} className="reader-primary-action shrink-0">
                {busy ? "Đang khôi phục…" : "Dịch lại chương này"}
              </button>
            </div>
          )}

          {contentError && !renderedDetail
            ? <div className="reader-notice" role="alert"><p>Không tải được nội dung chương.</p><button type="button" className="reader-primary-action mt-3" onClick={() => void loadChapterDetail(current, { force: true })}>Tải lại nội dung</button></div>
            : contentLoading && !renderedDetail ? <ContentSkeleton />
            : <article
                className="reader-content whitespace-pre-line"
                style={{
                  fontFamily: readerFontStack(preferences.font),
                  fontSize: `${preferences.fontSize}px`,
                  lineHeight: 2,
                  textWrap: "pretty",
                }}
                onClick={onReaderContentClick}
                onPointerDown={onReaderContentPointerDown}
                onPointerMove={onReaderContentPointerMove}
                onPointerUp={stopTapAutoScroll}
                onPointerCancel={stopTapAutoScroll}
                onPointerLeave={stopTapAutoScroll}
              >
                {renderedDetail?.translated_text ?? joinDraft(renderedDetail?.translation_draft, renderedDetail?.translation_chunk_draft) ?? renderedDetail?.source_text ?? "Chương này chưa có nội dung."}
              </article>}

          {current.translation_status !== "ready" && renderedDetail?.translation_error && <p className="reader-notice">{renderedDetail.translation_error}</p>}
          {current.translation_status === "translating" && <p className="reader-recovery-hint">Nếu tiến độ không đổi quá 2 phút, bấm “Khôi phục checkpoint”. Phần đã dịch sẽ được giữ lại.</p>}

          {indexLoading && <p className="reader-chapter-state" role="status">Đang cập nhật mục lục…</p>}
          <nav className="reader-nav" aria-label="Chuyển chương">
            <NavButton disabled={currentIndex <= 0} click={() => openChapter(chapters[currentIndex - 1])}><ArrowLeft /> Chương trước</NavButton>
            <NavButton right disabled={currentIndex >= chapters.length - 1} click={() => openChapter(chapters[currentIndex + 1])}>Chương sau <ArrowRight /></NavButton>
          </nav>
          {notice && <p className="reader-notice">{notice}</p>}
        </section>
      )}

      {menu && (
        <div className="reader-scrim" onClick={() => setMenu(false)}>
          <aside onClick={(event) => event.stopPropagation()} className="reader-drawer" role="dialog" aria-modal="true" aria-label="Mục lục">
            <div className="reader-drawer__header">
              <div className="flex items-center justify-between gap-2">
                <div><h2 className="reader-drawer__heading">Mục lục</h2><p className="reader-drawer__count">{chapters.length.toLocaleString("vi-VN")} chương</p></div>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => { setTocDescending((value) => !value); setChapterPage(0); }} className="reader-drawer__sort" title="Đổi thứ tự chương">
                    <ArrowsDownUp size={15} />
                    <span>{tocDescending ? "Mới nhất" : "Cũ nhất"}</span>
                  </button>
                  <button aria-label="Đóng" onClick={() => setMenu(false)} className="reader-icon-button"><X size={20} /></button>
                </div>
              </div>
              <label className="workspace-search reader-drawer__search"><MagnifyingGlass size={18} /><input type="search" aria-label="Tìm chương" placeholder="Số chương hoặc tiêu đề" value={chapterSearch} onChange={(event) => { setChapterSearch(event.target.value); setChapterPage(0); }} /></label>
              <div className="reader-drawer__pages">
                <button type="button" className="reader-icon-button" aria-label="Trang mục lục trước" disabled={visibleChapterPage === 0} onClick={() => setChapterPage(visibleChapterPage - 1)}><CaretLeft size={16} /></button>
                <span>Trang {visibleChapterPage + 1} / {chapterPageCount}</span>
                <button type="button" className="reader-icon-button" aria-label="Trang mục lục sau" disabled={visibleChapterPage >= chapterPageCount - 1} onClick={() => setChapterPage(visibleChapterPage + 1)}><CaretRight size={16} /></button>
              </div>
            </div>
            <div className="reader-drawer__list" key={visibleChapterPage}>
              <div className="space-y-1">
                {!filteredChapters.length && <p className="reader-drawer__count">Không tìm thấy chương.</p>}
                {filteredChapters.slice(visibleChapterPage * chapterPageSize, (visibleChapterPage + 1) * chapterPageSize).map((chapter) => {
                  const active = chapter.id === current?.id;
                  const status = chapter.translation_status === "ready" ? "Đã dịch" : chapter.translation_status === "translating" ? `Đang dịch ${chapter.translation_progress ?? 1}%` : chapter.translation_status === "queued" ? (chapter.translation_error ? "Đang chờ thử lại" : "Đang chờ lượt dịch") : chapter.translation_status === "failed" ? "Cần thử lại" : "Chưa dịch";
                  const statusStyle = chapter.translation_status === "ready"
                    ? "chapter-status--ready"
                    : chapter.translation_status === "translating" || chapter.translation_status === "queued"
                      ? "chapter-status--translating"
                      : "chapter-status--source";

                  return (
                    <button
                      key={chapter.id}
                      ref={active ? activeChapterRef : null}
                      aria-current={active ? "page" : undefined}
                      onClick={() => openChapter(chapter)}
                      className="reader-drawer__chapter"
                    >
                      <span className="reader-drawer__number">Chương {chapter.chapter_number}</span>
                      <span className="reader-drawer__chapter-body">
                        <span className="reader-drawer__chapter-title">{cleanTitle(chapter.title) || "Không có tiêu đề"}</span>
                        <span className={`chapter-status ${statusStyle}`}>{status}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="reader-drawer__footer">
            {book && <Link href={`/books/${book.id}/monitor`} onClick={preserveReaderPosition} className="reader-drawer__monitor"><Pulse size={18} /> Theo dõi dịch</Link>}
            <button disabled={busy || !current || current?.translation_status === "ready"} onClick={() => void translate()} className="reader-primary-action">
              {busy ? "Đang kiểm tra…" : current?.translation_status === "translating" ? "Khôi phục checkpoint" : current?.translation_status === "queued" ? "Đánh thức hàng dịch" : current?.translation_status === "failed" ? "Khôi phục checkpoint" : "Dịch chương này"}
            </button>
            </div>
          </aside>
        </div>
      )}
      {pipRoot && current && createPortal(
        <FloatingReader
          chapter={current}
          detail={renderedDetail}
          previous={chapters[currentIndex - 1]}
          next={chapters[currentIndex + 1]}
          preferences={preferences}
          pipWindow={pipRoot.ownerDocument.defaultView!}
          onOpenChapter={openChapter}
          onRetry={() => void translate()}
          onClose={() => pipRoot.ownerDocument.defaultView?.close()}
        />,
        pipRoot,
      )}
    </main>
  );
}

function FloatingReader({ chapter, detail, previous, next, preferences, pipWindow, onOpenChapter, onRetry, onClose }: {
  chapter: ChapterSummary;
  detail: ChapterDetail | null;
  previous?: ChapterSummary;
  next?: ChapterSummary;
  preferences: ReturnType<typeof readerPreferencesSnapshot>;
  pipWindow: Window;
  onOpenChapter: (chapter: ChapterSummary) => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const [pipWidth, setPipWidth] = useState(() => pipWindow.innerWidth);
  const [manualFontSize, setManualFontSize] = useState<number | null>(() => readPipFontSize());
  const [showScrollbar, setShowScrollbar] = useState(false);
  useLayoutEffect(() => {
    // Document PiP owns a separate scrolling viewport. The main reader's
    // window.scrollTo() cannot affect it, so navigation used to retain the
    // previous chapter's position near the bottom.
    const scrollToChapterStart = () => resetPipScroll(pipWindow);
    scrollToChapterStart();
    // Detail data can arrive one render after the chapter summary. Repeat on
    // the next frame so the document stays at its title after layout expands.
    const frame = pipWindow.requestAnimationFrame(scrollToChapterStart);
    return () => pipWindow.cancelAnimationFrame(frame);
  }, [chapter.id, pipWindow]);
  useEffect(() => {
    const syncWidth = () => setPipWidth(pipWindow.innerWidth);
    pipWindow.addEventListener("resize", syncWidth);
    return () => pipWindow.removeEventListener("resize", syncWidth);
  }, [pipWindow]);
  useEffect(() => {
    const root = pipWindow.document.documentElement;
    root.classList.toggle("reader-pip-scrollbar-hidden", !showScrollbar);
    return () => root.classList.remove("reader-pip-scrollbar-hidden");
  }, [pipWindow, showScrollbar]);
  const autoFontSize = scalePipFont(preferences.fontSize, pipWidth);
  const fontSize = manualFontSize ?? autoFontSize;
  const changeFontSize = (next: number) => {
    const value = Math.min(22, Math.max(13, next));
    setManualFontSize(value);
    window.localStorage.setItem("xian-reader:pip-font-size:v1", String(value));
  };
  const resetFontSize = () => {
    setManualFontSize(null);
    window.localStorage.removeItem("xian-reader:pip-font-size:v1");
  };
  const content = detail?.translated_text ?? joinDraft(detail?.translation_draft, detail?.translation_chunk_draft) ?? detail?.source_text ?? "Đang tải nội dung chương…";
  return <main className="reader-pip" style={readerColorVariables(preferences.backgroundColor, preferences.textColor)}>
    <header className="reader-pip__topbar"><span>Chương {chapter.chapter_number}</span><span className="reader-pip__tools"><button disabled={fontSize <= 13} onClick={() => changeFontSize(fontSize - 1)} aria-label="Giảm cỡ chữ cửa sổ nổi"><Minus size={15} /></button><button onClick={resetFontSize} aria-label="Tự động chỉnh cỡ chữ theo cửa sổ" className={manualFontSize === null ? "is-auto" : ""}>A<span>{fontSize}</span></button><button disabled={fontSize >= 22} onClick={() => changeFontSize(fontSize + 1)} aria-label="Tăng cỡ chữ cửa sổ nổi"><Plus size={15} /></button><button onClick={() => setShowScrollbar((value) => !value)} aria-label={showScrollbar ? "Ẩn thanh cuộn" : "Hiện thanh cuộn"} title={showScrollbar ? "Ẩn thanh cuộn" : "Hiện thanh cuộn"}>{showScrollbar ? <EyeSlash size={16} /> : <Eye size={16} />}</button><button onClick={onClose} aria-label="Đóng cửa sổ nổi"><X size={18} /></button></span></header>
    <section className="reader-pip__document">
      <h1>{cleanTitle(detail?.translation_title ?? chapter.title)}</h1>
      {chapter.translation_status === "translating" && <p className="reader-pip__state">Đang dịch — {detail?.translation_progress ?? chapter.translation_progress ?? 1}%</p>}
      {chapter.translation_status === "failed" && <div role="alert" className="reader-pip__state"><strong>Dịch chưa hoàn tất.</strong>{detail?.translation_error ? ` ${detail.translation_error}` : ""}<button type="button" onClick={onRetry}>Dịch lại</button></div>}
      <article className="reader-pip__content whitespace-pre-line" style={{ fontFamily: readerFontStack(preferences.font), fontSize: `${fontSize}px` }}>{content}</article>
      <nav className="reader-pip__nav"><button disabled={!previous} onClick={() => previous && onOpenChapter(previous)}><ArrowLeft size={17} /> Trước</button><button disabled={!next} onClick={() => next && onOpenChapter(next)}>Sau <ArrowRight size={17} /></button></nav>
    </section>
  </main>;
}

function resetPipScroll(pipWindow: Window) {
  // Chrome's Document PiP may attach scrolling to either the document element
  // or body. Assign all three synchronously; unlike scrollTo() this cannot be
  // ignored by the detached PiP viewport.
  const document = pipWindow.document;
  document.scrollingElement?.scrollTo({ top: 0, behavior: "auto" });
  if (document.scrollingElement) document.scrollingElement.scrollTop = 0;
  document.documentElement.scrollTop = 0;
  document.body.scrollTop = 0;
}

function scalePipFont(fullscreenSize: number, pipWidth: number) {
  return Math.min(20, Math.max(14, Math.round(fullscreenSize * Math.min(1, pipWidth / 600))));
}

function readerColorVariables(background: string, text: string): CSSProperties {
  return {
    "--reader-paper": background,
    "--reader-paper-raised": mixHex(background, text, 0.045),
    "--reader-paper-overlay": hexWithAlpha(background, 0.78),
    "--reader-rule": mixHex(background, text, 0.15),
    "--reader-rule-strong": mixHex(background, text, 0.27),
    "--reader-ink": text,
    "--reader-copy": mixHex(background, text, 0.9),
    "--reader-muted": mixHex(background, text, 0.66),
    "--reader-faint": mixHex(background, text, 0.42),
    "--reader-shadow-drawer": "rgba(0, 0, 0, 0.5)",
  } as CSSProperties;
}

function hexWithAlpha(hex: string, alpha: number) {
  const [red, green, blue] = [1, 3, 5].map((start) => Number.parseInt(hex.slice(start, start + 2), 16));
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function mixHex(base: string, target: string, ratio: number) {
  const parse = (value: string) => [1, 3, 5].map((start) => Number.parseInt(value.slice(start, start + 2), 16));
  const [baseRed, baseGreen, baseBlue] = parse(base);
  const [targetRed, targetGreen, targetBlue] = parse(target);
  const channel = (from: number, to: number) => Math.round(from + (to - from) * ratio).toString(16).padStart(2, "0");
  return `#${channel(baseRed, targetRed)}${channel(baseGreen, targetGreen)}${channel(baseBlue, targetBlue)}`;
}

function readPipFontSize() {
  try {
    const value = Number(window.localStorage.getItem("xian-reader:pip-font-size:v1"));
    return Number.isFinite(value) && value >= 13 && value <= 22 ? value : null;
  } catch {
    return null;
  }
}

function routeChapterNumber(pathname: string) {
  const match = pathname.match(/^\/(?:books\/[^/]+\/)?chapters\/(\d+)\/?$/);
  return match ? Number(match[1]) : null;
}

function findChapter(chapters: ChapterSummary[], preferredNumber: number | null, externalId: string | null) {
  return chapters.find((chapter) => chapter.chapter_number === preferredNumber)
    ?? chapters.find((chapter) => chapter.external_id === externalId)
    ?? chapters[0]
    ?? null;
}

function readerPath(chapterNumber: number | null, bookId?: string | null) {
  return bookId && chapterNumber ? `/books/${bookId}/chapters/${chapterNumber}` : chapterPath(chapterNumber);
}

function replaceReaderUrl(chapterNumber: number | null, bookId?: string | null) {
  if (!chapterNumber) return;
  const next = readerPath(chapterNumber, bookId);
  writeLastReaderPath(chapterNumber, bookId);
  if (window.location.pathname !== next) window.history.replaceState(null, "", next);
}

function Login({ email, password, busy, notice, setEmail, setPassword, submit }: { email: string; password: string; busy: boolean; notice: string | null; setEmail: (value: string) => void; setPassword: (value: string) => void; submit: () => void }) {
  return <main className="reader-auth"><section className="reader-auth__panel"><p className="reader-chapter-meta">Tàng Thư Các</p><h1 className="reader-auth__title">Mở thư khố</h1><p className="reader-auth__copy">Đăng nhập để tiếp tục đọc.</p><label className="reader-auth__label">Email</label><input value={email} onChange={(event) => setEmail(event.target.value)} type="email" autoComplete="email" className="reader-auth__input" /><label className="reader-auth__label">Mật khẩu</label><input value={password} onChange={(event) => setPassword(event.target.value)} type="password" autoComplete="current-password" className="reader-auth__input" /><button disabled={busy || !email || !password} onClick={submit} className="reader-primary-action reader-auth__submit">{busy ? "Đang đăng nhập…" : "Đăng nhập"}</button>{notice && <p className="reader-auth__notice">{notice}</p>}</section></main>;
}

function ReaderSkeleton() {
  return <main className="reader-skeleton" aria-label="Đang tải thư khố"><div className="reader-skeleton__document"><div className="reader-skeleton__line reader-skeleton__line--short" /><div className="reader-skeleton__line reader-skeleton__line--title" /><div className="reader-skeleton__copy">{Array.from({ length: 9 }, (_, index) => <div key={index} className="reader-skeleton__line" style={{ width: `${82 + (index % 3) * 7}%` }} />)}</div></div></main>;
}

function ContentSkeleton() {
  return <div className="reader-skeleton__copy" aria-label="Đang tải nội dung chương">{Array.from({ length: 10 }, (_, index) => <div key={index} className="reader-skeleton__line" style={{ width: `${78 + (index % 4) * 6}%` }} />)}</div>;
}

function EmptyLibrary({ notice }: { notice: string | null }) {
  return <main className="reader-empty"><div><h1>Chưa có chương để đọc</h1><p>{notice ?? "Hãy kiểm tra lại dữ liệu truyện."}</p></div></main>;
}

function NavButton({ disabled, click, right, children }: { disabled: boolean; click: () => void; right?: boolean; children: ReactNode }) {
  return <button disabled={disabled} onClick={click} className={`reader-nav-button ${right ? "justify-end" : ""}`}>{children}</button>;
}

function cleanTitle(value: string) {
  return value.replace(/^.*?第\s*\d+\s*章\s*/, "").replace(/^第\s*\d+\s*章\s*/, "");
}

function joinDraft(completed: string | null | undefined, current: string | null | undefined) {
  const content = [completed, current].filter((value): value is string => Boolean(value?.trim())).join("\n\n").trim();
  return content || null;
}
