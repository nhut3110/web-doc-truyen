"use client";

import { ArrowRight, BookOpen, FileArrowUp, Globe, MagnifyingGlass, Plus, Pulse, X } from "@phosphor-icons/react";
import type { Session } from "@supabase/supabase-js";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { WorkspaceNav } from "@/components/workspace-nav";
import { resumeChapterNumber } from "@/lib/reader-cache";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";

type Book = {
  id: string;
  title: string;
  author?: string | null;
  cover_url?: string | null;
  source_domain: string;
  last_read_number: number | null;
  updated_at: string;
};

const FALLBACK_COVERS: Array<{ match: RegExp; coverUrl: string; author: string }> = [
  {
    match: /hồng mông bá thể quyết|鴻蒙霸體訣|鸿蒙霸体诀/i,
    coverUrl: "/covers/hong-mong-ba-the-quyet.jpg",
    author: "Ngư Sơ Kiến",
  },
];

function resolveBookMeta(book: Book) {
  const fallback = FALLBACK_COVERS.find((entry) => entry.match.test(book.title));
  const rawCover = book.cover_url?.trim() || fallback?.coverUrl || null;
  const coverUrl = rawCover && (rawCover.startsWith("/") || /^https:\/\//i.test(rawCover)) ? rawCover : null;
  const author = book.author?.trim() || fallback?.author || null;
  return { coverUrl, author };
}

export function LibraryDesk() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const router = useRouter();
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [loadState, setLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [reload, setReload] = useState(0);
  const [search, setSearch] = useState("");
  const [books, setBooks] = useState<Book[]>([]);
  const [dialog, setDialog] = useState<"url" | "epub" | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  const importDialog = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange((_, next) => {
      setSession(next);
      setReady(true);
    });
    return () => data.subscription.unsubscribe();
  }, [supabase]);
  const userId = session?.user.id;
  useEffect(() => {
    if (!supabase || !userId) return;
    const controller = new AbortController();
    void (async () => {
      const fullQuery = await supabase
        .from("books")
        .select("id,title,author,cover_url,source_domain,last_read_number,updated_at")
        .eq("owner_id", userId)
        .order("updated_at", { ascending: false })
        .abortSignal(controller.signal);
      if (controller.signal.aborted) return;
      if (!fullQuery.error) {
        setBooks((fullQuery.data ?? []) as Book[]);
        setLoadState("ready");
        return;
      }
      // Graceful fallback when cover_url/author migration hasn't been run yet.
      if (fullQuery.error.code === "42703" || /cover_url|author/i.test(fullQuery.error.message)) {
        const legacyQuery = await supabase
          .from("books")
          .select("id,title,source_domain,last_read_number,updated_at")
          .eq("owner_id", userId)
          .order("updated_at", { ascending: false })
          .abortSignal(controller.signal);
        if (controller.signal.aborted) return;
        if (legacyQuery.error) setLoadState("error");
        else {
          setBooks((legacyQuery.data ?? []) as Book[]);
          setLoadState("ready");
        }
        return;
      }
      setLoadState("error");
    })();
    return () => controller.abort();
  }, [userId, reload, supabase]);

  const tokenHeaders = () => ({ authorization: `Bearer ${session?.access_token ?? ""}`, "content-type": "application/json" });
  const startUrlImport = async () => {
    setBusy(true); setNotice(null);
    try {
      const response = await fetch("/api/books/import", { method: "POST", headers: tokenHeaders(), body: JSON.stringify({ chapterUrl: url }) });
      const result = await response.json() as { bookId?: string; error?: string };
      if (!response.ok || !result.bookId) throw new Error(result.error ?? "Không thể thêm truyện.");
      router.push(`/books/${result.bookId}`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Không thể thêm truyện."); setBusy(false); }
  };
  const importEpub = async (file: File) => {
    setBusy(true); setNotice(null);
    try {
      setNotice("Đang đọc tệp EPUB…");
      const { parseEpub } = await import("@/lib/epub-import");
      const epub = await parseEpub(file);
      const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
      const importKey = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const createResponse = await fetch("/api/books/epub", { method: "POST", headers: tokenHeaders(), body: JSON.stringify({ title: epub.title, importKey }) });
      const created = await createResponse.json() as { bookId?: string; error?: string };
      if (!createResponse.ok || !created.bookId) throw new Error(created.error ?? "Không thể tạo sách EPUB.");
      const batchSize = 60;
      for (let start = 0; start < epub.chapters.length; start += batchSize) {
        setNotice(`Đang nhập EPUB — ${Math.min(start, epub.chapters.length).toLocaleString("vi-VN")} / ${epub.chapters.length.toLocaleString("vi-VN")} chương`);
        const response = await fetch("/api/books/epub", { method: "POST", headers: tokenHeaders(), body: JSON.stringify({ bookId: created.bookId, chapterOffset: start, chapters: epub.chapters.slice(start, start + batchSize) }) });
        const result = await response.json() as { error?: string };
        if (!response.ok) throw new Error(result.error ?? "Không thể lưu một lô chương EPUB.");
      }
      setNotice(`Đã nhập ${epub.chapters.length.toLocaleString("vi-VN")} chương. Đang mở không gian đọc…`);
      router.push(`/books/${created.bookId}`);
    } catch (error) { setNotice(error instanceof Error ? error.message : "Không thể nhập EPUB."); setBusy(false); }
  };

  function openImport() {
    setNotice(null);
    setDialog("url");
    importDialog.current?.showModal();
  }

  function closeImport() {
    importDialog.current?.close();
    setDialog(null);
  }

  async function submitLogin() {
    if (!supabase || !email || !password || loginBusy) return;
    setLoginBusy(true);
    setLoginNotice(null);
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) setLoginNotice(error.message);
    setLoginBusy(false);
  }

  const query = search.trim().toLocaleLowerCase("vi");
  const filtered = books.filter((book) => {
    const meta = resolveBookMeta(book);
    return `${book.title} ${meta.author ?? ""} ${book.source_domain}`.toLocaleLowerCase("vi").includes(query);
  });
  const featured = !query && filtered.length > 0 ? filtered[0] : null;
  const shelfBooks = featured ? filtered.slice(1) : filtered;

  return (
    <main className="library-shell workspace-shell">
      <WorkspaceNav active="library" />
      <header className="library-header">
        <div><h1>Thư viện</h1><p>Đọc tiếp truyện đang mở hoặc thêm một bộ mới.</p></div>
        {session && <button type="button" onClick={openImport} className="library-action"><Plus size={20} /> Thêm truyện</button>}
      </header>

      {!supabase ? <section className="library-empty"><h2>Chưa kết nối thư viện</h2><p>Kiểm tra cấu hình Supabase của ứng dụng.</p></section>
        : !ready || (session && loadState === "loading") ? <div className="library-grid" role="status" aria-label="Đang tải thư viện">{[1, 2, 3].map((item) => <div key={item} className="workspace-placeholder" />)}</div>
        : !session ? (
          <section className="library-empty">
            <form className="library-login" onSubmit={(event) => { event.preventDefault(); void submitLogin(); }}>
              <h2>Đăng nhập vào thư viện</h2>
              <p>Đăng nhập để mở thư viện và tiếp tục đọc.</p>
              <label htmlFor="library-email">Email</label>
              <input id="library-email" type="email" autoComplete="email" required value={email} onChange={(event) => setEmail(event.target.value)} />
              <label htmlFor="library-password">Mật khẩu</label>
              <input id="library-password" type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
              <button type="submit" disabled={loginBusy || !email || !password} className="library-action">
                {loginBusy ? "Đang đăng nhập…" : "Đăng nhập"}
              </button>
              {loginNotice && <p className="library-notice" role="alert">{loginNotice}</p>}
            </form>
          </section>
        )
        : loadState === "error" ? <section className="library-empty" role="alert"><h2>Không tải được thư viện</h2><button type="button" className="library-action" onClick={() => { setLoadState("loading"); setReload((value) => value + 1); }}>Thử lại</button></section>
        : !books.length ? <section className="library-empty"><BookOpen size={28} /><h2>Thư viện đang trống</h2><p>Thêm một URL chương hoặc chọn tệp EPUB.</p><button type="button" onClick={openImport} className="library-action"><Plus size={18} /> Thêm truyện</button></section>
        : <>
            {featured && (
              <FeaturedBookCard book={featured} userId={session.user.id} />
            )}
            <div className="library-toolbar">
              <h2>{query ? `${filtered.length} kết quả` : books.length === 1 ? "Tất cả truyện (1)" : `Tủ sách (${books.length})`}</h2>
              <label className="workspace-search"><MagnifyingGlass size={18} aria-hidden="true" /><input type="search" aria-label="Tìm truyện" placeholder="Tìm tên truyện, tác giả…" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
            </div>
            {(query || shelfBooks.length > 0) && (
              <section className="library-grid" aria-label="Danh sách truyện">
                {shelfBooks.map((book) => (
                  <BookCard key={book.id} book={book} userId={session.user.id} />
                ))}
              </section>
            )}
            {!filtered.length && <p className="library-empty">Không tìm thấy truyện khớp với “{search}”.</p>}
          </>}

      <dialog ref={importDialog} className="library-dialog" aria-labelledby="import-title" onCancel={(event) => { event.preventDefault(); if (!busy) closeImport(); }}>
        <button type="button" aria-label="Đóng" className="library-close" disabled={busy} onClick={closeImport}><X size={18} /></button>
        <h2 id="import-title">Thêm truyện</h2>
        <div className="library-import-options" aria-label="Nguồn truyện">
          <button type="button" disabled={busy} aria-pressed={dialog === "url"} onClick={() => setDialog("url")} className={dialog === "url" ? "is-active" : ""}><Globe size={20} /> Website</button>
          <button type="button" disabled={busy} aria-pressed={dialog === "epub"} onClick={() => setDialog("epub")} className={dialog === "epub" ? "is-active" : ""}><FileArrowUp size={20} /> Tệp EPUB</button>
        </div>
        {dialog === "url" ? <form onSubmit={(event) => { event.preventDefault(); if (!busy) void startUrlImport(); }}>
          <label htmlFor="chapter-url">URL của một chương</label>
          <input id="chapter-url" type="url" required disabled={busy} value={url} onChange={(event) => setUrl(event.target.value)} placeholder="https://…" />
          <p>Hỗ trợ m.xsw.tw và Piaotia.</p>
          <button disabled={busy || !url.trim()} className="library-action">{busy ? "Đang nhập…" : "Nhập từ website"}</button>
        </form> : dialog === "epub" && <>
          <input ref={fileInput} onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void importEpub(file); }} accept=".epub,application/epub+zip" type="file" hidden />
          <p>Chọn tệp để tách chương và đưa vào thư viện.</p>
          <button type="button" disabled={busy} onClick={() => fileInput.current?.click()} className="library-action">{busy ? "Đang nhập EPUB…" : "Chọn tệp EPUB"}</button>
        </>}
        {notice && <p className="library-notice" role={busy ? "status" : "alert"}>{notice}</p>}
      </dialog>
    </main>
  );
}

function FeaturedBookCard({ book, userId }: { book: Book; userId: string }) {
  const { coverUrl, author } = resolveBookMeta(book);
  const chapter = resumeChapterNumber(userId, book);
  const sourceLabel = book.source_domain === "epub" ? "EPUB" : book.source_domain;
  return (
    <section className="library-featured" aria-label="Đang đọc gần nhất">
      {coverUrl && (
        <div
          className="library-featured__backdrop"
          style={{ backgroundImage: `url("${coverUrl}")` }}
          aria-hidden="true"
        />
      )}
      <div className="library-featured__content">
        <Link href={`/books/${book.id}`} className="library-featured__cover">
          <BookCover title={book.title} coverUrl={coverUrl} priority />
        </Link>
        <div className="library-featured__info">
          <span className="library-featured__kicker">
            <span className="library-featured__dot" aria-hidden="true" />
            Đang đọc · {sourceLabel} · {formatRelativeDate(book.updated_at)}
          </span>
          <h2>{book.title}</h2>
          {author && <p className="library-featured__author">Tác giả: {author}</p>}
          <div className="library-featured__actions">
            <Link href={`/books/${book.id}`} className="library-action">
              {chapter ? `Đọc tiếp · Chương ${chapter}` : "Bắt đầu đọc"}
              <ArrowRight size={17} />
            </Link>
            <Link href={`/books/${book.id}/monitor`} className="workspace-secondary" aria-label={`Theo dõi ${book.title}`}>
              <Pulse size={17} /> Theo dõi dịch
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

function BookCard({ book, userId }: { book: Book; userId: string }) {
  const { coverUrl, author } = resolveBookMeta(book);
  const chapter = resumeChapterNumber(userId, book);
  const sourceLabel = book.source_domain === "epub" ? "EPUB" : book.source_domain;
  return (
    <article className="library-book">
      <Link href={`/books/${book.id}`} className="library-book__read">
        <div className="library-book__cover">
          <BookCover title={book.title} coverUrl={coverUrl} />
          <span className="library-book__badge">{sourceLabel}</span>
          {chapter ? <span className="library-book__chapter-pill">Ch. {chapter}</span> : null}
        </div>
        <div className="library-book__body">
          <strong>{book.title}</strong>
          <span className="library-book__meta">{author ? `${author} · ` : ""}{formatRelativeDate(book.updated_at)}</span>
          <small>{chapter ? `Đọc tiếp · Chương ${chapter}` : "Bắt đầu đọc"} <ArrowRight size={15} /></small>
        </div>
      </Link>
      <Link href={`/books/${book.id}/monitor`} className="library-book__monitor" aria-label={`Theo dõi ${book.title}`}>
        <Pulse size={15} /> Theo dõi dịch
      </Link>
    </article>
  );
}

function BookCover({ title, coverUrl, priority = false }: { title: string; coverUrl: string | null; priority?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (coverUrl && !failed) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={coverUrl}
        alt={`Bìa truyện ${title}`}
        loading={priority ? "eager" : "lazy"}
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <div className="library-book__fallback" aria-hidden="true">
      <BookOpen size={30} weight="duotone" />
      <span>{title}</span>
    </div>
  );
}

function formatRelativeDate(value: string) {
  const diffMinutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000));
  if (diffMinutes < 1) return "vừa xong";
  if (diffMinutes < 60) return `${diffMinutes} phút trước`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours} giờ trước`;
  return new Intl.DateTimeFormat("vi-VN", { day: "2-digit", month: "2-digit" }).format(new Date(value));
}
