import { NextRequest, NextResponse } from "next/server";
import { load } from "cheerio";
import { restore85NovelChapterOrder } from "@/lib/85novel-order";

type CrawledChapter = { externalId: string; number: number | null; title: string; novelTitle: string; sourceUrl: string; sourceText: string; nextUrl: string | null };
type CrawlAttempt = { source: string; stage: "fetch" | "parse"; host: string; path: string; status?: number; durationMs: number; responseBytes?: number; contentType?: string; error?: string };
class CrawlBridgeError extends Error {
  constructor(message: string, readonly attempts: CrawlAttempt[]) { super(message); }
}
const XSW_HOSTS = new Set(["m.xsw.tw", "www.xsw.tw"]);
const HONGMENG_XSW_INDEX = "https://m.xsw.tw/1713265/page-1-1.html";
const PIAOTIA_HOSTS = new Set(["www.piaotia.com", "piaotia.com"]);
const BACKUP_HOST = "www.85novel.com";
const BACKUP_INDEX_URL = `https://${BACKUP_HOST}/book/2500946.html`;
const MIN_85NOVEL_CHAPTER_CHARS = 1_200;

export async function GET(request: NextRequest) {
  const secret = process.env.CRAWL_BRIDGE_SECRET;
  if (!secret || request.headers.get("x-crawl-bridge-secret") !== secret) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    if (request.nextUrl.searchParams.get("sourceLatest") === "xsw" || request.nextUrl.searchParams.get("sourceChapter") === "xsw") {
      const number = request.nextUrl.searchParams.get("sourceChapter") === "xsw" ? Number(request.nextUrl.searchParams.get("number")) : null;
      if (number !== null && (!Number.isInteger(number) || number < 1)) return NextResponse.json({ error: "Số chương XSW không hợp lệ." }, { status: 400 });
      return NextResponse.json(await lookupHongmengXsw(number), { headers: { "cache-control": "no-store" } });
    }
    const backupRequest = request.nextUrl.searchParams.get("backup");
    if (backupRequest === "hongmeng") {
      const latest = request.nextUrl.searchParams.get("latest") === "1";
      const number = Number(request.nextUrl.searchParams.get("number"));
      if (!latest && (!Number.isInteger(number) || number < 1)) return NextResponse.json({ error: "Số chương backup không hợp lệ." }, { status: 400 });
      return NextResponse.json(await lookup85Novel(latest ? null : number), { headers: { "cache-control": "no-store" } });
    }
    if (request.nextUrl.searchParams.get("sourceLatest") === "piaotia") {
      return NextResponse.json(await lookupPiaotiaLatest(), { headers: { "cache-control": "no-store" } });
    }
    if (request.nextUrl.searchParams.get("sourceChapter") === "piaotia") {
      const number = Number(request.nextUrl.searchParams.get("number"));
      if (!Number.isInteger(number) || number < 1) return NextResponse.json({ error: "Số chương Piaotia không hợp lệ." }, { status: 400 });
      return NextResponse.json(await lookupPiaotiaLatest(number), { headers: { "cache-control": "no-store" } });
    }
    const sourceUrl = new URL(request.nextUrl.searchParams.get("url") ?? "");
    if (!isSupportedSource(sourceUrl)) return NextResponse.json({ error: "Nguồn không được hỗ trợ." }, { status: 400 });
    const expectedNumberValue = Number(request.nextUrl.searchParams.get("expectedNumber"));
    const expectedNumber = Number.isInteger(expectedNumberValue) && expectedNumberValue > 0 ? expectedNumberValue : null;
    return NextResponse.json(await crawl(sourceUrl, expectedNumber), { headers: { "cache-control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Lỗi không xác định khi crawl nguồn.";
    const attempts = error instanceof CrawlBridgeError ? error.attempts : [];
    console.error("Chapter crawl failed", { error: message, attempts });
    const status = attempts.some(isTransientAttempt) ? 502 : 422;
    return NextResponse.json({ error: message, diagnostics: attempts }, { status, headers: { "cache-control": "no-store" } });
  }
}

async function lookupHongmengXsw(number: number | null) {
  const attempts: CrawlAttempt[] = [];
  async function readIndex(page: number) {
    const url = page === 1 ? HONGMENG_XSW_INDEX : `https://m.xsw.tw/1713265/page-${page}-1.html`;
    let result = await fetchHtml(url, "xsw-index", {}, attempts);
    if (!result.html) result = await fetchHtml(`https://r.jina.ai/http://m.xsw.tw/1713265/page-${page}-1.html`, "xsw-index-proxy", { "x-return-format": "html" }, attempts);
    if (!result.html) throw new CrawlBridgeError(`Không đọc được mục lục XSW: ${attempts.map(formatAttempt).join("; ")}`, attempts);
    const $ = load(result.html);
    if (!/鴻蒙霸體訣|鸿蒙霸体诀/.test($("title").text() + $("h1").text())) throw new CrawlBridgeError("Mục lục XSW không khớp tên truyện.", attempts);
    const links = $("a[href]").toArray().flatMap((element) => {
      const title = $(element).text().trim();
      const chapterNumber = Number(title.match(/^第\s*(\d+)\s*章/)?.[1]);
      let target: URL;
      try { target = new URL($(element).attr("href") ?? "", url); } catch { return []; }
      return chapterNumber > 0 && target.protocol === "https:" && XSW_HOSTS.has(target.hostname) && /^\/1713265\/\d+\.html$/.test(target.pathname)
        ? [{ chapterNumber, title, url: target.toString() }] : [];
    });
    if (!links.length) throw new CrawlBridgeError("Mục lục XSW không có danh sách chương hợp lệ.", attempts);
    return links;
  }
  const firstPage = await readIndex(1);
  const latestNumber = Math.max(...firstPage.map((entry) => entry.chapterNumber));
  if (number === null) return { latestNumber };
  if (number > latestNumber) return { latestNumber, chapterUrl: null };
  const page = Math.floor((latestNumber - number) / 20) + 1;
  if (page > 500) throw new CrawlBridgeError("Trang mục lục XSW vượt giới hạn tra cứu.", attempts);
  const entries = page === 1 ? firstPage : await readIndex(page);
  const match = entries.find((entry) => entry.chapterNumber === number);
  return { latestNumber, chapterUrl: match?.url ?? null, title: match?.title ?? null };
}

async function crawl(url: URL, expectedNumber: number | null): Promise<CrawledChapter> {
  let backupMetadata: { latestNumber: number; chapterUrl?: string; title?: string } | null = null;
  if (url.hostname === BACKUP_HOST) {
    if (expectedNumber == null) throw new CrawlBridgeError("Cần số chương dự kiến để xác nhận chương nguồn backup.", []);
    const resolved = await lookup85Novel(expectedNumber);
    const resolvedPath = resolved.chapterUrl ? new URL(resolved.chapterUrl).pathname : null;
    if (!resolvedPath) {
      const diagnostics = "diagnostics" in resolved && Array.isArray(resolved.diagnostics) ? resolved.diagnostics : [];
      throw new CrawlBridgeError(
        `Mục lục 85novel hiện mới tới chương ${resolved.latestNumber}, chưa xác nhận được chương ${expectedNumber}.`,
        diagnostics,
      );
    }
    if (resolvedPath !== url.pathname) {
      const diagnostics = "diagnostics" in resolved && Array.isArray(resolved.diagnostics) ? resolved.diagnostics : [];
      throw new CrawlBridgeError(
        `Mục lục 85novel xác nhận chương ${expectedNumber} là ${resolvedPath}, không khớp URL ${url.pathname}.`,
        diagnostics,
      );
    }
    backupMetadata = { latestNumber: resolved.latestNumber, chapterUrl: resolved.chapterUrl ?? undefined, title: resolved.title };
  }
  const attempts: CrawlAttempt[] = [];
  const direct = await fetchHtml(url.toString(), "direct", {}, attempts);
  if (direct.html) {
    const chapter = parse(direct.html, url, backupMetadata);
    if (chapter) return with85Next(chapter);
    attempts.push(parseFailure("direct", url, direct));
    if (url.hostname === BACKUP_HOST) {
      const framedChapter = await parse85NovelFrame(direct.html, url, backupMetadata, attempts);
      if (framedChapter) return with85Next(framedChapter);
    }
  }

  const proxyUrl = `https://r.jina.ai/http://${url.hostname}${url.pathname}${url.search}`;
  const proxy = await fetchHtml(proxyUrl, "reader-proxy", { "x-return-format": "html" }, attempts);
  if (proxy.html) {
    const chapter = parse(proxy.html, url, backupMetadata);
    if (chapter) return with85Next(chapter);
    attempts.push(parseFailure("reader-proxy", url, proxy));
    if (url.hostname === BACKUP_HOST) {
      const framedChapter = await parse85NovelFrame(proxy.html, url, backupMetadata, attempts);
      if (framedChapter) return with85Next(framedChapter);
    }
  }

  const summary = attempts.map((attempt) => `${attempt.source}/${attempt.stage}: ${attempt.error ?? `HTTP ${attempt.status ?? "?"}, ${attempt.responseBytes ?? 0} bytes`}`).join("; ");
  throw new CrawlBridgeError(`Không lấy được chương ${url.pathname}. ${summary}`, attempts);
}

async function with85Next(chapter: CrawledChapter) {
  if (!chapter.sourceUrl.includes(BACKUP_HOST) || chapter.number == null) return chapter;
  const next = await lookup85Novel(chapter.number + 1);
  const nextUrl = "chapterUrl" in next && typeof next.chapterUrl === "string" ? next.chapterUrl : null;
  return { ...chapter, nextUrl };
}

async function fetchHtml(input: string, source: string, headers: Record<string, string>, attempts: CrawlAttempt[]) {
  const requestedUrl = new URL(input);
  const attempt: CrawlAttempt = { source, stage: "fetch", host: requestedUrl.hostname, path: requestedUrl.pathname, durationMs: 0 };
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await fetch(input, { headers: { accept: "text/html", "user-agent": "TangThuCac/1.0 personal reader", ...headers }, cache: "no-store", signal: AbortSignal.timeout(12_000) });
  } catch (error) {
    attempt.durationMs = Date.now() - startedAt;
    attempt.error = safeError(error);
    attempts.push(attempt);
    return { html: "", attempt };
  }
  attempt.status = response.status;
  attempt.contentType = response.headers.get("content-type")?.split(";")[0] ?? undefined;
  if (!response.ok) {
    attempt.durationMs = Date.now() - startedAt;
    attempt.error = `HTTP ${response.status}`;
    attempts.push(attempt);
    return { html: "", attempt };
  }
  let bytes: ArrayBuffer;
  try { bytes = await response.arrayBuffer(); }
  catch (error) {
    attempt.durationMs = Date.now() - startedAt;
    attempt.error = `Không đọc được response body: ${safeError(error)}`;
    attempts.push(attempt);
    return { html: "", attempt };
  }
  attempt.responseBytes = bytes.byteLength;
  attempt.durationMs = Date.now() - startedAt;
  if (!bytes.byteLength) {
    attempt.error = "Phản hồi rỗng";
    attempts.push(attempt);
    return { html: "", attempt };
  }
  const declaredContentType = attempt.contentType?.toLowerCase() ?? "";
  const charset = new TextDecoder("windows-1252").decode(bytes).match(/charset\s*=\s*["']?([\w-]+)/i)?.[1]?.toLowerCase();
  // Jina returns UTF-8 HTML but faithfully preserves Piaotia's old gb2312
  // meta tag. Trust the transport charset for the proxy response; otherwise
  // we decode its valid HTML into mojibake and lose both the title and body.
  const isJinaFallback = new URL(response.url).hostname === "r.jina.ai";
  const encoding = isJinaFallback || /charset=utf-?8/.test(declaredContentType)
    ? "utf-8"
    : charset === "gb2312" || charset === "gbk" ? "gb18030" : charset === "big5" ? "big5" : "utf-8";
  try { return { html: new TextDecoder(encoding).decode(bytes), attempt }; }
  catch (error) {
    attempt.error = `Không giải mã được charset ${encoding}: ${safeError(error)}`;
    attempts.push(attempt);
    return { html: "", attempt };
  }
}

function parseFailure(source: string, url: URL, result: { html: string; attempt: CrawlAttempt }): CrawlAttempt {
  const text = clean(result.html);
  let error = "Không nhận dạng được trang chương";
  if (url.hostname === BACKUP_HOST) error = `Mục lục xác nhận đúng chương nhưng không trích được body đủ ${MIN_85NOVEL_CHAPTER_CHARS} ký tự; có thể DOM nguồn đã đổi`;
  else if (/captcha|verify you are human|security verification/i.test(text)) error = "Nguồn trả trang xác minh bot thay vì chương";
  else if (text.length < 120) error = `HTML quá ngắn (${text.length} ký tự)`;
  else if (!/第\s*\d+\s*章/.test(text)) error = "Thiếu tiêu đề/số chương";
  else error = "Có tiêu đề nhưng không tìm được nội dung chương đủ dài (tối thiểu 80 ký tự)";
  return { source, stage: "parse", host: url.hostname, path: url.pathname, status: result.attempt.status, durationMs: result.attempt.durationMs, responseBytes: result.attempt.responseBytes, contentType: result.attempt.contentType, error };
}

function safeError(error: unknown) {
  const message = error instanceof Error ? error.message : "Lỗi kết nối không xác định";
  return message.replace(/https?:\/\/[^\s"']+/gi, "[url]").replace(/[\r\n]+/g, " ").slice(0, 180);
}

function parse(html: string, url: URL, backupMetadata: { latestNumber: number; chapterUrl?: string; title?: string } | null = null): CrawledChapter | null {
  if (PIAOTIA_HOSTS.has(url.hostname)) return parsePiaotia(html, url);
  if (url.hostname === BACKUP_HOST) return parse85Novel(html, url, backupMetadata);
  const documentTitle = clean(first(html, /<title[^>]*>([\s\S]*?)<\/title>/i) ?? "");
  const [title = "Chương chưa có tiêu đề", novelTitle = "Truyện chưa có tên"] = documentTitle.split("-").map(clean);
  const sourceText = clean(first(html, /id=["'](?:novelcontent|content|BookText|nr1)["'][^>]*>([\s\S]*?)<\/div>/i) ?? "");
  const externalId = url.pathname.match(/\/(\d+)\.html$/)?.[1];
  if (!externalId || sourceText.length < 80) return null;
  const nextHref = first(html, /<a[^>]+id=["'](?:pb_next|pb_next1)["'][^>]*href=["']([^"']+)/i) ?? first(html, /<a[^>]+href=["']([^"']+)["'][^>]*>\s*下一章\s*<\/a>/i);
  return { externalId, number: Number(title.match(/第\s*(\d+)\s*章/)?.[1]) || null, title, novelTitle, sourceUrl: url.toString(), sourceText, nextUrl: nextHref ? new URL(nextHref, url).toString() : null };
}

type BackupIndexResult = {
  matchedBook: boolean;
  links: Array<{ chapterNumber: number; title: string; url: string }>;
  latestNumber: number;
};

function parse85NovelIndex(html: string): BackupIndexResult {
  const normalized = clean(html);
  const matchedBook = /鸿蒙霸体诀|鴻蒙霸體訣/i.test(normalized) && /鱼初见|魚初見/i.test(normalized);
  if (!matchedBook) return { matchedBook: false, links: [], latestNumber: 0 };

  const $ = load(html);
  const seen = new Set<string>();
  const links: Array<{ chapterNumber: number; title: string; url: string }> = [];
  for (const element of $("a[href]").toArray()) {
    const anchor = $(element);
    const label = clean(anchor.text() || anchor.attr("title") || "");
    const chapterNumber = Number(label.match(/第\s*(\d+)\s*章/)?.[1]);
    if (!Number.isInteger(chapterNumber) || chapterNumber < 1) continue;
    let href: URL;
    try {
      href = new URL(anchor.attr("href") ?? "", BACKUP_INDEX_URL);
    } catch {
      continue;
    }
    if (href.hostname !== BACKUP_HOST || !/^\/book\/2500946\/\d+\.html$/.test(href.pathname)) continue;
    href.protocol = "https:";
    const normalizedUrl = href.toString();
    const dedupeKey = `${chapterNumber}:${normalizedUrl}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    links.push({ chapterNumber, title: label, url: normalizedUrl });
  }
  const latestNumber = links.reduce((max, link) => Math.max(max, link.chapterNumber), 0);
  return { matchedBook: true, links, latestNumber };
}

async function lookup85NovelGroup(number: number, attempts: CrawlAttempt[]) {
  const startedAt = Date.now();
  const attempt: CrawlAttempt = { source: "85novel-chapter-list", stage: "fetch", host: BACKUP_HOST, path: "/book/2500946.html", durationMs: 0 };
  const userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
  try {
    const response = await fetch(BACKUP_INDEX_URL, {
      headers: { "user-agent": userAgent, accept: "text/html" },
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const html = await response.text();
    if (!parse85NovelIndex(html).matchedBook) throw new Error("Mục lục không khớp truyện và tác giả");
    const token = html.match(/Login\(\s*0\s*,\s*['"]([^'"]+)['"]/i)?.[1];
    if (!token) throw new Error("Mục lục thiếu token phiên");
    const cookies = response.headers.getSetCookie().map((value) => value.split(";", 1)[0]).join("; ");
    const endpoint = new URL(BACKUP_INDEX_URL);
    endpoint.searchParams.set("_xsrf", token);
    const post = async (body: Record<string, unknown>) => {
      const result = await fetch(endpoint, {
        method: "POST",
        headers: { "user-agent": userAgent, accept: "application/json", "content-type": "application/json", origin: `https://${BACKUP_HOST}`, referer: BACKUP_INDEX_URL, cookie: cookies },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      });
      if (!result.ok) throw new Error(`HTTP ${result.status}`);
      const payload = await result.json() as { code?: number; result?: { nID?: number; chapters?: unknown } };
      if (payload.code !== 0 || !payload.result) throw new Error("Nguồn từ chối đọc mục lục");
      return payload.result;
    };
    const metadata = await post({ action: "auth" });
    if (metadata.nID !== 2500946 || typeof metadata.chapters !== "number" || !Number.isSafeInteger(metadata.chapters) || metadata.chapters < 1 || metadata.chapters > 50000) throw new Error("Nguồn trả thông tin truyện không hợp lệ");
    const count = metadata.chapters;
    // The site's ranges use ordinal positions, which can differ from printed
    // chapter numbers. Search the expected group first, then its neighbours.
    const groupCount = Math.ceil(count / 200);
    const group = Math.min(groupCount - 1, Math.floor((number - 1) / 200));
    const groups = [group, group - 1, group + 1].filter((value) => value >= 0 && value < groupCount);
    for (const index of groups) {
      const result = await post({ action: "chapters", slice: [index * 200 + 1, Math.min((index + 1) * 200, count)] });
      if (!Array.isArray(result.chapters)) throw new Error("Nguồn trả danh sách chương không hợp lệ");
      for (const entry of result.chapters) {
        if (!entry || typeof entry !== "object") continue;
        const chapter = entry as { ChapterName?: unknown; ChapterUrl?: unknown };
        if (typeof chapter.ChapterName !== "string" || typeof chapter.ChapterUrl !== "string") continue;
        const chapterNumber = Number(chapter.ChapterName.match(/第\s*(\d+)\s*章/)?.[1]);
        if (chapterNumber !== number) continue;
        const url = new URL(chapter.ChapterUrl, BACKUP_INDEX_URL);
        if (url.protocol !== "https:" || url.hostname !== BACKUP_HOST || !/^\/book\/2500946\/\d+\.html$/.test(url.pathname)) continue;
        return { chapterUrl: url.toString(), title: chapter.ChapterName };
      }
    }
    attempt.error = `Không tìm thấy chương ${number} trong các nhóm mục lục lân cận`;
  } catch (error) {
    attempt.error = safeError(error);
  }
  attempt.durationMs = Date.now() - startedAt;
  attempts.push(attempt);
  return null;
}

async function lookup85Novel(number: number | null) {
  const attempts: CrawlAttempt[] = [];
  const direct = await fetchHtml(BACKUP_INDEX_URL, "85novel-index", {}, attempts);
  let best: BackupIndexResult | null = null;
  if (direct.html) {
    const parsed = parse85NovelIndex(direct.html);
    if (!parsed.matchedBook) {
      attempts.push({ source: "85novel-index", stage: "parse", host: BACKUP_HOST, path: "/book/2500946.html", durationMs: direct.attempt.durationMs, responseBytes: direct.attempt.responseBytes, contentType: direct.attempt.contentType, error: "Mục lục không khớp tên truyện/tác giả đã xác minh" });
    } else if (!parsed.latestNumber) {
      attempts.push({ source: "85novel-index", stage: "parse", host: BACKUP_HOST, path: "/book/2500946.html", durationMs: direct.attempt.durationMs, responseBytes: direct.attempt.responseBytes, contentType: direct.attempt.contentType, error: "Không trích được số chương từ mục lục" });
    } else {
      best = parsed;
    }
  }

  const needsProxy = !best || (number !== null && !best.links.some((link) => link.chapterNumber === number));
  if (needsProxy) {
    const proxyUrl = `https://r.jina.ai/http://${BACKUP_HOST}/book/2500946.html`;
    const proxy = await fetchHtml(proxyUrl, "85novel-index-proxy", { "x-return-format": "html" }, attempts);
    if (proxy.html) {
      const parsedProxy = parse85NovelIndex(proxy.html);
      if (!parsedProxy.matchedBook) {
        attempts.push({ source: "85novel-index-proxy", stage: "parse", host: BACKUP_HOST, path: "/book/2500946.html", durationMs: proxy.attempt.durationMs, responseBytes: proxy.attempt.responseBytes, contentType: proxy.attempt.contentType, error: "Mục lục proxy không khớp tên truyện/tác giả đã xác minh" });
      } else if (!parsedProxy.latestNumber) {
        attempts.push({ source: "85novel-index-proxy", stage: "parse", host: BACKUP_HOST, path: "/book/2500946.html", durationMs: proxy.attempt.durationMs, responseBytes: proxy.attempt.responseBytes, contentType: proxy.attempt.contentType, error: "Mục lục proxy không có số chương hợp lệ" });
      } else {
        const proxyHasTarget = number !== null && parsedProxy.links.some((link) => link.chapterNumber === number);
        const bestHasTarget = number !== null && Boolean(best?.links.some((link) => link.chapterNumber === number));
        if (!best || (proxyHasTarget && !bestHasTarget) || (!bestHasTarget && parsedProxy.latestNumber > best.latestNumber)) {
          best = parsedProxy;
        }
      }
    }
  }

  if (!best) {
    throw new CrawlBridgeError(`Không đọc được mục lục nguồn backup 85novel: ${attempts.map(formatAttempt).join("; ")}`, attempts);
  }
  if (number === null) return { latestNumber: best.latestNumber, latestTitle: best.links.find((link) => link.chapterNumber === best.latestNumber)?.title ?? null };
  const target = best.links.find((link) => link.chapterNumber === number);
  if (!target) {
    const grouped = await lookup85NovelGroup(number, attempts);
    if (grouped) return { latestNumber: best.latestNumber, chapterUrl: grouped.chapterUrl, title: grouped.title, diagnostics: attempts };
  }
  if (!target) return { latestNumber: best.latestNumber, chapterUrl: null as string | null, error: `Nguồn backup hiện chưa liệt kê chương ${number} (mới nhất: ${best.latestNumber}).`, diagnostics: attempts };
  return { latestNumber: best.latestNumber, chapterUrl: target.url, title: target.title, diagnostics: attempts };
}

async function lookupPiaotiaLatest(number: number | null = null) {
  const indexUrl = "https://www.piaotia.com/html/15/15390/";
  const attempts: CrawlAttempt[] = [];
  let html = (await fetchHtml(indexUrl, "piaotia-index", {}, attempts)).html;
  if (!html) html = (await fetchHtml(`https://r.jina.ai/http://www.piaotia.com/html/15/15390/`, "piaotia-index-proxy", { "x-return-format": "html" }, attempts)).html;
  if (!html) throw new CrawlBridgeError(`Không đọc được mục lục Piaotia: ${attempts.map(formatAttempt).join("; ")}`, attempts);
  const $ = load(html);
  const links = $("a[href]").toArray().map((element) => {
    const anchor = $(element);
    const title = clean(anchor.text());
    const chapterNumber = Number(title.match(/第\s*(\d+)\s*章/)?.[1]);
    let chapterUrl: URL;
    try { chapterUrl = new URL(anchor.attr("href") ?? "", indexUrl); }
    catch { return null; }
    return { chapterNumber, title, chapterUrl };
  }).filter((link): link is { chapterNumber: number; title: string; chapterUrl: URL } =>
    Boolean(link && link.chapterNumber > 0 && link.chapterUrl.protocol === "https:" && PIAOTIA_HOSTS.has(link.chapterUrl.hostname) && /^\/html\/15\/15390\/\d+\.html$/.test(link.chapterUrl.pathname)),
  );
  const latestNumber = links.reduce((max, link) => Math.max(max, link.chapterNumber), 0);
  if (!latestNumber) {
    const attempt: CrawlAttempt = { source: "piaotia-index", stage: "parse", host: "www.piaotia.com", path: "/html/15/15390/", durationMs: 0, error: "Mục lục không có số chương để so sánh" };
    attempts.push(attempt);
    throw new CrawlBridgeError("Không xác định được chương mới nhất trên Piaotia.", attempts);
  }
  if (number == null) return { latestNumber };
  const target = links.find((link) => link.chapterNumber === number);
  return target
    ? { latestNumber, chapterUrl: target.chapterUrl.toString(), title: target.title }
    : { latestNumber, chapterUrl: null as string | null, error: `Piaotia hiện chưa liệt kê chương ${number}.`, diagnostics: attempts };
}

function parse85Novel(html: string, url: URL, metadata: { latestNumber: number; chapterUrl?: string; title?: string } | null): CrawledChapter | null {
  const title = clean(metadata?.title ?? "");
  const number = Number(title.match(/第\s*(\d+)\s*章/)?.[1]) || null;
  const $ = load(html);
  $("script,style,header,footer,nav,button").remove();
  if (!title || !metadata?.chapterUrl) return null;
  const selectors = [
    "#chaptercontent", "#chapter-content", "#chapterContent", "#chapterBody", "#htmlContent", "#BookText", "#book_text",
    ".chapter-content", ".chapter-body", ".read-content", ".read_txt", ".content_txt", ".chapter_cnt", ".indent-10", "article", "#content",
  ];
  let markup = "";
  let selectedLength = 0;
  for (const selector of selectors) {
    for (const candidate of $(selector).toArray()) {
      const text = clean($(candidate).text());
      if (isFull85NovelBody(text) && text.length > selectedLength) {
        // 85novel keeps the order-restoration metadata on the content node
        // itself. Preserve that wrapper when this selector matches the node;
        // otherwise restore85NovelChapterOrder only receives its children and
        // has no safe way to tell how the paragraphs were shuffled.
        markup = $(candidate).attr("data-chapter-content") != null
          ? $.html(candidate)
          : $(candidate).html() ?? "";
        selectedLength = text.length;
      }
    }
  }
  // If the site's semantic container changed, only accept a substantial
  // chapter-like block. The previous heuristic chose the *smallest* matching
  // nested div, which could be a few paragraphs and still pass the 500-char
  // guard. Prefer the largest complete-looking prose block and fail closed if
  // the source no longer exposes one.
  if (!markup) {
    const candidates = $("main, article, section, div")
      .toArray()
      .map((element) => {
        const node = $(element);
        const text = clean(node.text());
        const paragraphs = node.find("p").length;
        const chineseChars = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
        return { node, text, paragraphs, chineseChars };
      })
      .filter(({ node, text, paragraphs, chineseChars }) =>
        isFull85NovelBody(text)
        && chineseChars >= 900
        && chineseChars / Math.max(1, text.length) >= 0.45
        && (paragraphs >= 3 || node.find("br").length >= 5),
      )
      .sort((left, right) => right.text.length - left.text.length);
    const candidate = candidates[0];
    if (candidate) markup = candidate.node.html() ?? "";
  }
  // The site inserts a feedback button after the final paragraph. Do not store
  // interface labels with chapter text.
  markup = markup.split(/(?:這章太精彩了|这章太精彩了|内容有误|內容有誤)/i)[0];
  const ordered = restore85NovelChapterOrder(markup);
  // 85novel deliberately shuffles the initial HTML and restores it client-side.
  // Never fall back to the raw blocks: when the ordering contract disappears
  // or changes, fail closed instead of saving a plausible-length shuffle.
  if (!ordered?.recognized || !ordered.valid) return null;
  const sourceText = clean(ordered.text);
  const externalId = url.pathname.match(/\/(\d+)\.html$/)?.[1];
  if (!externalId || !number || !/第\s*\d+\s*章/.test(title) || !isFull85NovelBody(sourceText)) return null;
  return { externalId, number, title, novelTitle: "鴻蒙霸體訣", sourceUrl: url.toString(), sourceText, nextUrl: null };
}

function isFull85NovelBody(text: string) {
  const chineseChars = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  return text.length >= MIN_85NOVEL_CHAPTER_CHARS
    && chineseChars >= 900
    && chineseChars / Math.max(1, text.length) >= 0.45;
}

async function parse85NovelFrame(
  html: string,
  chapterUrl: URL,
  metadata: { latestNumber: number; chapterUrl?: string; title?: string } | null,
  attempts: CrawlAttempt[],
) {
  const $ = load(html);
  const frameUrls = $("iframe[src]")
    .toArray()
    .map((frame) => {
      try { return new URL($(frame).attr("src") ?? "", chapterUrl); }
      catch { return null; }
    })
    .filter((frame): frame is URL => Boolean(
      frame
      && frame.protocol === "https:"
      && frame.hostname === BACKUP_HOST
      && /^\/book\/2500946\//.test(frame.pathname)
      && frame.toString() !== chapterUrl.toString(),
    ))
    .slice(0, 2);

  for (const frameUrl of frameUrls) {
    const result = await fetchHtml(frameUrl.toString(), "85novel-reader-frame", {}, attempts);
    if (!result.html) continue;
    const chapter = parse85Novel(result.html, chapterUrl, metadata);
    if (chapter) return chapter;
    attempts.push(parseFailure("85novel-reader-frame", frameUrl, result));
  }
  return null;
}

function formatAttempt(attempt: CrawlAttempt) {
  return `${attempt.source}/${attempt.stage} ${attempt.host}${attempt.path} ${attempt.error ?? `HTTP ${attempt.status ?? "?"}, ${attempt.responseBytes ?? 0} bytes`}`;
}

function isTransientAttempt(attempt: CrawlAttempt) {
  return /HTTP (?:408|425|429|5\d\d)|timeout|fetch failed|network|aborted/i.test(attempt.error ?? "");
}

function parsePiaotia(html: string, url: URL): CrawledChapter | null {
  // A proxy can preserve the body while rewriting one of these metadata
  // elements. Search h1, document title, then raw page independently;
  // never persist a placeholder title just because a body happened to arrive.
  const heading = clean(first(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i) ?? "");
  const documentTitle = clean(first(html, /<title[^>]*>([\s\S]*?)<\/title>/i) ?? "");
  const chapterMatch = [heading, documentTitle]
    // A Chinese title can itself contain a comma. Only PT文学 is portal
    // metadata; do not cut prose title at its first punctuation mark.
    .map((value) => value.match(/第\s*(\d+)\s*章\s*(.+?)(?:,PT文学\s*$|$)/))
    .find((match): match is RegExpMatchArray => Boolean(match));
  const titleSource = chapterMatch ? [heading, documentTitle].find((value) => value.includes(chapterMatch[0])) ?? documentTitle : "";
  const number = chapterMatch ? Number(chapterMatch[1]) : null;
  const title = chapterMatch ? `第${number}章${chapterMatch[2] ? ` ${chapterMatch[2].trim()}` : ""}` : "";
  const novelTitle = clean(titleSource.slice(0, chapterMatch?.index ?? 0).replace(/[\s,，]+$/, "")) || "Truyện chưa có tên";
  // Piaotia puts the chapter body directly after its final advertising table,
  // rather than in a semantic content container.
  const sourceText = piaotiaBody(first(html, /<\/table>\s*<br\s*\/?>([\s\S]*?)<\/div>\s*<!--/i) ?? "");
  const externalId = url.pathname.match(/\/(\d+)\.html$/)?.[1];
  const nextHref = first(html, /\bnext_page\s*=\s*["']([^"']+)/i) ?? first(html, /<a[^>]+href=["']([^"']+)["'][^>]*>\s*下一章\s*<\/a>/i);
  if (!externalId || !title || sourceText.length < 80) return null;
  return { externalId, number, title, novelTitle, sourceUrl: url.toString(), sourceText, nextUrl: nextHref ? new URL(nextHref, url).toString() : null };
}

function isSupportedSource(url: URL) {
  if (url.protocol !== "https:") return false;
  if (url.hostname === BACKUP_HOST) return /^\/book\/2500946\/\d+\.html$/.test(url.pathname);
  if (XSW_HOSTS.has(url.hostname)) return /^\/\d+\/\d+\.html$/.test(url.pathname);
  if (PIAOTIA_HOSTS.has(url.hostname)) return /^\/html\/\d+\/\d+\/\d+\.html$/.test(url.pathname);
  return false;
}
function first(value: string, expression: RegExp) { return value.match(expression)?.[1] ?? null; }
function clean(value: string) { return value.replace(/<[^>]+>/g, "\n").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim(); }

// Piaotia appends its keyboard-navigation/book-shelf controls inside the same
// container as the prose. Stop at that stable boundary before stripping HTML;
// otherwise those controls become ordinary paragraphs and get sent to AI.
function piaotiaBody(markup: string) {
  const boundary = /(?:[（(]\s*(?:快捷键|快换键)|(?:^|<br\s*\/?>(?:\s|&nbsp;|&#160;)*)上一章(?:\s|<|\|))/i;
  const index = markup.search(boundary);
  return clean(index >= 0 ? markup.slice(0, index) : markup);
}
