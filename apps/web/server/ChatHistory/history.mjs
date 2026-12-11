import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

// Chat history is deliberately local-only. Credentials are never accepted by
// this store, and the database lives in the user's application-data directory.
export class ChatHistoryStore {
  // Opens (or creates) the database, makes the tables, and prepares the queries used when saving.
  constructor(databasePath = defaultDatabasePath(), sharedDirectory = defaultSharedHistoryDirectory(databasePath)) {
    mkdirSync(dirname(databasePath), { recursive: true });
    this.databasePath = databasePath;
    this.sharedDirectory = sharedDirectory;
    this.db = new DatabaseSync(databasePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        activity_json TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        UNIQUE(conversation_id, position)
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, position);
    `);
    // Existing installs keep their chat database; add the new optional work-log
    // column in place instead of rebuilding or deleting any history.
    try { this.db.exec("ALTER TABLE messages ADD COLUMN activity_json TEXT NOT NULL DEFAULT '[]'"); } catch {}
    this.upsertConversation = this.db.prepare(`
      INSERT INTO conversations (id, title, provider, model, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        provider = excluded.provider,
        model = excluded.model,
        updated_at = excluded.updated_at
    `);
    this.deleteMessages = this.db.prepare('DELETE FROM messages WHERE conversation_id = ?');
    this.insertMessage = this.db.prepare(`
      INSERT INTO messages (conversation_id, position, role, content, artifacts_json, activity_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
  }

  // Lists recent chats (newest first), merging the database with the shared history folder.
  list(limit = 100) {
    const databaseChats = this.db.prepare(`
      SELECT c.id, c.title, c.provider, c.model, c.created_at AS createdAt,
             c.updated_at AS updatedAt, COUNT(m.id) AS messageCount
      FROM conversations c
      LEFT JOIN messages m ON m.conversation_id = c.id
      GROUP BY c.id
      ORDER BY c.updated_at DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(500, Number(limit) || 100)));
    const merged = new Map(listSharedChats(this.sharedDirectory).map((chat) => [chat.id, chat]));
    for (const chat of databaseChats) {
      const shared = merged.get(chat.id);
      if (!shared || chat.updatedAt >= shared.updatedAt) merged.set(chat.id, chat);
    }
    return [...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(1, Math.min(500, Number(limit) || 100)));
  }

  // Loads one chat with all its messages, using whichever copy (database or shared file) is newer.
  get(id) {
    const conversation = this.db.prepare(`
      SELECT id, title, provider, model, created_at AS createdAt, updated_at AS updatedAt
      FROM conversations WHERE id = ?
    `).get(id);
    const shared = readSharedChat(this.sharedDirectory, id);
    if (!conversation) return shared;
    if (shared && shared.updatedAt > conversation.updatedAt) return shared;
    const rows = this.db.prepare(`
      SELECT role, content, artifacts_json AS artifactsJson, activity_json AS activityJson, created_at AS createdAt
      FROM messages WHERE conversation_id = ? ORDER BY position
    `).all(id);
    const saved = {
      ...conversation,
      messages: rows.map((row) => ({
        role: row.role,
        content: row.content,
        artifacts: safeJsonArray(row.artifactsJson),
        activityLog: safeJsonArray(row.activityJson),
        createdAt: row.createdAt
      }))
    };
    return saved;
  }

  // Saves a whole chat in one transaction (replacing its old messages), then writes the shared copy.
  save(input = {}) {
    const now = Date.now();
    const id = validId(input.id) ? input.id : randomUUID();
    const existing = this.db.prepare('SELECT created_at AS createdAt FROM conversations WHERE id = ?').get(id);
    const messages = sanitizeMessages(input.messages);
    const title = cleanTitle(input.title || deriveTitle(messages));
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.upsertConversation.run(id, title, cleanField(input.provider, 80), cleanField(input.model, 240), existing?.createdAt || now, now);
      this.deleteMessages.run(id);
      messages.forEach((message, position) => {
        this.insertMessage.run(id, position, message.role, message.content, JSON.stringify(message.artifacts), JSON.stringify(message.activityLog), message.createdAt || now);
      });
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    const saved = this.get(id);
    if (saved) writeSharedChat(this.sharedDirectory, saved);
    return saved;
  }

  // Removes a chat from both the database and the shared folder; true if either had it.
  delete(id) {
    const databaseDeleted = this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id).changes > 0;
    const sharedDeleted = deleteSharedChat(this.sharedDirectory, id);
    return databaseDeleted || sharedDeleted;
  }

  // Closes the database file when the server shuts down.
  close() { this.db.close(); }
}

// Picks where the database file lives: an environment override, else the per-user app-data folder.
export function defaultDatabasePath() {
  if (process.env.VECTRA_DATABASE_PATH) return process.env.VECTRA_DATABASE_PATH;
  const base = process.env.VECTRA_DATA_DIR
    || (process.platform === 'win32' ? process.env.LOCALAPPDATA : '')
    || (process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support') : join(homedir(), '.local', 'share'));
  return join(base, 'Vectra Web', 'vectra.sqlite');
}

// Picks the folder of per-chat JSON files that other Vectra apps can also read.
export function defaultSharedHistoryDirectory(databasePath = defaultDatabasePath()) {
  if (process.env.VECTRA_HISTORY_DIR) return process.env.VECTRA_HISTORY_DIR;
  if (process.env.VECTRA_DATABASE_PATH || databasePath !== defaultDatabasePath()) return join(dirname(databasePath), 'history');
  return join(homedir(), '.agent', 'vectra', 'history');
}

// Reads every chat file in the shared folder and returns summaries without the message bodies.
function listSharedChats(directory) {
  try {
    return readdirSync(directory)
      .filter((name) => /^[a-zA-Z0-9-]{8,80}\.json$/.test(name))
      .flatMap((name) => { const chat = readSharedChat(directory, name.slice(0, -5)); return chat ? [{ ...chat, messageCount: chat.messages.length, messages: undefined }] : []; })
      .map(({ messages: _messages, ...chat }) => chat);
  } catch { return []; }
}

// Reads one shared chat file; returns undefined if the id is invalid or the file is missing/broken.
function readSharedChat(directory, id) {
  if (!validId(id)) return undefined;
  try { return JSON.parse(readFileSync(join(directory, `${id}.json`), 'utf8')); }
  catch { return undefined; }
}

// Writes a chat to a temporary file and renames it, so a crash never leaves a half-written file.
function writeSharedChat(directory, chat) {
  mkdirSync(directory, { recursive: true });
  const target = join(directory, `${chat.id}.json`);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(chat), 'utf8');
  renameSync(temporary, target);
}

// Deletes one shared chat file; returns whether a file was actually removed.
function deleteSharedChat(directory, id) {
  if (!validId(id)) return false;
  try { rmSync(join(directory, `${id}.json`)); return true; }
  catch { return false; }
}

// Turns untrusted message data into a safe, size-limited list with only the fields we store.
function sanitizeMessages(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 500).map((message) => ({
    role: message?.role === 'assistant' ? 'assistant' : 'user',
    content: String(message?.content || '').slice(0, 4_000_000),
    artifacts: sanitizeArtifacts(message?.artifacts),
    activityLog: sanitizeActivity(message?.activityLog),
    createdAt: Number(message?.createdAt) || Date.now()
  }));
}

// Does the same clean-up for a message's downloadable files and images (at most 12 are kept).
function sanitizeArtifacts(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 12).map((artifact) => ({
    name: cleanField(artifact?.name || 'download', 240),
    mime: cleanField(artifact?.mime || 'application/octet-stream', 160),
    base64: String(artifact?.base64 || '').slice(0, 64_000_000),
    previewText: String(artifact?.previewText || '').slice(0, 4_000_000),
    view: artifact?.view === 'image' ? 'image' : undefined,
    title: cleanField(artifact?.title || '', 240),
    boxes: Array.isArray(artifact?.boxes) ? artifact.boxes.slice(0, 50) : undefined
  }));
}

// Does the same clean-up for a message's work log, the list of steps the assistant took.
function sanitizeActivity(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 200).map((step) => ({
    runId: cleanField(step?.runId || '', 160),
    tool: cleanField(step?.tool || '', 160),
    text: cleanField(step?.text || 'Activity', 500),
    role: cleanField(step?.role || '', 80),
    agent: step?.agent === true || undefined,
    status: ['active', 'done', 'failed'].includes(step?.status) ? step.status : 'done',
    input: String(step?.input || '').slice(0, 2400),
    output: String(step?.output || '').slice(0, 2400),
    at: Number(step?.at) || 0,
    until: Number(step?.until) || 0
  }));
}

// Uses the first user message as the chat title when none was given.
function deriveTitle(messages) {
  return messages.find((message) => message.role === 'user')?.content || 'New chat';
}
// Collapses whitespace and limits the title to 80 characters.
function cleanTitle(value) {
  const title = String(value || 'New chat').replace(/\s+/g, ' ').trim();
  return (title || 'New chat').slice(0, 80);
}
// Converts any value to trimmed text no longer than the given length.
function cleanField(value, length) { return String(value || '').trim().slice(0, length); }
// Accepts only simple ids (letters, digits, dashes) so an id can never be used as a file path.
function validId(value) { return typeof value === 'string' && /^[a-zA-Z0-9-]{8,80}$/.test(value); }
// Parses stored JSON text and returns an empty list instead of failing on bad data.
function safeJsonArray(value) { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; } }
