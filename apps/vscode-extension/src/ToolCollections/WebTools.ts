import { searchWeb, fetchWebPage } from './Web/liveWeb';

/** Thin wrapper that gives the tool executor access to the shared live-web functions. */
export class WebTools {
  /** web_search: find pages for docs, news, weather, prices, and other live data. */
  search(query: string, maxResults: number | undefined, signal?: AbortSignal): Promise<string> {
    return searchWeb(query, maxResults, signal);
  }

  /** web_fetch: read one public page as plain text. */
  fetch(rawUrl: string, signal?: AbortSignal): Promise<string> {
    return fetchWebPage(rawUrl, signal);
  }
}
