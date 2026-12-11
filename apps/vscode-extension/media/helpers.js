function button(label, className, handler) {
  // Makes a button with a label, CSS classes and a click handler.
  const element = document.createElement('button');
  element.className = className;
  element.textContent = label;
  element.addEventListener('click', handler);
  return element;
}

// The display name of a model provider.
function providerLabel(provider) {
  return ({
    llamaCpp: 'Local llama.cpp', ollama: 'Ollama', chatgpt: 'ChatGPT', openai: 'OpenAI',
    anthropic: 'Anthropic', gemini: 'Gemini', openaiCompatible: 'OpenAI-compatible'
  })[provider] || provider;
}

// Cuts a long name down to `length` characters.
function shortName(value, length) {
  return String(value).length > length ? `${String(value).slice(0, length - 1)}…` : String(value);
}

// A file size in B, KB or MB.
function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

// The short tag shown before an attachment's name.
function iconFor(kind) {
  return kind === 'pdf' ? 'PDF' : kind === 'document' ? 'DOC' : kind === 'image' ? 'IMG' : kind === 'text' ? 'FILE' : 'BIN';
}
