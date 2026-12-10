// Beginner guide: The extension's web tools are a thin wrapper around the shared live-web
// implementation, so all agent paths use the same search, cleanup, and SSRF policy.
import { searchWeb, fetchWebPage } from './web/liveWeb';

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
