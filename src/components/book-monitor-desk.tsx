"use client";

import { ArrowClockwise, CaretDown, CaretRight, CheckCircle, Pulse, WarningCircle } from "@phosphor-icons/react";
import type { Session } from "@supabase/supabase-js";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorkspaceNav } from "@/components/workspace-nav";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";

type Status = "idle" | "queued" | "translating" | "ready" | "failed";
type Attention = { id: string; chapter_number: number | null; title: string; translation_status: Status; translation_progress: number; translation_error: string | null; jobStatus: string | null; attempts: number; jobError: string | null; lockedAt: string | null };
type Job = { id: string; chapter_id: string; status: string; attempts: number; next_run_at: string; locked_at: string | null; error_message: string | null; created_at: string; finished_at: string | null; chapter?: { chapter_number: number | null; title: string } | null };
type CrawlJob = { id: string; status: string; kind: string; source: string; attempts: number; chapters_added: number; created_at: string; finished_at: string | null; error_message: string | null };
type Monitor = {
  book: { id: string; title: string; source_domain: string; last_read_number: number | null; updated_at: string };
  counts: Record<Status, number>;
  queue: { active: number; queued: number; stale: number; oldestQueuedAt: string | null };
  attention: Attention[];
  jobs: Job[];
  crawlJobs: CrawlJob[];
  memoryTerms: number;
  chunks: { queued: number; running: number; done: number; failed: number };
  usage: { request_count: number; input_chars: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; token_usage_request_count: number };
  generatedAt: string;
};

const formatter = new Intl.NumberFormat("vi-VN");
const timeFormatter = new Intl.DateTimeFormat("vi-VN", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" });

function headers(session: Session | null) { return { authorization: `Bearer ${session?.access_token ?? ""}` }; }
function relativeTime(value: string | null) {
  if (!value) return "—";
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60_000));
  if (minutes < 1) return "vừa xong";
  if (minutes < 60) return `${minutes} phút trước`;
  return `${Math.floor(minutes / 60)} giờ trước`;
}
function statusLabel(status: Status | string) { return ({ ready: "Đã dịch", translating: "Đang dịch", queued: "Đang chờ", failed: "Lỗi", idle: "Chưa yêu cầu", running: "Đang chạy", done: "Hoàn tất", cancelled: "Đã hủy" } as Record<string, string>)[status] ?? status; }

export function BookMonitorDesk({ bookId }: { bookId: string }) {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [authReady, setAuthReady] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const [monitor, setMonitor] = useState<Monitor | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [waking, setWaking] = useState(false);
  const [wakeMessage, setWakeMessage] = useState<string | null>(null);
  const [emergencyOpen, setEmergencyOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [emergencyMessage, setEmergencyMessage] = useState<string | null>(null);
  const [batchRetrying, setBatchRetrying] = useState(false);
  const [batchRetryMessage, setBatchRetryMessage] = useState<string | null>(null);
  const [crawlTriggering, setCrawlTriggering] = useState(false);
  const [crawlMessage, setCrawlMessage] = useState<string | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);

  const load = useCallback(async (activeSession: Session | null, quiet = false) => {
    if (!activeSession || activeRequest.current) return;
    const controller = new AbortController();
    activeRequest.current = controller;
    if (!quiet) setLoading(true);
    try {
      const response = await fetch(`/api/books/${bookId}/monitor`, { headers: headers(activeSession), cache: "no-store", signal: controller.signal });
      const result = await response.json() as Monitor & { error?: string };
      if (!response.ok) throw new Error(result.error ?? "Không thể tải bảng theo dõi.");
      if (!controller.signal.aborted) { setMonitor(result); setError(null); }
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Không thể tải bảng theo dõi.");
    } finally {
      if (activeRequest.current === controller) activeRequest.current = null;
      if (!quiet && !controller.signal.aborted) setLoading(false);
    }
  }, [bookId]);

  useEffect(() => {
    if (!supabase) return;
    const { data } = supabase.auth.onAuthStateChange((_, next) => { setSession(next); setAuthReady(true); });
    return () => data.subscription.unsubscribe();
  }, [supabase]);
  useEffect(() => {
    const timer = session ? window.setTimeout(() => void load(session), 0) : undefined;
    return () => {
      window.clearTimeout(timer);
      activeRequest.current?.abort();
      activeRequest.current = null;
    };
  }, [load, session]);
  useEffect(() => {
    if (!session) return;
    const refresh = () => { if (document.visibilityState === "visible") void load(session, true); };
    const timer = window.setInterval(refresh, 45_000);
    document.addEventListener("visibilitychange", refresh);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", refresh); };
  }, [load, session]);
  useEffect(() => {
    if (!emergencyOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !restarting) setEmergencyOpen(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [emergencyOpen, restarting]);
  useEffect(() => {
    if (!actionsOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActionsOpen(false);
    };
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!actionsMenuRef.current?.contains(event.target as Node)) setActionsOpen(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    document.addEventListener("pointerdown", closeOnOutsideClick);
    return () => {
      document.removeEventListener("keydown", closeOnEscape);
      document.removeEventListener("pointerdown", closeOnOutsideClick);
    };
  }, [actionsOpen]);

  const wake = async () => {
    if (!session || waking) return;
    setWaking(true); setWakeMessage(null);
    try {
      const response = await fetch(`/api/books/${bookId}/monitor/wake`, { method: "POST", headers: headers(session), cache: "no-store" });
      const result = await response.json() as { error?: string; message?: string; cooldownSeconds?: number };
      if (!response.ok && response.status !== 429) throw new Error(result.error ?? "Không thể đánh thức Worker.");
      setWakeMessage(result.message ?? (result.cooldownSeconds ? `Hãy chờ ${result.cooldownSeconds} giây.` : "Đã gửi lệnh đánh thức Worker."));
      window.setTimeout(() => void load(session, true), 1_200);
    } catch (reason) { setWakeMessage(reason instanceof Error ? reason.message : "Không thể đánh thức Worker."); }
    finally { setWaking(false); }
  };

  const emergencyRestart = async () => {
    if (!session || restarting) return;
    setRestarting(true); setEmergencyMessage(null);
    try {
      const response = await fetch(`/api/books/${bookId}/monitor/emergency`, { method: "POST", headers: headers(session), cache: "no-store" });
      const result = await response.json() as { error?: string; message?: string; recovered?: number; protectedRunning?: number };
      if (!response.ok) throw new Error(result.error ?? "Không thể khởi động lại luồng dịch.");
      setEmergencyMessage(result.message ?? "Đã khởi động lại luồng dịch an toàn.");
      setEmergencyOpen(false);
      window.setTimeout(() => void load(session, true), 1_200);
    } catch (reason) {
      setEmergencyMessage(reason instanceof Error ? reason.message : "Không thể khởi động lại luồng dịch.");
      setEmergencyOpen(false);
    } finally { setRestarting(false); }
  };

  const retryUnreadFailures = async () => {
    if (!session || batchRetrying) return;
    setBatchRetrying(true); setBatchRetryMessage(null);
    try {
      const response = await fetch(`/api/books/${bookId}/monitor/retry-unread`, { method: "POST", headers: headers(session), cache: "no-store" });
      const result = await response.json() as { error?: string; message?: string; recovered?: number };
      if (!response.ok && response.status !== 429) throw new Error(result.error ?? "Không thể retry các chương lỗi.");
      setBatchRetryMessage(result.message ?? result.error ?? "Đã kiểm tra hàng lỗi.");
      window.setTimeout(() => void load(session, true), 1_200);
    } catch (reason) { setBatchRetryMessage(reason instanceof Error ? reason.message : "Không thể retry các chương lỗi."); }
    finally { setBatchRetrying(false); }
  };

  const triggerCrawler = async () => {
    if (!session || crawlTriggering) return;
    setCrawlTriggering(true); setCrawlMessage(null);
    try {
      const response = await fetch(`/api/books/${bookId}/monitor/crawl`, { method: "POST", headers: headers(session), cache: "no-store" });
      const result = await response.json() as { error?: string; message?: string };
      if (!response.ok) throw new Error(result.error ?? "Không thể bắt đầu crawl.");
      setCrawlMessage(result.message ?? "Đã gửi yêu cầu crawl.");
      window.setTimeout(() => void load(session, true), 1_200);
    } catch (reason) {
      setCrawlMessage(reason instanceof Error ? reason.message : "Không thể bắt đầu crawl.");
    } finally { setCrawlTriggering(false); }
  };

  if (!supabase) return <main className="monitor-shell"><section className="monitor-empty"><WarningCircle size={28} /><h1>Supabase chưa được cấu hình</h1></section></main>;
  if (!session && authReady) return <main className="monitor-shell"><section className="monitor-empty"><WarningCircle size={28} /><h1>Đăng nhập để xem bảng trực</h1><Link href={`/books/${bookId}`} className="monitor-button">Mở trình đọc</Link></section></main>;
  if (loading && !monitor) return <main className="monitor-shell workspace-shell"><WorkspaceNav readerHref={`/books/${bookId}`} /><div className="monitor-skeleton" role="status" aria-label="Đang tải bảng theo dõi"><i /><i /><i /><i /></div></main>;
  if (!monitor) return <main className="monitor-shell"><section className="monitor-empty"><WarningCircle size={28} /><h1>Không thể mở bảng trực</h1><p>{error ?? "Dữ liệu chưa sẵn sàng."}</p><button className="monitor-button" onClick={() => void load(session)}>Thử lại</button></section></main>;

  const hasIssue = monitor.queue.stale > 0 || monitor.counts.failed > 0;
  const queueLabel = hasIssue ? "Cần kiểm tra" : monitor.counts.translating ? "Đang dịch" : monitor.queue.queued ? "Có chương đang chờ" : "Hàng dịch ổn định";
  const total = Object.values(monitor.counts).reduce((sum, count) => sum + count, 0);
  return <main className="monitor-shell workspace-shell">
    <WorkspaceNav readerHref={`/books/${bookId}`} />
    <header className="monitor-header">
      <div className="monitor-header__title">
        <h1>Theo dõi dịch</h1>
        <p className="monitor-book-title">{monitor.book.title}</p>
        <p>{loading ? "Đang làm mới…" : `Cập nhật ${timeFormatter.format(new Date(monitor.generatedAt))}`}</p>
      </div>
      <div className="monitor-header__actions">
        <button type="button" className="workspace-secondary" disabled={loading} onClick={() => void load(session)}><ArrowClockwise size={18} /> Làm mới</button>
        <div ref={actionsMenuRef} className="monitor-actions">
          <button type="button" className="workspace-secondary" aria-expanded={actionsOpen} aria-haspopup="menu" onClick={() => setActionsOpen((value) => !value)}>Xử lý hàng dịch <CaretDown size={16} /></button>
          {actionsOpen && (
            <div className="monitor-actions__panel" role="menu">
              <button type="button" role="menuitem" className="monitor-button monitor-button--quiet" disabled={batchRetrying || (!monitor.counts.failed && !monitor.queue.stale)} onClick={() => { setActionsOpen(false); void retryUnreadFailures(); }}>{batchRetrying ? "Đang xếp lại…" : "Thử lại chương lỗi"}</button>
              <button type="button" role="menuitem" className="monitor-button monitor-button--quiet" disabled={waking} onClick={() => { setActionsOpen(false); void wake(); }}>{waking ? "Đang gửi…" : "Đánh thức Worker"}</button>
              <button type="button" role="menuitem" className="monitor-button monitor-button--danger" disabled={restarting} onClick={() => { setActionsOpen(false); setEmergencyOpen(true); }}><WarningCircle size={17} /> Khôi phục luồng dịch</button>
            </div>
          )}
        </div>
      </div>
    </header>
    <dl className="monitor-overview">
      <div><dt>Đã dịch</dt><dd>{formatter.format(monitor.counts.ready)}<small> / {formatter.format(total)}</small></dd></div>
      <div><dt>Đang dịch</dt><dd>{formatter.format(monitor.counts.translating)}</dd></div>
      <div><dt>Đang chờ</dt><dd>{formatter.format(monitor.counts.queued)}</dd></div>
      <div><dt>Cần thử lại</dt><dd className={monitor.counts.failed ? "is-danger" : ""}>{formatter.format(monitor.counts.failed)}</dd></div>
    </dl>
    {wakeMessage && <p className="monitor-notice" role="status">{wakeMessage}</p>}
    {emergencyMessage && <p className="monitor-notice" role="status">{emergencyMessage}</p>}
    {batchRetryMessage && <p className="monitor-notice" role="status">{batchRetryMessage}</p>}
    {crawlMessage && <p className="monitor-notice" role="status">{crawlMessage}</p>}
    <section className={`monitor-status ${hasIssue ? "is-issue" : ""}`}><Pulse size={19} /><div><strong>{queueLabel}</strong><span>{monitor.queue.stale ? `${monitor.queue.stale} job không tiến triển quá 2 phút cần phục hồi.` : monitor.queue.active ? `${monitor.queue.active} job đang tồn tại; Worker sẽ chỉ lấy một stream mỗi lượt.` : monitor.counts.failed ? "Có chương dịch lỗi. Xem danh sách bên dưới." : "Không có tác vụ dịch đang chờ."}</span></div>{monitor.queue.oldestQueuedAt && <small>Job chờ lâu nhất: {relativeTime(monitor.queue.oldestQueuedAt)}</small>}</section>
    <section className="monitor-board">
      <div className="monitor-main">
        <section className="monitor-frame"><div className="monitor-frame__heading"><div><p className="monitor-kicker">Cần chú ý</p><h2>Chương chưa sẵn sàng</h2></div><span>{monitor.attention.length} hiển thị</span></div>{monitor.attention.length ? <div className="monitor-attention">{monitor.attention.map((chapter) => <Link key={chapter.id} href={`/books/${bookId}/chapters/${chapter.chapter_number ?? ""}`} className="monitor-attention__row"><div><strong>Chương {chapter.chapter_number ?? "—"}</strong><p>{chapter.title}</p>{(chapter.translation_error || chapter.jobError) && <small>{chapter.translation_error ?? chapter.jobError}</small>}</div><div><span className={`monitor-pill is-${chapter.translation_status}`}>{statusLabel(chapter.translation_status)}</span>{chapter.translation_status === "translating" && <b>{chapter.translation_progress}%</b>}<CaretRight size={16} /></div></Link>)}</div> : <div className="monitor-blank"><CheckCircle size={20} /> Không có chương đang chờ, đang dịch hoặc lỗi.</div>}</section>
        <section className="monitor-frame"><div className="monitor-frame__heading"><div><p className="monitor-kicker">Hàng đợi</p><h2>Luồng dịch gần đây</h2></div><span>{monitor.queue.queued} đang chờ</span></div>{monitor.jobs.length ? <ol className="monitor-job-list">{monitor.jobs.slice(0, 12).map((job) => <li key={job.id}><span className={`monitor-dot is-${job.status}`} /><div><strong>{job.chapter?.chapter_number ? `Chương ${job.chapter.chapter_number}` : "Chương không xác định"}</strong><p>{job.chapter?.title ?? "—"}</p></div><div className="monitor-job-list__meta"><span className={`monitor-pill is-${job.status}`}>{statusLabel(job.status)}</span><small>{job.attempts} lượt · {relativeTime(job.finished_at ?? job.locked_at ?? job.created_at)}</small></div>{job.error_message && <p className="monitor-job-list__error">{job.error_message}</p>}</li>)}</ol> : <div className="monitor-blank">Chưa có job dịch được ghi nhận cho bộ này.</div>}</section>
      </div>
      <aside className="monitor-aside">
        <section className="monitor-frame"><p className="monitor-kicker">AI hôm nay</p><h2>Ngân sách đã dùng</h2><dl className="monitor-metrics"><div><dt>Lượt gọi</dt><dd>{formatter.format(monitor.usage.request_count)}</dd></div><div><dt>Token provider trả về</dt><dd>{monitor.usage.token_usage_request_count ? formatter.format(monitor.usage.total_tokens) : "—"}</dd></div><div><dt>Ký tự nguồn</dt><dd>{formatter.format(monitor.usage.input_chars)}</dd></div><div><dt>Checkpoint đã khóa</dt><dd>{formatter.format(monitor.chunks.done)}</dd></div><div><dt>Checkpoint đang chạy</dt><dd>{formatter.format(monitor.chunks.running)}</dd></div><div><dt>Memory thuật ngữ</dt><dd>{formatter.format(monitor.memoryTerms)}</dd></div></dl><p className="monitor-help">Checkpoint đã khóa không bị gửi dịch lại khi Worker phục hồi. Token chỉ hiển thị khi provider có trả usage.</p></section>
        <section className="monitor-frame"><div className="monitor-frame__heading"><div><p className="monitor-kicker">Crawler</p><h2>Lần chạy gần đây</h2></div><button className="monitor-button monitor-button--quiet" disabled={crawlTriggering || monitor.crawlJobs.some((job) => job.status === "queued" || job.status === "running")} onClick={() => void triggerCrawler()}>{crawlTriggering ? "Đang xếp…" : monitor.crawlJobs.some((job) => job.status === "queued" || job.status === "running") ? "Đang crawl" : "Crawl chương mới"}</button></div>{monitor.crawlJobs.length ? <ul className="monitor-crawl-list">{monitor.crawlJobs.slice(0, 4).map((job) => <li key={job.id}><span className={`monitor-dot is-${job.status}`} /><div><strong>{statusLabel(job.status)} · {job.chapters_added} chương mới</strong><small>{job.kind} · {relativeTime(job.finished_at ?? job.created_at)}</small>{job.status === "done" && job.chapters_added === 0 && <small>Nguồn chưa có chương mới (hoặc các chương trả về đã tồn tại).</small>}{job.status === "running" && <small>Đã lưu được {job.chapters_added} chương; lượt crawl vẫn đang chạy.</small>}{job.error_message && <small>{job.error_message}</small>}</div></li>)}</ul> : <p className="monitor-help">Chưa có crawler job cho bộ này. Nút trên sẽ xếp một lượt crawl nguồn, không gọi AI.</p>}</section>
      </aside>
    </section>
    {error && <p className="monitor-error" role="alert">Lần làm mới gần nhất thất bại: {error}</p>}
    {emergencyOpen && <div className="monitor-dialog-scrim" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget && !restarting) setEmergencyOpen(false); }}>
      <section className="monitor-dialog" role="dialog" aria-modal="true" aria-labelledby="emergency-title" aria-describedby="emergency-description">
        <div className="monitor-dialog__mark"><WarningCircle size={24} weight="fill" /></div>
        <p className="monitor-kicker">Phục hồi có kiểm soát</p>
        <h2 id="emergency-title">Khởi động lại luồng dịch?</h2>
        <div id="emergency-description" className="monitor-dialog__copy">
          <p>Nút này chỉ xử lý chương hiện tại và số chương đọc trước đã cấu hình. Nó không tạo job cho toàn bộ truyện.</p>
          <ul>
            <li>Giữ nguyên chương và checkpoint đã dịch xong.</li>
            <li>Chỉ bỏ phần stream dở bị lỗi hoặc mất heartbeat.</li>
            <li>Không reset một Worker vẫn còn heartbeat khỏe.</li>
            <li>Đánh thức Worker đúng một lần và vẫn tuân thủ giới hạn AI hằng ngày.</li>
          </ul>
          <p className="monitor-dialog__warning">Nếu request cũ đã tới provider trước khi bị mất kết nối, provider vẫn có thể đã tính token cho phần đó.</p>
        </div>
        <div className="monitor-dialog__actions"><button className="monitor-button monitor-button--quiet" disabled={restarting} onClick={() => setEmergencyOpen(false)}>Hủy</button><button className="monitor-button monitor-button--confirm-danger" disabled={restarting} onClick={() => void emergencyRestart()}>{restarting ? "Đang phục hồi…" : "Khởi động lại an toàn"}</button></div>
      </section>
    </div>}
  </main>;
}
