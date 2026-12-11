import * as https from 'node:https';
import { Readable } from 'node:stream';
import { VisibleModelTextStream } from './modelText';

/** Like `fetch`, but can optionally skip HTTPS certificate checks for servers with self-signed certificates. */
async function fetchWithTls(url: string, init: RequestInit, allowInsecureTls = false): Promise<Response> {
  // The normal case uses the standard `fetch`; the rest is a hand-made request for the insecure option.
  if (!allowInsecureTls || !url.toLowerCase().startsWith('https://')) return fetch(url, init);
  return new Promise<Response>((resolve, reject) => {
    const target = new URL(url);
    const request = https.request(target, {
      method: init.method ?? 'GET',
      headers: init.headers as Record<string, string> | undefined,
      rejectUnauthorized: false
    }, (incoming) => {
      const body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
      resolve(new Response(body, {
        status: incoming.statusCode ?? 500,
        statusText: incoming.statusMessage,
        headers: incoming.headers as Record<string, string>
      }));
    });
    request.on('error', reject);
    // Let the caller cancel the request, and stop listening for cancellation once it has closed.
    const abort = () => request.destroy(new Error('Request cancelled.'));
    init.signal?.addEventListener('abort', abort, { once: true });
    request.on('close', () => init.signal?.removeEventListener('abort', abort));
    // Send the request body, if there is one, and finish the request.
    if (init.body != null) request.write(init.body as string | Uint8Array);
    request.end();
  });
}

/** Sends a request and returns the reply parsed as JSON; fails on error statuses, timeouts and cancellation. */
export async function fetchJson<T>(
  url: string,
  init: RequestInit,
  timeoutMs = 120_000,
  allowInsecureTls = false
): Promise<T> {
  // One stop switch for the request, triggered by either the time limit or the caller cancelling.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const externalSignal = init.signal;

  const abortFromExternal = () => controller.abort();
  externalSignal?.addEventListener('abort', abortFromExternal, { once: true });

  try {
    const response = await fetchWithTls(url, { ...init, signal: controller.signal }, allowInsecureTls);
    const raw = await response.text();
    let parsed: unknown = undefined;

    // Read the reply as JSON when possible, otherwise keep it as plain text.
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = raw;
      }
    }

    // Turn an error status into an error that includes the start of the server's explanation.
    if (!response.ok) {
      const detail = typeof parsed === 'string' ? parsed : JSON.stringify(parsed);
      throw new Error(`HTTP ${response.status} ${response.statusText}: ${detail.slice(0, 2000)}`);
    }

    return parsed as T;
  } catch (error) {
    // Say clearly whether the request was cancelled by the caller or ran out of time.
    if (controller.signal.aborted) {
      throw new Error(externalSignal?.aborted ? 'Request cancelled.' : `Request timed out after ${timeoutMs / 1000}s.`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener('abort', abortFromExternal);
  }
}

/** Options for the streaming helpers below. */
export interface StreamOptions {
  /** Called with each new piece of answer text as it arrives. */
  onDelta?: (delta: string) => void;
  /** Receives text inside <think> tags, streamed live for the "Thinking..." UI. */
  onThinking?: (delta: string) => void;
  /** Reset on every received chunk, so a long-but-still-producing local generation is never killed by a total-duration cap. */
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  allowInsecureTls?: boolean;
}

/**
 * Consumes an OpenAI-compatible `text/event-stream` chat-completions response
 * (`data: {...}\n\n`, terminated by `data: [DONE]`) and returns the full text.
 * The idle timer — not a total-duration timer — is what lets slow local/CPU
 * token generation run for as long as it keeps producing output.
 */
export async function streamSse(
  url: string,
  init: RequestInit,
  options: StreamOptions = {}
): Promise<string> {
  return consumeStream(url, init, options, (line, onDelta) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    try {
      const json = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
      const delta = json.choices?.[0]?.delta?.content ?? '';
      if (delta) onDelta(delta);
    } catch {
      // Ignore keep-alive/partial lines; the buffer carries the remainder to the next chunk.
    }
  });
}

/** Consumes an Ollama-style newline-delimited JSON stream (`{"message":{"content":"..."}}\n`). */
export async function streamNdjson(
  url: string,
  init: RequestInit,
  options: StreamOptions = {}
): Promise<string> {
  return consumeStream(url, init, options, (line, onDelta) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const json = JSON.parse(trimmed) as { message?: { content?: string }; error?: string };
      if (json.error) throw new Error(json.error);
      const delta = json.message?.content ?? '';
      if (delta) onDelta(delta);
    } catch (error) {
      if (error instanceof Error && trimmed.includes('"error"')) throw error;
    }
  });
}

/** Shared streaming loop: reads the reply line by line and lets `handleLine` pull the text out of each line. */
async function consumeStream(
  url: string,
  init: RequestInit,
  options: StreamOptions,
  handleLine: (line: string, onDelta: (delta: string) => void) => void
): Promise<string> {
  const { onDelta, idleTimeoutMs = 120_000, signal: externalSignal } = options;
  const controller = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout>;
  // Restarts the countdown that stops the request when no data arrives for too long.
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(), idleTimeoutMs);
  };
  const abortFromExternal = () => controller.abort();
  externalSignal?.addEventListener('abort', abortFromExternal, { once: true });
  resetIdle();

  try {
    const response = await fetchWithTls(url, { ...init, signal: controller.signal }, options.allowInsecureTls);
    if (!response.ok || !response.body) {
      const raw = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status} ${response.statusText}: ${raw.slice(0, 2000)}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    // Separates the model's hidden thinking from the answer text shown to the user.
    const visible = new VisibleModelTextStream(onDelta, options.onThinking);
    const collect = (delta: string) => visible.push(delta);

    // Read chunks until the server finishes, handing over complete lines and keeping any unfinished one.
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetIdle();
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) handleLine(line, collect);
    }
    if (buffer.trim()) handleLine(buffer, collect);
    return visible.finish();
  } catch (error) {
    // Say clearly whether the request was cancelled by the caller or the model went silent.
    if (controller.signal.aborted) {
      throw new Error(
        externalSignal?.aborted
          ? 'Request cancelled.'
          : `Local model produced no output for ${Math.round(idleTimeoutMs / 1000)}s and was stopped.`
      );
    }
    throw error;
  } finally {
    clearTimeout(idleTimer!);
    externalSignal?.removeEventListener('abort', abortFromExternal);
  }
}
