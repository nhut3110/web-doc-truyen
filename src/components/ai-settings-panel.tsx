"use client";

import { BatteryLow, CaretLeft, CircleNotch, DownloadSimple, Key, Minus, Plus, Sparkle, TextAa, WarningCircle } from "@phosphor-icons/react";
import { WorkspaceNav } from "@/components/workspace-nav";
import { type Session } from "@supabase/supabase-js";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { readLastReaderPath, subscribeLastReaderPath } from "@/lib/reader-cache";
import { defaultReaderPreferences, readerColorPresets, readerFontOptions, readerFontStack, readerPreferencesServerSnapshot, readerPreferencesSnapshot, subscribeReaderPreferences, writeReaderPreferences, type ReaderPreferences } from "@/lib/reader-preferences";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import type { DeferredInstallPrompt } from "@/components/pwa-registration";

type AIBudget = { requestsUsed: number; requestsLimit: number; sourceCharsUsed: number; sourceCharsLimit: number; promptTokens: number; completionTokens: number; totalTokens: number; tokenUsageRequestCount: number; remainingSourceChars: number; reached: boolean };
type TranslationMode = "window" | "continuous";
type SettingsResponse = { configured: boolean; model: string | null; translationsPerCron: number; translationMode: TranslationMode; prefetchChapters: number; budget: AIBudget; error?: string };
type VaultProvider = { id: string; priority: number; baseUrl: string; model: string; enabled: boolean };

export function AISettingsPanel() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [section, setSection] = useState<"reader" | "translation" | "providers">("reader");
  const [notice, setNotice] = useState<string | null>(null);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [providerLoading, setProviderLoading] = useState(true);
  const [showProviderForm, setShowProviderForm] = useState(false);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [dailyRequestLimit, setDailyRequestLimit] = useState(12);
  const [dailyInputCharLimit, setDailyInputCharLimit] = useState(120_000);
  const [translationsPerCron, setTranslationsPerCron] = useState(1);
  const [translationMode, setTranslationMode] = useState<TranslationMode>("window");
  const [prefetchChapters, setPrefetchChapters] = useState(2);
  const [loading, setLoading] = useState(false);
  const [providerUrl, setProviderUrl] = useState("");
  const [providerKey, setProviderKey] = useState("");
  const [providerModels, setProviderModels] = useState<string[]>([]);
  const [providerModel, setProviderModel] = useState("");
  const [providerPriority, setProviderPriority] = useState(1);
  const [vaultProviders, setVaultProviders] = useState<VaultProvider[]>([]);
  const [installPrompt, setInstallPrompt] = useState<DeferredInstallPrompt | null>(() => typeof window === "undefined" ? null : window.__xianInstallPrompt ?? null);
  const [installed, setInstalled] = useState(() => typeof window !== "undefined" && (window.matchMedia("(display-mode: standalone)").matches || Boolean((navigator as Navigator & { standalone?: boolean }).standalone)));
  const readerHref = useSyncExternalStore(subscribeLastReaderPath, readLastReaderPath, () => "/");
  const readerPreferences = useSyncExternalStore(subscribeReaderPreferences, readerPreferencesSnapshot, readerPreferencesServerSnapshot);

  function updateReaderPreferences(next: ReaderPreferences) {
    writeReaderPreferences(next);
  }

  useEffect(() => {
    if (!supabase) return;
    const { data: listener } = supabase.auth.onAuthStateChange((_, nextSession) => {
      setSession(nextSession);
      setAuthReady(true);
    });
    return () => listener.subscription.unsubscribe();
  }, [supabase]);

  useEffect(() => {
    const update = () => setInstallPrompt(window.__xianInstallPrompt ?? null);
    const installedApp = () => {
      setInstalled(true);
      setInstallPrompt(null);
    };
    window.addEventListener("xian-installable", update);
    window.addEventListener("xian-installed", installedApp);
    return () => {
      window.removeEventListener("xian-installable", update);
      window.removeEventListener("xian-installed", installedApp);
    };
  }, []);

  async function installApp() {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === "accepted") setInstalled(true);
    setInstallPrompt(null);
  }

  async function loadAISettings(token: string) {
    setLoading(true);
    setNotice(null);
    try {
      const headers = { authorization: `Bearer ${token}` };
      const configResponse = await fetch("/api/settings/ai", { headers });
      const config = await configResponse.json() as SettingsResponse;
      if (!configResponse.ok) throw new Error(config.error ?? "Không thể tải AI Settings.");
      setSettings(config);
      setModel(config.model ?? "");
      setDailyRequestLimit(config.budget.requestsLimit);
      setDailyInputCharLimit(config.budget.sourceCharsLimit);
      setTranslationsPerCron(config.translationsPerCron);
      setTranslationMode(config.translationMode);
      setPrefetchChapters(config.prefetchChapters);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Đã xảy ra lỗi.");
    } finally {
      setLoading(false);
    }
  }

  async function loadLegacyModels() {
    if (!session || modelsLoading || models.length) return;
    setModelsLoading(true);
    try {
      const response = await fetch("/api/settings/ai/models", { headers: { authorization: `Bearer ${session.access_token}` } });
      const payload = await response.json() as { models?: string[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Không thể lấy danh sách model.");
      setModels(payload.models ?? []);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể lấy danh sách model.");
    } finally {
      setModelsLoading(false);
    }
  }

  useEffect(() => {
    if (!session) return;
    const timer = window.setTimeout(() => void loadAISettings(session.access_token), 0);
    return () => window.clearTimeout(timer);
  }, [session]);

  async function saveAISettings() {
    if (!session || !settings) return;
    setLoading(true);
    setNotice(null);
    try {
      const response = await fetch("/api/settings/ai", {
        method: "PUT",
        headers: { "content-type": "application/json", authorization: `Bearer ${session.access_token}` },
        body: JSON.stringify({ model, dailyRequestLimit, dailyInputCharLimit, translationsPerCron, translationMode, prefetchChapters }),
      });
      const payload = await response.json() as { error?: string };
      if (!response.ok) throw new Error(payload.error ?? "Không thể lưu model.");
      await loadAISettings(session.access_token);
      setNotice("Đã lưu cài đặt dịch. Các chương mới sẽ dùng chế độ này.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Đã xảy ra lỗi.");
    } finally {
      setLoading(false);
    }
  }

  const providerRequest = useCallback(async (body: Record<string, unknown>) => {
    if (!session) throw new Error("Bạn cần đăng nhập.");
    const response = await fetch("/api/settings/providers", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${session.access_token}` }, body: JSON.stringify(body) });
    const payload = await response.json() as { models?: string[]; providers?: VaultProvider[]; error?: string };
    if (!response.ok) throw new Error(payload.error ?? "Không thể kết nối provider.");
    return payload;
  }, [session]);
  async function probeProvider() {
    try {
      setLoading(true);
      setNotice(null);
      const result = await providerRequest({ action: "probe", baseUrl: providerUrl, apiKey: providerKey });
      setProviderModels(result.models ?? []);
      setProviderModel(result.models?.[0] ?? "");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể tải model.");
    } finally {
      setLoading(false);
    }
  }
  async function saveProvider() {
    try {
      setLoading(true);
      setNotice(null);
      await providerRequest({ action: "save", baseUrl: providerUrl, apiKey: providerKey, model: providerModel, priority: providerPriority });
      setProviderKey("");
      setProviderModels([]);
      setShowProviderForm(false);
      const result = await providerRequest({ action: "list" });
      setVaultProviders(result.providers ?? []);
      setNotice("Đã lưu provider an toàn trong vault.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể lưu provider.");
    } finally {
      setLoading(false);
    }
  }
  async function setProviderEnabled(provider: VaultProvider, enabled: boolean) {
    try {
      setLoading(true);
      setNotice(null);
      await providerRequest({ action: "set-enabled", providerId: provider.id, enabled });
      const result = await providerRequest({ action: "list" });
      setVaultProviders(result.providers ?? []);
      setNotice(enabled ? "Đã bật provider." : "Đã tắt provider. Worker sẽ bỏ qua nó.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể cập nhật provider.");
    } finally {
      setLoading(false);
    }
  }
  async function changeProviderPriority(provider: VaultProvider, priority: number) {
    if (priority === provider.priority) return;
    try {
      setLoading(true);
      setNotice(null);
      await providerRequest({ action: "set-priority", providerId: provider.id, priority });
      const result = await providerRequest({ action: "list" });
      setVaultProviders(result.providers ?? []);
      setNotice(`${priority === 1 ? "Đã đặt làm Provider chính" : `Đã chuyển thành Fallback ${priority - 1}`}. Thứ tự chỉ đổi vì bạn vừa chỉnh Settings.`);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể đổi ưu tiên provider.");
    } finally {
      setLoading(false);
    }
  }
  async function deleteProvider(provider: VaultProvider) {
    if (!window.confirm(`Xóa ${provider.priority === 1 ? "Provider chính" : `Fallback ${provider.priority - 1}`}? API key mã hóa của provider này sẽ không thể khôi phục.`)) return;
    try {
      setLoading(true);
      setNotice(null);
      await providerRequest({ action: "delete", providerId: provider.id });
      const result = await providerRequest({ action: "list" });
      setVaultProviders(result.providers ?? []);
      setNotice("Đã xóa provider khỏi vault.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Không thể xóa provider.");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    if (!session) return;
    let active = true;
    void providerRequest({ action: "list" }).then((result) => {
      if (active) { setVaultProviders(result.providers ?? []); setProviderError(null); }
    }).catch((error) => {
      if (active) setProviderError(error instanceof Error ? error.message : "Không thể tải provider.");
    }).finally(() => { if (active) setProviderLoading(false); });
    return () => { active = false; };
  }, [session, providerRequest]);

  if (!supabase) return <ConfigHint />;
  if (authReady && !session) {
    return <main className="min-h-[100dvh] bg-[var(--paper)] px-5 py-8 md:px-10 md:py-12"><div className="mx-auto max-w-2xl"><Link href={readerHref} className="inline-flex items-center gap-2 text-sm font-medium text-[var(--muted)] transition hover:text-[var(--jade)]"><CaretLeft size={18} /> Về không gian đọc</Link><section className="mt-10 rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-6"><div className="flex items-center gap-3"><span className="grid size-10 place-items-center rounded-xl bg-[var(--jade-soft)] text-[var(--jade)]"><Key size={20} /></span><div><h2 className="font-semibold">Đăng nhập để mở Settings</h2><p className="mt-1 text-sm text-[var(--muted)]">Đăng nhập ở trang đọc bằng email và mật khẩu, rồi quay lại đây.</p></div></div><Link href={readerHref} className="mt-7 inline-flex rounded-xl bg-[var(--jade)] px-4 py-2.5 text-sm font-semibold text-white">Về trang đăng nhập</Link></section></div></main>;
  }

  const tabs = [
    { id: "reader", label: "Đọc truyện", icon: TextAa },
    { id: "translation", label: "Dịch AI", icon: Sparkle },
    { id: "providers", label: "Provider", icon: Key },
  ] as const;

  return (
    <main className="settings-shell workspace-shell">
      <WorkspaceNav active="settings" readerHref={readerHref} />
      <div className="settings-content">
        <header className="workspace-heading"><h1>Cài đặt</h1><p>Giao diện đọc, ngân sách dịch và provider.</p></header>
        <nav className="workspace-tabs" aria-label="Nhóm cài đặt">
          {tabs.map(({ id, label, icon: Icon }) => <button key={id} type="button" aria-pressed={section === id} onClick={() => { setSection(id); setNotice(null); }}><Icon size={18} />{label}</button>)}
        </nav>
        {notice && <p className="workspace-feedback" role="status">{notice}</p>}

        <section hidden={section !== "reader"} className="settings-panel">
          <div className="flex items-start gap-3"><span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--jade-soft)] text-[var(--jade)]"><TextAa size={21} weight="bold" /></span><div><h2 className="font-semibold">Chữ trong trang đọc</h2><p className="mt-1 text-sm leading-6 text-[var(--muted)]">Lựa chọn được lưu riêng trên thiết bị này.</p></div></div>
          <div className="mt-8 flex items-center justify-between"><label htmlFor="reader-font-size" className="text-sm font-medium">Cỡ chữ</label><output htmlFor="reader-font-size" className="text-sm font-semibold text-[var(--jade)]">{readerPreferences.fontSize}px</output></div>
          <div className="mt-4 grid grid-cols-[2.75rem_1fr_2.75rem] items-center gap-3"><button type="button" aria-label="Giảm cỡ chữ" disabled={readerPreferences.fontSize <= 16} onClick={() => updateReaderPreferences({ ...readerPreferences, fontSize: readerPreferences.fontSize - 1 })} className="grid size-11 place-items-center rounded-xl border border-[var(--line)] text-[var(--muted)] transition hover:border-[var(--jade)] hover:text-[var(--jade)] active:scale-[.97] disabled:opacity-35"><Minus size={17} weight="bold" /></button><input id="reader-font-size" type="range" min="16" max="28" step="1" value={readerPreferences.fontSize} onChange={(event) => updateReaderPreferences({ ...readerPreferences, fontSize: Number(event.target.value) })} className="w-full accent-[var(--jade)]" /><button type="button" aria-label="Tăng cỡ chữ" disabled={readerPreferences.fontSize >= 28} onClick={() => updateReaderPreferences({ ...readerPreferences, fontSize: readerPreferences.fontSize + 1 })} className="grid size-11 place-items-center rounded-xl border border-[var(--line)] text-[var(--muted)] transition hover:border-[var(--jade)] hover:text-[var(--jade)] active:scale-[.97] disabled:opacity-35"><Plus size={17} weight="bold" /></button></div>
          <div className="mt-8"><p className="text-sm font-medium">Kiểu chữ</p><div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3">{readerFontOptions.map((option) => <button key={option.id} type="button" onClick={() => updateReaderPreferences({ ...readerPreferences, font: option.id })} className={`rounded-xl border px-3 py-3 text-sm transition active:scale-[.98] ${readerPreferences.font === option.id ? "border-[var(--jade)] bg-[var(--jade-soft)] text-[var(--jade)]" : "border-[var(--line)] text-[var(--muted)] hover:border-[var(--jade)]"}`} style={{ fontFamily: option.stack }}>{option.label}</button>)}</div></div>
          <label className="mt-8 flex cursor-pointer items-start gap-3 rounded-xl border border-[var(--line)] p-4">
            <input type="checkbox" checked={readerPreferences.dataSaver} onChange={(event) => updateReaderPreferences({ ...readerPreferences, dataSaver: event.target.checked })} className="mt-1 size-4 accent-[var(--jade)]" />
            <span><span className="flex items-center gap-2 text-sm font-medium"><BatteryLow size={18} /> Tiết kiệm 5G & pin</span><span className="mt-1 block text-xs leading-5 text-[var(--muted)]">Giữ cache 6 chương trên máy, chỉ tải bản dịch khi đã có, cache trước tối đa 1 chương và poll chậm hơn. Khi app ở nền, mọi polling dừng lại.</span></span>
          </label>
          <label className="mt-3 flex cursor-pointer items-start gap-3 rounded-xl border border-[var(--line)] p-4">
            <input type="checkbox" checked={readerPreferences.tapToScroll} onChange={(event) => updateReaderPreferences({ ...readerPreferences, tapToScroll: event.target.checked })} className="mt-1 size-4 accent-[var(--jade)]" />
            <span><span className="text-sm font-medium">Chạm để cuộn trên desktop</span><span className="mt-1 block text-xs leading-5 text-[var(--muted)]">Chạm/click vào nội dung trống để cuộn mượt một đoạn. Nhấn giữ sẽ tự cuộn chậm; <kbd className="rounded border border-[var(--line)] px-1">Space</kbd> tiến và <kbd className="rounded border border-[var(--line)] px-1">Shift</kbd> + <kbd className="rounded border border-[var(--line)] px-1">Space</kbd> lùi.</span></span>
          </label>
          <div className="mt-3 rounded-xl border border-[var(--line)] p-4">
            <div className="flex items-center justify-between gap-4">
              <div><p className="text-sm font-medium">Màu không gian đọc</p><p className="mt-1 text-xs leading-5 text-[var(--muted)]">Chọn nhanh preset hoặc tự phối màu, lưu trên thiết bị này.</p></div>
              <button type="button" onClick={() => updateReaderPreferences({ ...readerPreferences, backgroundColor: defaultReaderPreferences.backgroundColor, textColor: defaultReaderPreferences.textColor })} className="text-xs font-medium text-[var(--jade)]">Khôi phục mặc định</button>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {readerColorPresets.map((preset) => {
                const active = readerPreferences.backgroundColor.toLowerCase() === preset.backgroundColor && readerPreferences.textColor.toLowerCase() === preset.textColor;
                return (
                  <button key={preset.id} type="button" onClick={() => updateReaderPreferences({ ...readerPreferences, backgroundColor: preset.backgroundColor, textColor: preset.textColor })} className={`flex items-center gap-2 rounded-xl border px-3 py-2.5 text-xs font-medium transition active:scale-[.98] ${active ? "border-[var(--jade)] bg-[var(--jade-soft)] text-[var(--jade)]" : "border-[var(--line)] text-[var(--ink)] hover:border-[var(--jade)]"}`}>
                    <span className="size-4 shrink-0 rounded-full border border-[var(--line)]" style={{ backgroundColor: preset.backgroundColor }} />
                    <span>{preset.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3"><label className="grid gap-2 text-sm font-medium">Nền<input type="color" aria-label="Màu nền trang đọc" value={readerPreferences.backgroundColor} onChange={(event) => updateReaderPreferences({ ...readerPreferences, backgroundColor: event.target.value })} className="h-11 w-full cursor-pointer rounded-lg border border-[var(--line)] bg-transparent p-1" /></label><label className="grid gap-2 text-sm font-medium">Chữ<input type="color" aria-label="Màu chữ trang đọc" value={readerPreferences.textColor} onChange={(event) => updateReaderPreferences({ ...readerPreferences, textColor: event.target.value })} className="h-11 w-full cursor-pointer rounded-lg border border-[var(--line)] bg-transparent p-1" /></label></div>
            <p className="mt-4 rounded-xl border border-[var(--line)] px-5 py-4 leading-8" style={{ backgroundColor: readerPreferences.backgroundColor, color: readerPreferences.textColor, fontFamily: readerFontStack(readerPreferences.font), fontSize: `${readerPreferences.fontSize}px` }}>Gió đêm lướt qua biển mây, ánh kiếm soi sáng con đường trường sinh.</p>
          </div>
        </section>

        <section hidden={section !== "reader"} className="settings-panel"><div className="flex items-start gap-3"><span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--jade-soft)] text-[var(--jade)]"><DownloadSimple size={20} weight="bold" /></span><div><h2 className="font-semibold">Cài Tàng Thư Các</h2><p className="mt-1 text-sm leading-6 text-[var(--muted)]">Mở như một app riêng từ Home Screen, giữ app shell để vào lại nhanh hơn khi mạng yếu.</p></div></div>{installed ? <p className="mt-6 text-sm font-medium text-[var(--jade)]">Đã cài trên thiết bị này.</p> : installPrompt ? <button onClick={() => void installApp()} className="mt-6 inline-flex items-center gap-2 rounded-xl bg-[var(--jade)] px-4 py-2.5 text-sm font-semibold text-white active:scale-[.98]"><DownloadSimple size={18} /> Cài lên màn hình chính</button> : <p className="mt-6 text-xs leading-5 text-[var(--muted)]">Trên iPhone/iPad: mở menu Chia sẻ của Safari, chọn “Thêm vào Màn hình chính”. Trên Chrome/Android, nút cài sẽ xuất hiện khi trình duyệt cho phép.</p>}</section>

        <section hidden={section !== "translation"} className="settings-panel" aria-busy={loading || !authReady}>
          <div className="flex items-start gap-3"><span className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--jade-soft)] text-[var(--jade)]"><Sparkle size={20} weight="fill" /></span><div><h2 className="font-semibold">Ngân sách & nhịp dịch</h2><p className="mt-1 text-sm leading-6 text-[var(--muted)]">Giới hạn này áp dụng cho mọi provider của bạn. Provider và model được chọn ở vault bên dưới.</p></div></div>
          {!settings && (loading || !authReady) && <div className="workspace-placeholder mt-5" role="status" aria-label="Đang tải ngân sách" />}
          {!settings && !loading && authReady && session && <button type="button" className="workspace-secondary mt-5" onClick={() => void loadAISettings(session.access_token)}>Tải lại ngân sách</button>}
          {settings && <AIBudgetPanel budget={settings.budget} dailyRequestLimit={dailyRequestLimit} dailyInputCharLimit={dailyInputCharLimit} translationsPerCron={translationsPerCron} translationMode={translationMode} prefetchChapters={prefetchChapters} setDailyRequestLimit={setDailyRequestLimit} setDailyInputCharLimit={setDailyInputCharLimit} setTranslationsPerCron={setTranslationsPerCron} setTranslationMode={setTranslationMode} setPrefetchChapters={setPrefetchChapters} disabled={loading} />}
          {settings?.configured && <details className="settings-advanced" onToggle={(event) => { if (event.currentTarget.open) void loadLegacyModels(); }}><summary>Model mặc định cũ</summary><label className="mt-8 block text-sm font-medium">Model <span className="font-normal text-[var(--muted)]">(không bắt buộc)</span></label><select value={model} onChange={(event) => setModel(event.target.value)} disabled={loading || modelsLoading} className="mt-2 w-full rounded-xl border border-[var(--line)] bg-transparent px-4 py-3 outline-none focus:border-[var(--jade)] focus:ring-2 focus:ring-[var(--jade-soft)]"><option value="">Chỉ dùng Provider vault</option>{model && !models.includes(model) && <option value={model}>{model}</option>}{models.map((item) => <option value={item} key={item}>{item}</option>)}</select><p className="mt-2 text-xs leading-5 text-[var(--muted)]">Chỉ giữ lại để tương thích cấu hình cũ. Khi vault có Provider chính, Worker luôn ưu tiên vault.</p></details>}
          <button type="button" onClick={saveAISettings} disabled={loading || !settings} className="mt-6 inline-flex items-center gap-2 rounded-xl bg-[var(--jade)] px-4 py-2.5 text-sm font-semibold text-white active:scale-[.98] disabled:opacity-50">{loading && <CircleNotch className="animate-spin" size={16} />} Lưu ngân sách dịch</button>
        </section>
        <section hidden={section !== "providers"} className="settings-panel">
          <div className="settings-panel__heading">
            <div><h2 className="font-semibold">Provider dịch</h2><p className="mt-1 text-sm text-[var(--muted)]">Quản lý model chính và các provider dự phòng.</p></div>
            <button type="button" className="workspace-secondary" aria-expanded={showProviderForm} onClick={() => setShowProviderForm((value) => !value)}>{showProviderForm ? "Đóng biểu mẫu" : "Thêm provider"}</button>
          </div>
          {providerError && <p role="alert" className="workspace-feedback">{providerError}</p>}
          {providerLoading ? <div className="workspace-placeholder mt-5" role="status" aria-label="Đang tải provider" /> : !providerError && !vaultProviders.length && <p className="mt-5 text-sm text-[var(--muted)]">Chưa có provider trong vault.</p>}
          <div hidden={!showProviderForm} className="settings-provider-form mt-5 gap-4">
            <label className="grid gap-2 text-sm font-medium">Base URL<input value={providerUrl} onChange={(event) => { setProviderUrl(event.target.value); setProviderModels([]); }} placeholder="https://api.example.com/v1" autoComplete="url" className="rounded-xl border border-[var(--line)] bg-transparent px-4 py-3 font-normal outline-none focus:border-[var(--jade)]" /></label>
            <label className="grid gap-2 text-sm font-medium">API key<input value={providerKey} onChange={(event) => { setProviderKey(event.target.value); setProviderModels([]); }} type="password" placeholder="Nhập key để kết nối" autoComplete="off" className="rounded-xl border border-[var(--line)] bg-transparent px-4 py-3 font-normal outline-none focus:border-[var(--jade)]" /></label>
            <button type="button" disabled={loading || !providerUrl || !providerKey} onClick={() => void probeProvider()} className="inline-flex w-fit items-center gap-2 rounded-xl bg-[var(--jade)] px-4 py-2.5 text-sm font-semibold text-white transition active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-50">{loading && <CircleNotch className="animate-spin" size={16} />}{loading ? "Đang kiểm tra…" : "Kết nối & tải model"}</button>
            {providerModels.length > 0 && <div className="grid gap-4 rounded-xl border border-[var(--line)] p-4 sm:grid-cols-2"><label className="grid gap-2 text-sm font-medium">Model<select value={providerModel} onChange={(event) => setProviderModel(event.target.value)} className="rounded-xl border border-[var(--line)] bg-transparent px-3 py-2.5 font-normal outline-none focus:border-[var(--jade)]">{providerModels.map((item) => <option value={item} key={item}>{item}</option>)}</select></label><label className="grid gap-2 text-sm font-medium">Vai trò<select value={providerPriority} onChange={(event) => setProviderPriority(Number(event.target.value))} className="rounded-xl border border-[var(--line)] bg-transparent px-3 py-2.5 font-normal outline-none focus:border-[var(--jade)]"><option value={1}>Provider chính</option><option value={2}>Fallback 1</option><option value={3}>Fallback 2</option></select></label><button type="button" disabled={loading || !providerModel} onClick={() => void saveProvider()} className="sm:col-span-2 inline-flex w-fit items-center gap-2 rounded-xl border border-[var(--jade)] px-4 py-2.5 text-sm font-semibold text-[var(--jade)] transition hover:bg-[var(--jade-soft)] active:scale-[.98] disabled:cursor-not-allowed disabled:opacity-50">Lưu vào vault</button></div>}
          </div>
          {vaultProviders.length > 0 && <div className="mt-6 border-t border-[var(--line)] pt-5"><p className="text-sm font-medium">Thứ tự đang dùng</p><div className="mt-3 grid gap-2">{vaultProviders.map((item) => <div key={item.id} className={`rounded-xl border px-4 py-3 text-sm ${item.enabled ? "border-[var(--line)] bg-[var(--paper)]" : "border-dashed border-[var(--line)] opacity-60"}`}><div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium">{item.priority === 1 ? "Provider chính" : `Fallback ${item.priority - 1}`}{!item.enabled && <span className="ml-2 text-xs font-normal text-[var(--muted)]">Đã tắt</span>}</span><span className="truncate text-[var(--muted)]">{item.baseUrl.replace(/^https?:\/\//, "")} · {item.model}</span></div><div className="mt-3 flex flex-wrap items-center gap-2"><label className="flex items-center gap-2 text-xs text-[var(--muted)]">Ưu tiên<select aria-label={`Ưu tiên ${item.model}`} disabled={loading} value={item.priority} onChange={(event) => void changeProviderPriority(item, Number(event.target.value))} className="rounded-lg border border-[var(--line)] bg-transparent px-2 py-1.5 text-xs text-[var(--ink)] outline-none focus:border-[var(--jade)]"><option value={1}>Provider chính</option><option value={2}>Fallback 1</option><option value={3}>Fallback 2</option></select></label><button type="button" disabled={loading} onClick={() => void setProviderEnabled(item, !item.enabled)} className="rounded-lg border border-[var(--line)] px-3 py-1.5 text-xs font-medium transition hover:border-[var(--jade)] hover:text-[var(--jade)] disabled:opacity-50">{item.enabled ? "Tắt" : "Bật lại"}</button><button type="button" disabled={loading} onClick={() => void deleteProvider(item)} className="rounded-lg border border-red-500/30 px-3 py-1.5 text-xs font-medium text-red-500 transition hover:bg-red-500/10 disabled:opacity-50">Xóa</button></div></div>)}</div><p className="mt-3 text-xs leading-5 text-[var(--muted)]">Worker luôn bắt đầu bằng Provider chính. Fallback chỉ dùng tạm nếu Primary chưa mở stream; thứ tự chỉ đổi khi bạn đổi selector này.</p></div>}
        </section>
      </div>
    </main>
  );
}

function AIBudgetPanel({ budget, dailyRequestLimit, dailyInputCharLimit, translationsPerCron, translationMode, prefetchChapters, setDailyRequestLimit, setDailyInputCharLimit, setTranslationsPerCron, setTranslationMode, setPrefetchChapters, disabled }: { budget: AIBudget; dailyRequestLimit: number; dailyInputCharLimit: number; translationsPerCron: number; translationMode: TranslationMode; prefetchChapters: number; setDailyRequestLimit: (value: number) => void; setDailyInputCharLimit: (value: number) => void; setTranslationsPerCron: (value: number) => void; setTranslationMode: (value: TranslationMode) => void; setPrefetchChapters: (value: number) => void; disabled: boolean }) {
  const usagePercent = Math.min(100, Math.max((budget.sourceCharsUsed / Math.max(budget.sourceCharsLimit, 1)) * 100, (budget.requestsUsed / Math.max(budget.requestsLimit, 1)) * 100));
  const nearLimit = usagePercent >= 80;
  const number = (value: number) => value.toLocaleString("vi-VN");
  return <div className={`mt-7 rounded-2xl border p-4 ${budget.reached ? "border-amber-500/40 bg-amber-500/10" : "border-[var(--line)] bg-[var(--paper)]"}`}>
    <div className="flex items-center justify-between gap-4"><p className="text-sm font-semibold">Ngân sách AI hôm nay</p><span className={`text-xs font-semibold ${budget.reached ? "text-amber-500" : "text-[var(--muted)]"}`}>{budget.reached ? "Đã chạm giới hạn" : `${Math.round(usagePercent)}% đã dùng`}</span></div>
    <div className="mt-3 h-2 overflow-hidden rounded-full bg-[var(--line)]"><div className={`h-full rounded-full transition-[width] duration-500 ${budget.reached ? "bg-amber-500" : nearLimit ? "bg-amber-400" : "bg-[var(--jade)]"}`} style={{ width: `${usagePercent}%` }} /></div>
    <div className="mt-4 grid gap-2 text-sm sm:grid-cols-2"><p><span className="text-[var(--muted)]">Lượt gọi AI (checkpoint)</span><br /><strong>{number(budget.requestsUsed)} / {number(budget.requestsLimit)}</strong></p><p><span className="text-[var(--muted)]">Ký tự nguồn ước tính</span><br /><strong>{number(budget.sourceCharsUsed)} / {number(budget.sourceCharsLimit)}</strong></p><p><span className="text-[var(--muted)]">Token đầu vào thực tế</span><br /><strong>{number(budget.promptTokens)}</strong></p><p><span className="text-[var(--muted)]">Token đầu ra thực tế</span><br /><strong>{number(budget.completionTokens)}</strong></p><p className="sm:col-span-2"><span className="text-[var(--muted)]">Tổng token thực tế</span><br /><strong>{number(budget.totalTokens)}</strong>{budget.tokenUsageRequestCount > 0 ? <small className="ml-2 font-normal text-[var(--muted)]">từ {number(budget.tokenUsageRequestCount)} checkpoint được provider báo usage</small> : <small className="ml-2 font-normal text-[var(--muted)]">Provider chưa trả usage qua stream</small>}</p></div>
    {budget.reached && <p className="mt-4 flex gap-2 text-xs leading-5 text-amber-600 dark:text-amber-400"><WarningCircle size={16} className="mt-0.5 shrink-0" /> Hàng dịch được giữ nguyên. Lưu Settings sau khi tăng giới hạn sẽ đánh thức lại ngay, không cần chờ đến ngày mai.</p>}
    <fieldset className="mt-5"><legend className="text-sm font-semibold">Cách dịch trước</legend><div className="mt-3 grid gap-3"><div className={`rounded-xl border p-3 transition ${translationMode === "window" ? "border-[var(--jade)] bg-[var(--jade-soft)]" : "border-[var(--line)]"}`}><label className="flex items-center gap-2 text-sm font-medium"><input type="radio" name="translation-mode" checked={translationMode === "window"} disabled={disabled} onChange={() => setTranslationMode("window")} /> Dịch trước N chương</label><span className="mt-1 block text-xs leading-5 text-[var(--muted)]">Khi đọc chương hiện tại, chỉ giữ tối đa N chương kế tiếp trong hàng dịch.</span>{translationMode === "window" && <label className="mt-3 block text-sm font-medium">Số chương dịch trước<input aria-label="Số chương dịch trước" type="number" min="1" max="5" step="1" value={prefetchChapters} disabled={disabled} onChange={(event) => setPrefetchChapters(Number(event.target.value))} className="mt-2 w-full rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 py-2.5 font-normal outline-none focus:border-[var(--jade)]" /></label>}</div><div className={`rounded-xl border p-3 transition ${translationMode === "continuous" ? "border-[var(--jade)] bg-[var(--jade-soft)]" : "border-[var(--line)]"}`}><label className="flex items-center gap-2 text-sm font-medium"><input type="radio" name="translation-mode" checked={translationMode === "continuous"} disabled={disabled} onChange={() => setTranslationMode("continuous")} /> Dịch liên tục</label><span className="mt-1 block text-xs leading-5 text-[var(--muted)]">Sau khi bắt đầu, Worker dịch tuần tự đến khi hết chương, chạm ngân sách ngày, hoặc gặp chương lỗi cần bạn thử lại.</span></div></div></fieldset>
    <div className="mt-5 grid gap-4 sm:grid-cols-2"><label className="text-sm font-medium">Lượt gọi AI/ngày<input aria-label="Lượt gọi AI mỗi ngày" type="number" min="1" max="2147483647" step="1" value={dailyRequestLimit} disabled={disabled} onChange={(event) => setDailyRequestLimit(Number(event.target.value))} className="mt-2 w-full rounded-xl border border-[var(--line)] bg-transparent px-3 py-2.5 font-normal outline-none focus:border-[var(--jade)]" /></label><label className="text-sm font-medium">Ngân sách ký tự/ngày<input aria-label="Ngân sách ký tự mỗi ngày" type="number" min="1000" max="5000000" step="1000" value={dailyInputCharLimit} disabled={disabled} onChange={(event) => setDailyInputCharLimit(Number(event.target.value))} className="mt-2 w-full rounded-xl border border-[var(--line)] bg-transparent px-3 py-2.5 font-normal outline-none focus:border-[var(--jade)]" /></label></div>
    <label className="mt-4 block text-sm font-medium">Cường độ dịch mỗi 5 phút<input aria-label="Cường độ Worker mỗi 5 phút" type="number" min="1" max="5" step="1" value={translationsPerCron} disabled={disabled} onChange={(event) => setTranslationsPerCron(Number(event.target.value))} className="mt-2 w-full rounded-xl border border-[var(--line)] bg-transparent px-3 py-2.5 font-normal outline-none focus:border-[var(--jade)]" /></label>
    <p className="mt-3 text-xs leading-5 text-[var(--muted)]">Nhập mức 1–5. Các stream vẫn được chạy tuần tự, không đồng thời, để tránh Worker bị treo; relay tiếp tục checkpoint kế tiếp ngay khi phần trước đã lưu an toàn.</p>
    <p className="mt-3 text-xs leading-5 text-[var(--muted)]">Mỗi chương dài được stream theo nhiều checkpoint để tránh timeout, nên “lượt gọi AI” không đồng nghĩa số chương. Token chỉ được ghi khi provider gửi usage trong event stream cuối; quota an toàn vẫn kiểm tra trước mỗi checkpoint. Cả hai ngân sách reset lúc 00:00 giờ Việt Nam.</p>
  </div>;
}

function ConfigHint() {
  return <section className="mt-10 rounded-2xl border border-[var(--line)] bg-[var(--panel)] p-6"><h2 className="font-semibold">Thiếu cấu hình Supabase public</h2><p className="mt-2 text-sm leading-6 text-[var(--muted)]">Thêm NEXT_PUBLIC_SUPABASE_URL và NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY trên Vercel rồi deploy lại.</p></section>;
}
