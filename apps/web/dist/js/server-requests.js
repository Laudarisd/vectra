export { request, api, streamChat, streamProgressRequest };

/** Calls the server and returns its JSON reply; throws an Error when the server reports a failure. */
async function request(path, options = {}) {
  const init = { method: options.method || 'GET', headers: {}, signal: options.signal };
  if (options.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(options.body);
  }
  const response = await fetch(path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Request failed: HTTP ${response.status}`);
    error.code = data.code;
    throw error;
  }
  return data;
}
/** Shortcut for a POST request with a JSON body. */
async function api(path, body) {
  return request(path, { method: 'POST', body: body || {} });
}

/**
 * `/api/chat` responds as an SSE stream: `{delta}` events append text as
 * the model produces it, `{replace}` swaps in a corrected full answer (the
 * rare false-attachment-refusal retry), and `{done}` carries the final
 * artifacts. Consuming it this way — rather than waiting for one JSON body
 * — is what makes a slow local generation show visible progress.
 */
async function streamChat(body, signal, onDelta, onProgress) {
  const response = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  if (!response.ok || !response.body) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `Request failed: HTTP ${response.status}`);
  }
  // Read the reply piece by piece; a piece can end mid-line, so the unfinished part waits in `buffer`.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const result = { text: '', artifacts: [], attachments: [] };
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let event;
      try { event = JSON.parse(payload); } catch { continue; }
      // Only `data:` lines holding JSON reach here; pass each kind of event to the matching callback.
      if (event.error) throw new Error(event.error);
      if (typeof event.progress === 'string') onProgress?.({ type: 'progress', message: event.progress });
      if (event.subagent) onProgress?.({ type: 'subagent', subagent: event.subagent });
      if (event.activity) onProgress?.({ type: 'activity', activity: event.activity });
      if (typeof event.thinking === 'string') onProgress?.({ type: 'thinking', delta: event.thinking });
      if (typeof event.delta === 'string') { result.text += event.delta; onDelta?.(result.text); }
      if (typeof event.replace === 'string') { result.text = event.replace; onDelta?.(result.text); }
      if (event.done) { result.artifacts = event.artifacts || []; result.attachments = event.attachments || []; }
    }
  }
  return result;
}

/**
 * Same SSE contract as streamChat() but for a long-running download: the
 * server sends {bytesDone,totalBytes} progress events instead of text
 * deltas, and a final event carrying whatever the operation returns
 * (modelPath/mmprojPath, or serverPath for a llama.cpp install).
 */
async function streamProgressRequest(url, body, onProgress, signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });
  if (!response.ok || !response.body) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `Request failed: HTTP ${response.status}`);
  }
  // Read the stream line by line, the same way streamChat() does.
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let event;
      try { event = JSON.parse(payload); } catch { continue; }
      // The final event is kept as the result; every other event reports progress.
      if (event.error) throw new Error(event.error);
      if (event.done) result = event;
      else onProgress?.(event);
    }
  }
  if (!result) throw new Error('The server closed the connection before finishing.');
  return result;
}
