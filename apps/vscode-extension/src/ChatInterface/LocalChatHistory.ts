import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ChatMessage } from '../SharedUtilities/types';

/** One chat as it is stored on disk. */
export interface SavedChat {
  id: string;
  title: string;
  provider: string;
  model: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
}

/** Saves each chat as a JSON file in a folder on this computer, so chats survive a restart. */
export class LocalChatHistory {
  /** Uses ~/.agent/vectra/history unless VECTRA_HISTORY_DIR names another folder. */
  constructor(readonly directory = process.env.VECTRA_HISTORY_DIR || path.join(os.homedir(), '.agent', 'vectra', 'history')) {}

  /** All saved chats, newest first, with a message count in place of the messages. */
  list(): Array<Omit<SavedChat, 'messages'> & { messageCount: number }> {
    return this.readAll().map(({ messages, ...chat }) => ({ ...chat, messageCount: messages.length }));
  }

  /** One saved chat with its messages, or undefined when it does not exist. */
  get(id: string): SavedChat | undefined { return this.read(id); }

  /** Writes a chat to disk, keeping its original creation time, and returns what was saved. */
  save(messages: ChatMessage[], provider: string, model: string, id: string = randomUUID()): SavedChat {
    const previous = this.read(id);
    const now = Date.now();
    const chat: SavedChat = {
      id,
      title: titleFrom(messages),
      provider,
      model,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      messages: messages.slice(-300)
    };
    // Write to a temporary file first, then rename it, so a crash cannot leave a half-written chat.
    mkdirSync(this.directory, { recursive: true });
    const target = this.file(id);
    const temporary = `${target}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(chat), 'utf8');
    renameSync(temporary, target);
    return chat;
  }

  /** Removes a saved chat's file. */
  delete(id: string): void { rmSync(this.file(id), { force: true }); }

  /** Reads every valid chat file, newest first, limited to 500. */
  private readAll(): SavedChat[] {
    try {
      return readdirSync(this.directory)
        .filter((name) => /^[a-zA-Z0-9-]{8,80}\.json$/.test(name))
        .flatMap((name) => { const chat = this.read(name.slice(0, -5)); return chat ? [chat] : []; })
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 500);
    } catch { return []; }
  }

  /** Reads one chat file, refusing unsafe ids and filling in fields that older files lack. */
  private read(id: string): SavedChat | undefined {
    if (!/^[a-zA-Z0-9-]{8,80}$/.test(id)) return undefined;
    try {
      const chat = JSON.parse(readFileSync(this.file(id), 'utf8')) as SavedChat;
      chat.messages = (chat.messages || []).map((message) => ({
        ...message,
        id: message.id || randomUUID(),
        mode: message.mode || 'ask'
      }));
      return chat;
    }
    catch { return undefined; }
  }

  /** The path of the JSON file for a chat id. */
  private file(id: string): string { return path.join(this.directory, `${id}.json`); }
}

/** A chat's title: its first user message, shortened to 80 characters. */
function titleFrom(messages: ChatMessage[]): string {
  const text = messages.find((message) => message.role === 'user')?.content || 'New chat';
  return text.replace(/\s+/g, ' ').trim().slice(0, 80) || 'New chat';
}
