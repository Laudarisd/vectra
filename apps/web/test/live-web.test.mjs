import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchWebPage, liveInformationQuery, searchWeb } from '../core/dist/ToolCollections/Web/liveWeb.js';

test('live-information routing catches weather without hijacking ordinary questions', () => {
  assert.equal(liveInformationQuery('how is weather in Sydney?'), 'how is weather in Sydney?');
  assert.equal(liveInformationQuery('latest Node.js version'), 'latest Node.js version');
  assert.equal(liveInformationQuery('explain dependency injection'), undefined);
});

test('web search falls back when the primary provider times out', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (calls.length === 1) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    if (calls.length === 2) return new Response('<html>No result links here</html>', { status: 200 });
    return new Response('<?xml version="1.0"?><rss><channel><item><title>Kathmandu Weather</title><link>https://example.com/weather</link><description>Current conditions in Kathmandu</description></item></channel></rss>', { status: 200 });
  };
  try {
    const result = await searchWeb('Kathmandu conditions', 5);
    assert.equal(calls.length, 3);
    assert.match(result, /Kathmandu Weather/);
    assert.match(result, /Current conditions in Kathmandu/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('web search returns an actionable observation after every provider fails', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new TypeError('fetch failed'); };
  try {
    assert.match(await searchWeb('weather Kathmandu'), /internet, DNS, VPN, or firewall/i);
  } finally {
    global.fetch = originalFetch;
  }
});

test('web page timeout returns a recoverable observation', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); };
  try {
    assert.match(await fetchWebPage('https://example.com/weather'), /timed out.*web_search snippets/i);
  } finally {
    global.fetch = originalFetch;
  }
});

test('web page fetch uses the reader fallback for blocked dynamic sites', async () => {
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (calls.length === 1) throw new TypeError('fetch failed');
    return new Response('Title: Market update\n\nReadable live market content.', { status: 200 });
  };
  try {
    assert.match(await fetchWebPage('https://example.com/market'), /Readable live market content/);
    assert.match(calls[1], /^https:\/\/r\.jina\.ai\/https:\/\/example\.com\/market$/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('paper searches use structured OpenAlex metadata', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    assert.match(String(url), /api\.openalex\.org\/works/);
    return new Response(JSON.stringify({ results: [{ display_name: 'Reliable Agents', doi: 'https://doi.org/10.1/test', publication_year: 2026, cited_by_count: 12, authorships: [{ author: { display_name: 'Ada Researcher' } }], primary_location: { source: { display_name: 'AI Journal' } } }] }), { status: 200 });
  };
  try {
    const result = await searchWeb('research papers about reliable agents', 3);
    assert.match(result, /Reliable Agents/);
    assert.match(result, /Ada Researcher.*2026.*12 citations/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('a weather question is answered from the forecast service even when every search engine fails', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const target = String(url);
    if (/geocoding-api\.open-meteo\.com/.test(target)) {
      const name = new URL(target).searchParams.get('name');
      return new Response(JSON.stringify(name === 'seoul' ? { results: [{ name: 'Seoul', country: 'South Korea', latitude: 37.5, longitude: 127 }] } : {}));
    }
    if (/api\.open-meteo\.com/.test(target)) {
      return new Response(JSON.stringify({
        timezone: 'Asia/Seoul',
        current: { time: '2026-12-10T13:00', temperature_2m: 3.9, apparent_temperature: 1.1, relative_humidity_2m: 92, precipitation: 0.1, weather_code: 53, wind_speed_10m: 7.4 },
        daily: { time: ['2026-12-10'], weather_code: [61], temperature_2m_min: [2.5], temperature_2m_max: [5.2], precipitation_probability_max: [100] }
      }));
    }
    throw new TypeError('fetch failed');
  };
  try {
    const result = await searchWeb('Get me the weather of seoul south korea?');
    assert.match(result, /LIVE WEATHER for Seoul, South Korea/);
    assert.match(result, /Now: 3\.9°C, feels like 1\.1°C, drizzle/);
    assert.match(result, /2026-12-10: light rain, 2\.5 to 5\.2°C, 100% chance/);
  } finally {
    global.fetch = originalFetch;
  }
});

test('unrelated results from a search engine are never passed on as evidence', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (/wikipedia\.org/.test(String(url))) return new Response(JSON.stringify({ query: { search: [{ title: 'President of France', snippet: 'The president of France is the head of state.' }] } }));
    if (/bing\.com/.test(String(url))) return new Response('<rss><channel><item><title>Free VPN download</title><link>https://example.com/vpn</link><description>The president of deals</description></item></channel></rss>');
    return new Response('<html><div class="anomaly-modal">Select all squares</div></html>', { status: 202 });
  };
  try {
    const result = await searchWeb('who is the president of france', 3);
    assert.match(result, /President of France - Wikipedia/);
    assert.doesNotMatch(result, /VPN/);
  } finally {
    global.fetch = originalFetch;
  }
});
