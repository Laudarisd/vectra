const FETCH_TIMEOUT_MS = 15_000;
/** Longest page text returned to the model, in characters. */
const MAX_OUTPUT = 18_000;
/** Identifies Vectra to web servers on every request. */
const USER_AGENT = 'Mozilla/5.0 (compatible; Vectra/1.0; +https://github.com/Laudarisd/vectra)';

/**
 * Return the user's prompt when it clearly requires fresh public information.
 * This is intentionally narrower than general web research: its purpose is to
 * keep small local models from having to make the first tool-selection decision
 * for facts that cannot be answered reliably from training data or a workspace.
 */
export function liveInformationQuery(input: string): string | undefined {
  const value = String(input ?? '').trim();
  if (!value) return undefined;
  const liveDomain = /\b(?:weather|forecast|temperature|headlines?|breaking\s+news|stock\s+price|share\s+price|crypto(?:currency)?\s+price|exchange\s+rate|currency\s+rate|market\s+price)\b/i;
  const freshness = /\b(?:current|currently|latest|today|tonight|tomorrow|right\s+now|now|live|real[- ]time)\b/i;
  const changingSubject = /\b(?:news|price|rate|version|release|law|regulation|schedule|score|standings|president|prime\s+minister|ceo)\b/i;
  return liveDomain.test(value) || (freshness.test(value) && changingSubject.test(value)) ? value : undefined;
}

/** Search the public web and return up to `maxResults` numbered results (title, URL, snippet). */
export async function searchWeb(query: string, maxResults?: number, signal?: AbortSignal): Promise<string> {
  // Clean the query and limit how many results are returned.
  const q = String(query ?? '').trim();
  if (!q) throw new Error('web_search requires a non-empty query.');
  const capped = clampInt(maxResults, 1, 10, 5);
  const encoded = encodeURIComponent(q);
  // Search providers, tried in this order until one gives relevant results.
  const providers = [
    { name: 'DuckDuckGo', url: `https://html.duckduckgo.com/html/?q=${encoded}`, parse: parseDuckDuckGoResults },
    { name: 'DuckDuckGo Lite', url: `https://lite.duckduckgo.com/lite/?q=${encoded}`, parse: parseDuckDuckGoResults },
    { name: 'Bing', url: `https://www.bing.com/search?format=rss&q=${encoded}`, parse: parseBingRssResults }
  ];
  // Research-style questions try the scholarly index first.
  if (/\b(?:paper|papers|research|study|studies|journal|doi|citation|academic|scholar|arxiv|preprint)\b/i.test(q)) {
    providers.unshift({ name: 'OpenAlex', url: `https://api.openalex.org/works?search=${encoded}&per-page=${capped}`, parse: parseOpenAlexResults });
  }
  // Wikipedia answers plain API requests even where search engines refuse automated ones.
  providers.push({ name: 'Wikipedia', url: `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encoded}&srlimit=${capped}&format=json`, parse: parseWikipediaResults });
  // Weather comes straight from a forecast service: no search engine is needed
  // for it, so it still works when every one of them blocks the request.
  const weather = await weatherReport(q, signal);
  const failures: string[] = [];
  const loose: SearchResult[] = [];
  // Try each provider in turn, noting why any of them failed.
  for (const provider of providers) {
    try {
      const body = await httpGetText(provider.url, signal);
      const parsed = provider.parse(body, capped);
      // One result covering most of the query shows the provider answered it, so
      // its other on-topic results are kept too. Results that only share a single
      // word are a last resort, once every provider has been tried.
      const results = relevantResults(parsed, q, 0.6).length ? relevantResults(parsed, q, 0) : [];
      if (results.length) return [weather, formatSearchResults(results)].filter(Boolean).join('\n\n');
      if (!loose.length) loose.push(...relevantResults(parsed, q, 0));
      failures.push(`${provider.name}: ${/anomaly-modal|captcha/i.test(body) ? 'refused the automated request' : 'no relevant results'}`);
    } catch (error) {
      if (signal?.aborted) throw new Error('Web search was cancelled.');
      failures.push(`${provider.name}: ${friendlyNetworkError(error)}`);
    }
  }
  // No strong match anywhere: fall back to the weather report and loosely related results.
  if (weather || loose.length) return [weather, loose.length ? formatSearchResults(loose) : ''].filter(Boolean).join('\n\n');
  // A network outage is a recoverable tool observation, not a reason to abort
  // the entire agent run. The model can explain it or continue from context.
  return `Web search is temporarily unavailable. Check the internet, DNS, VPN, or firewall, or try again. Provider details: ${failures.join('; ')}.`;
}

/** One search hit: page title, link and a short description. */
interface SearchResult { title: string; href: string; snippet: string }

/** Common words ignored when checking whether a result matches the query. */
const QUERY_FILLER = new Set(['the', 'and', 'for', 'get', 'give', 'show', 'tell', 'what', 'whats', 'how', 'who', 'when', 'where', 'why', 'with', 'from', 'about', 'please', 'can', 'could', 'you', 'latest', 'current', 'currently', 'today', 'now', 'best', 'new', 'are', 'was', 'does']);

/**
 * Keeps results that contain at least `share` of the query's words (always at least one). A search engine that
 * refuses automated requests sometimes answers with unrelated pages instead
 * of an error, and those must never reach the model as evidence.
 */
function relevantResults(results: SearchResult[], query: string, share: number): SearchResult[] {
  const terms = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length >= 3 && !QUERY_FILLER.has(term));
  if (!terms.length) return results;
  return results.filter((result) => {
    const text = `${result.title} ${result.snippet} ${result.href}`.toLowerCase();
    return terms.filter((term) => text.includes(term)).length >= Math.max(1, Math.ceil(terms.length * share));
  });
}

/** Reads Wikipedia's search JSON into results; returns none when it cannot be parsed. */
function parseWikipediaResults(json: string, capped: number): SearchResult[] {
  try {
    const pages = JSON.parse(json)?.query?.search;
    if (!Array.isArray(pages)) return [];
    return pages.slice(0, capped).map((page) => ({
      title: `${page.title} - Wikipedia`,
      href: `https://en.wikipedia.org/wiki/${encodeURIComponent(String(page.title).replace(/ /g, '_'))}`,
      snippet: htmlToText(String(page.snippet ?? ''))
    }));
  } catch { return []; }
}

/** Words that mark a query as a weather question. */
const WEATHER_WORDS = /\b(?:weather|forecast|temperature)\b/i;
/** Words removed from a weather question so that only the place name is left. */
const NOT_A_PLACE = /\b(?:get|give|show|tell|check|me|us|the|what|whats|what's|is|it|how|hows|how's|please|can|could|you|current|currently|today|tonight|tomorrow|now|right|latest|live|weather|forecast|temperature|like|of|in|for|at|a|an|and|this|week|weekend|there)\b/gi;
/** WMO weather codes, as reported by the forecast service. */
const WEATHER_CODES: Record<number, string> = {
  0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'rain showers', 81: 'rain showers', 82: 'violent rain showers',
  85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm', 96: 'thunderstorm with hail', 99: 'thunderstorm with hail'
};

/**
 * Current conditions and a three-day forecast for the place named in a weather
 * question, from Open-Meteo (free, no key). Empty when the query is not about
 * weather, names no place the service knows, or the service cannot be reached.
 */
async function weatherReport(query: string, signal?: AbortSignal): Promise<string> {
  if (!WEATHER_WORDS.test(query)) return '';
  // Strip punctuation and filler words so that only the place name remains.
  const words = query.replace(/[?!.,;:]/g, ' ').replace(NOT_A_PLACE, ' ').split(/\s+/).filter(Boolean);
  try {
    // "seoul south korea" is not a place name on its own, so trailing words are dropped until one matches.
    for (let count = Math.min(words.length, 4); count >= 1; count--) {
      const name = words.slice(0, count).join(' ');
      const place = JSON.parse(await httpGetText(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=1`, signal))?.results?.[0];
      if (!place) continue;
      // Ask for current conditions plus a three-day forecast at the place's coordinates.
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}` +
        '&current=temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m' +
        '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=3';
      const data = JSON.parse(await httpGetText(url, signal));
      const now = data.current;
      const sky = (code: number) => WEATHER_CODES[code] ?? `weather code ${code}`;
      const days = (data.daily?.time ?? []).map((day: string, index: number) =>
        `${day}: ${sky(data.daily.weather_code[index])}, ${data.daily.temperature_2m_min[index]} to ${data.daily.temperature_2m_max[index]}°C, ` +
        `${data.daily.precipitation_probability_max[index] ?? 0}% chance of precipitation`);
      // Format the reply: a headline, the current conditions, then one line per day.
      return `LIVE WEATHER for ${[place.name, place.admin1, place.country].filter(Boolean).join(', ')} (Open-Meteo, observed ${now.time} ${data.timezone})\n${url}\n` +
        `Now: ${now.temperature_2m}°C, feels like ${now.apparent_temperature}°C, ${sky(now.weather_code)}, humidity ${now.relative_humidity_2m}%, ` +
        `wind ${now.wind_speed_10m} km/h, precipitation ${now.precipitation} mm.\n${days.join('\n')}`;
    }
  } catch {
    if (signal?.aborted) throw new Error('Web search was cancelled.');
  }
  return '';
}

/** Pulls result links, titles and snippets out of DuckDuckGo's HTML page. */
function parseDuckDuckGoResults(html: string, capped: number): SearchResult[] {
  const titles: string[] = [];
  const hrefs: string[] = [];
  const resultRe = /<a[^>]+class=["'][^"']*(?:result-link|result__a)[^"']*["'][^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = resultRe.exec(html)) && hrefs.length < capped) {
    hrefs.push(decodeDuckDuckGoUrl(match[1]));
    titles.push(htmlToText(match[2]));
  }
  const snippets: string[] = [];
  const snippetRe = /<(?:a|td)[^>]+class=["'][^"']*(?:result__snippet|result-snippet)[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|td)>/gi;
  while ((match = snippetRe.exec(html)) && snippets.length < capped) {
    snippets.push(htmlToText(match[1]));
  }

  return hrefs.map((href, index) => ({ href, title: titles[index] || href, snippet: snippets[index] || '' }));
}

/** Reads Bing's RSS feed into results, one per <item>. */
function parseBingRssResults(xml: string, capped: number): SearchResult[] {
  const results: SearchResult[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(xml)) && results.length < capped) {
    const item = match[1];
    const title = xmlValue(item, 'title');
    const href = xmlValue(item, 'link');
    const snippet = xmlValue(item, 'description');
    if (href) results.push({ title: htmlToText(title) || href, href, snippet: htmlToText(snippet) });
  }
  return results;
}

/** Reads OpenAlex research-paper JSON into results with authors, year, journal and citations. */
function parseOpenAlexResults(json: string, capped: number): SearchResult[] {
  try {
    const works = JSON.parse(json)?.results;
    if (!Array.isArray(works)) return [];
    return works.slice(0, capped).map((work) => {
      const title = String(work?.display_name || work?.title || 'Untitled research work');
      const doi = String(work?.doi || '');
      const href = doi || String(work?.primary_location?.landing_page_url || work?.id || '');
      const authors = Array.isArray(work?.authorships) ? work.authorships.slice(0, 4).map((item: any) => item?.author?.display_name).filter(Boolean).join(', ') : '';
      const details = [authors, work?.publication_year, work?.primary_location?.source?.display_name, Number.isFinite(work?.cited_by_count) ? `${work.cited_by_count} citations` : ''].filter(Boolean).join(' · ');
      return { title, href, snippet: details };
    }).filter((result) => result.href);
  } catch { return []; }
}

/** Returns the text inside one XML tag, unwrapping CDATA when present. */
function xmlValue(xml: string, tag: string): string {
  const match = xml.match(new RegExp(`<${tag}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'i'));
  return match?.[1]?.trim() || '';
}

/** Formats results as a numbered list of title, link and snippet. */
function formatSearchResults(results: SearchResult[]): string {
  return results.map((result, index) => `${index + 1}. ${result.title}\n${result.href}${result.snippet ? `\n${result.snippet}` : ''}`).join('\n\n');
}

/** Fetch one public http(s) URL and return its readable text (HTML is stripped, JSON is pretty-printed). */
export async function fetchWebPage(rawUrl: string, signal?: AbortSignal): Promise<string> {
  const url = assertPublicHttpUrl(rawUrl);
  // Download the page, falling back to a reader service when the site blocks direct requests.
  let body: string;
  try {
    body = await httpGetText(url.toString(), signal);
  } catch (error) {
    if (signal?.aborted) throw new Error('Web fetch was cancelled.');
    // Many news, finance, and research sites block plain server fetches or need
    // JavaScript. Jina Reader provides a clean, LLM-oriented rendering fallback.
    try {
      body = await httpGetText(`https://r.jina.ai/${url.toString()}`, signal);
    } catch (readerError) {
      if (signal?.aborted) throw new Error('Web fetch was cancelled.');
      return `Could not fetch ${url.toString()} directly (${friendlyNetworkError(error)}) or through the reader fallback (${friendlyNetworkError(readerError)}). Use the web_search snippets or fetch another result.`;
    }
  }
  // Pretty-print JSON; otherwise reduce the HTML to readable text.
  let content: string;
  try {
    content = JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    content = readableText(body);
    // A JavaScript-rendered page arrives as a nearly empty shell; the reader renders it.
    if (content.length < 400 && /<script\b/i.test(body)) {
      try {
        const rendered = (await httpGetText(`https://r.jina.ai/${url.toString()}`, signal)).trim();
        if (rendered.length > content.length) content = rendered;
      } catch { /* keep the direct text */ }
    }
  }
  return content.trim() ? truncateMiddle(content, MAX_OUTPUT) : 'No readable text content was found at this URL.';
}

/** One shared GET helper: browser-style User-Agent, a hard timeout, and the caller's cancel signal. */
async function httpGetText(url: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  if (!response.ok) throw new Error(`Request failed with HTTP ${response.status} for ${url}`);
  return response.text();
}

/** Turns a network error into a short plain phrase, such as a timeout notice. */
function friendlyNetworkError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/abort|timeout/i.test(message) || (error instanceof Error && error.name === 'TimeoutError')) return `timed out after ${Math.round(FETCH_TIMEOUT_MS / 1000)}s`;
  return message.replace(/^fetch failed(?::\s*)?/i, '') || 'network request failed';
}

/** Largest image download accepted, in bytes (15 MB). */
const MAX_IMAGE_BYTES = 15_000_000;

/** A downloaded image as base64, with its type and size. */
export interface FetchedWebImage { mime: string; base64: string; bytes: number }
/** Image links found on a page, returned when the URL was not an image itself. */
export interface WebImagePageResult { imageUrls: string[] }

/** Download one public image URL as bytes. If the URL turns out to be an HTML
 * page (a search result or article that merely references the image), return
 * the image URLs found on it instead so the caller can fetch the right one. */
export async function fetchWebImage(rawUrl: string, signal?: AbortSignal): Promise<FetchedWebImage | WebImagePageResult> {
  const url = assertPublicHttpUrl(rawUrl);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const response = await fetch(url.toString(), {
    headers: { 'User-Agent': USER_AGENT, Accept: 'image/*,text/html;q=0.8,*/*;q=0.5' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  if (!response.ok) throw new Error(`Request failed with HTTP ${response.status} for ${url}`);
  const declared = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (declared.includes('html')) return { imageUrls: extractImageUrls(await response.text(), response.url || url.toString()) };
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error(`Image is too large (${buffer.length} bytes; limit ${MAX_IMAGE_BYTES}).`);
  const sniffed = sniffImageMime(buffer);
  const mime = sniffed || (declared.startsWith('image/') ? declared : '');
  if (!mime) {
    // Some servers mislabel pages as octet-stream; if the body is HTML, still extract references.
    const head = buffer.subarray(0, 512).toString('utf8').toLowerCase();
    if (head.includes('<html') || head.includes('<!doctype')) return { imageUrls: extractImageUrls(buffer.toString('utf8'), response.url || url.toString()) };
    throw new Error(`"${rawUrl}" did not return a recognizable image (content-type ${declared || 'unknown'}).`);
  }
  return { mime, base64: buffer.toString('base64'), bytes: buffer.length };
}

/** Identify common raster/vector formats from magic bytes, ignoring the server's label. */
function sniffImageMime(buffer: Buffer): string {
  if (buffer.length < 12) return '';
  if (buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'image/bmp';
  if (buffer.toString('ascii', 4, 12) === 'ftypavif') return 'image/avif';
  const head = buffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'image/svg+xml';
  return '';
}

/** Pull likely image URLs out of an HTML page: og:image first, then <img> sources, absolute and deduplicated. */
function extractImageUrls(html: string, pageUrl: string, limit = 12): string[] {
  const found: string[] = [];
  const push = (raw: string) => {
    const candidate = String(raw || '').trim();
    if (!candidate || candidate.startsWith('data:')) return;
    try {
      const absolute = new URL(candidate, pageUrl).toString();
      if (/^https?:/i.test(absolute) && !found.includes(absolute)) found.push(absolute);
    } catch { /* skip malformed URLs */ }
  };
  let match: RegExpExecArray | null;
  const metaRe = /<meta[^>]+(?:property|name)=["'](?:og:image|twitter:image)["'][^>]+content=["']([^"']+)["']/gi;
  while ((match = metaRe.exec(html))) push(match[1]);
  const imgRe = /<img[^>]+src=["']([^"']+)["']/gi;
  while ((match = imgRe.exec(html)) && found.length < limit * 3) push(match[1]);
  return found.slice(0, limit);
}

/** Only public http(s) hosts are reachable - no loopback, link-local, or RFC1918 targets. */
export function assertPublicHttpUrl(rawUrl: string): URL {
  // The address must parse as a URL and use http or https.
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are allowed.');
  }
  const rawHost = url.hostname.toLowerCase();
  // Node's URL keeps the brackets in .hostname for an IPv6 literal (e.g. "[::1]").
  const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0') {
    throw new Error(`Refusing to fetch a local/private address: ${host}`);
  }
  // Block private and loopback IPv4 ranges.
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const isPrivate = a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
    if (isPrivate) throw new Error(`Refusing to fetch a local/private address: ${host}`);
  }
  // Block private and link-local IPv6 ranges.
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('::ffff:127.')) {
    throw new Error(`Refusing to fetch a local/private address: ${host}`);
  }
  return url;
}

/** DuckDuckGo's HTML endpoint wraps outbound links in a redirect; the real target lives in ?uddg=. */
function decodeDuckDuckGoUrl(href: string): string {
  try {
    const url = new URL(href.startsWith('//') ? `https:${href}` : href);
    const target = url.searchParams.get('uddg');
    return target ? decodeURIComponent(target) : href;
  } catch {
    return href;
  }
}

/** Prefer the page's <article>/<main> block so menus and sidebars do not crowd out the content. */
function readableText(html: string): string {
  const main = html.match(/<(article|main)\b[\s\S]*<\/\1>/i)?.[0];
  const text = main ? htmlToText(main) : '';
  return text.length >= 400 ? text : htmlToText(html);
}

/** Turn an HTML page into readable plain text: drop scripts/styles/navigation, keep line breaks, decode entities. */
function htmlToText(html: string): string {
  const withoutNonContent = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|svg|nav|footer|aside|form|iframe)\b[\s\S]*?<\/\1>/gi, '');
  const withBreaks = withoutNonContent.replace(/<\/(p|div|li|h[1-6]|tr|br)\s*>/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
  const stripped = withBreaks.replace(/<[^>]+>/g, ' ');
  return decodeEntities(stripped).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/** Replaces common HTML entities such as &amp; and &#39; with the characters they stand for. */
function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_match, code: string) => String.fromCharCode(Number(code)));
}

/** Keep the start and end of a long page, cutting the middle, so the model sees both context and footer. */
function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n...[truncated]...\n${text.slice(-half)}`;
}

/** Rounds a number down and keeps it between min and max, using the fallback when it is missing. */
function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  const number = Number.isFinite(value) ? Math.floor(value as number) : fallback;
  return Math.min(max, Math.max(min, number));
}
