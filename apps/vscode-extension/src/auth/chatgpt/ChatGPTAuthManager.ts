// Beginner guide: Signs the user in to ChatGPT in the browser and keeps that session fresh.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, Server } from 'node:http';
import * as vscode from 'vscode';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { ChatGPTIdentity, ChatGPTSession, ChatGPTTokenResponse } from './types';

const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
const REVOKE_URL = 'https://auth.openai.com/api/accounts/oauth/revoke';
const ISSUER = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const SESSION_KEY = 'vectra.chatgpt.session';
const HOST_KEY = 'vectra.chatgpt.hostId';
const JWKS = createRemoteJWKSet(new URL('https://auth.openai.com/.well-known/jwks.json'));

export class ChatGPTAuthManager {
  private refreshPromise?: Promise<ChatGPTSession>;

  constructor(private readonly context: vscode.ExtensionContext) {}

  async isSignedIn(): Promise<boolean> { return Boolean(await this.readSession()); }

  async identity(): Promise<ChatGPTIdentity | undefined> {
    const session = await this.readSession();
    return session ? { email: session.email, name: session.name, subject: session.subject } : undefined;
  }

  async signIn(): Promise<ChatGPTIdentity> {
    const current = await this.readSession();
    const hostId = await this.hostId();
    const state = randomUrlSafe(32);
    const nonce = randomUrlSafe(32);
    const verifier = randomUrlSafe(64);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const callback = await openCallbackServer(state);
    const clientId = current?.clientId || 'dynamic_agent_client';
    const authorization = new URL(AUTHORIZE_URL);
    authorization.searchParams.set('response_type', 'code');
    authorization.searchParams.set('client_id', clientId);
    authorization.searchParams.set('redirect_uri', callback.redirectUri);
    authorization.searchParams.set('scope', SCOPES);
    authorization.searchParams.set('resource', RESOURCE);
    authorization.searchParams.set('state', state);
    authorization.searchParams.set('nonce', nonce);
    authorization.searchParams.set('code_challenge', challenge);
    authorization.searchParams.set('code_challenge_method', 'S256');
    authorization.searchParams.set('ext_agent_host_id', hostId);
    if (current) {
      authorization.searchParams.set('id_token_hint', current.idToken);
      authorization.searchParams.set('login_hint', current.email);
    } else {
      authorization.searchParams.set('agent_name_hint', 'Vectra');
    }

    const opened = await vscode.env.openExternal(vscode.Uri.parse(authorization.toString()));
    if (!opened) {
      callback.close();
      throw new Error('Could not open the browser for ChatGPT sign-in.');
    }

    const result = await callback.result;
    const issuedClientId = result.clientId || current?.clientId;
    if (!issuedClientId || issuedClientId === 'dynamic_agent_client') throw new Error('ChatGPT did not return an issued client ID.');
    if (current && issuedClientId !== current.clientId) throw new Error('ChatGPT returned a different client registration than the selected account.');
    const tokens = await exchangeCode(result.code, issuedClientId, verifier, callback.redirectUri);
    if (!tokens.id_token || !tokens.refresh_token) throw new Error('ChatGPT sign-in did not return the required identity and refresh tokens.');
    const identity = await verifyIdentity(tokens.id_token, issuedClientId, nonce);
    const scopes = splitScopes(tokens.scope);
    if (!scopes.includes('chatgpt.tokens.use.direct')) throw new Error('ChatGPT plan access was not granted. Sign in again and allow Vectra to use your plan.');
    const session: ChatGPTSession = {
      ...identity,
      clientId: issuedClientId,
      hostId,
      idToken: tokens.id_token,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      earliestRefreshAt: normalizeRefreshTime(tokens.earliest_refresh_at),
      scopes
    };
    await this.saveSession(session);
    return identity;
  }

  async accessToken(): Promise<string> {
    const session = await this.readSession();
    if (!session) throw new Error('Connect ChatGPT first.');
    if (Date.now() < session.expiresAt - 60_000) return session.accessToken;
    return (await this.refresh(session)).accessToken;
  }

  async signOut(): Promise<void> {
    const session = await this.readSession();
    if (session) {
      try {
        await fetch(REVOKE_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: session.refreshToken, token_type_hint: 'refresh_token', client_id: session.clientId })
        });
      } catch { /* Local sign-out still succeeds when remote revocation is temporarily unavailable. */ }
    }
    await this.context.secrets.delete(SESSION_KEY);
  }

  private async refresh(session: ChatGPTSession): Promise<ChatGPTSession> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.performRefresh(session).finally(() => { this.refreshPromise = undefined; });
    return this.refreshPromise;
  }

  private async performRefresh(session: ChatGPTSession): Promise<ChatGPTSession> {
    if (session.earliestRefreshAt && Date.now() < session.earliestRefreshAt) {
      throw new Error('ChatGPT asked Vectra to wait before refreshing this session. Try again shortly.');
    }
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: session.clientId,
        refresh_token: session.refreshToken,
        resource: RESOURCE
      })
    });
    const tokens = await readTokenResponse(response, 'refresh ChatGPT');
    const next: ChatGPTSession = {
      ...session,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || session.refreshToken,
      idToken: tokens.id_token || session.idToken,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      earliestRefreshAt: normalizeRefreshTime(tokens.earliest_refresh_at),
      scopes: tokens.scope ? splitScopes(tokens.scope) : session.scopes
    };
    await this.saveSession(next);
    return next;
  }

  private async hostId(): Promise<string> {
    const saved = this.context.globalState.get<string>(HOST_KEY);
    if (saved) return saved;
    const value = `urn:uuid:${randomUUID()}`;
    await this.context.globalState.update(HOST_KEY, value);
    return value;
  }

  private async readSession(): Promise<ChatGPTSession | undefined> {
    const raw = await this.context.secrets.get(SESSION_KEY);
    if (!raw) return undefined;
    try { return JSON.parse(raw) as ChatGPTSession; }
    catch { await this.context.secrets.delete(SESSION_KEY); return undefined; }
  }

  private async saveSession(session: ChatGPTSession): Promise<void> {
    await this.context.secrets.store(SESSION_KEY, JSON.stringify(session));
  }
}

async function exchangeCode(code: string, clientId: string, verifier: string, redirectUri: string): Promise<ChatGPTTokenResponse> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE })
  });
  return readTokenResponse(response, 'complete ChatGPT sign-in');
}

async function readTokenResponse(response: Response, action: string): Promise<ChatGPTTokenResponse> {
  const text = await response.text();
  if (!response.ok) throw new Error(`Could not ${action}: ${safeServerMessage(text, response.status)}`);
  try { return JSON.parse(text) as ChatGPTTokenResponse; }
  catch { throw new Error(`Could not ${action}: OpenAI returned an invalid token response.`); }
}

async function verifyIdentity(idToken: string, clientId: string, nonce: string): Promise<ChatGPTIdentity> {
  const { payload } = await jwtVerify(idToken, JWKS, { issuer: ISSUER, audience: clientId });
  if (payload.nonce !== nonce) throw new Error('ChatGPT sign-in nonce validation failed.');
  if (!payload.sub || typeof payload.email !== 'string') throw new Error('ChatGPT did not return a valid account identity.');
  return { subject: payload.sub, email: payload.email, name: typeof payload.name === 'string' ? payload.name : undefined };
}

function openCallbackServer(expectedState: string): Promise<{ redirectUri: string; result: Promise<{ code: string; clientId?: string }>; close(): void }> {
  return new Promise((resolve, reject) => {
    let server: Server;
    let settled = false;
    let finish: (value: { code: string; clientId?: string }) => void;
    let fail: (error: Error) => void;
    const result = new Promise<{ code: string; clientId?: string }>((res, rej) => { finish = res; fail = rej; });
    const timer = setTimeout(() => {
      if (!settled) { settled = true; server.close(); fail(new Error('ChatGPT sign-in timed out.')); }
    }, 5 * 60_000);
    server = createServer((request, response) => {
      const url = new URL(request.url || '/', 'http://127.0.0.1');
      if (url.pathname !== '/auth/callback') { response.writeHead(404).end(); return; }
      const state = url.searchParams.get('state');
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      if (state !== expectedState) {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Vectra could not verify this sign-in. You may close this tab.');
        return;
      }
      response.writeHead(error || !code ? 400 : 200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(error || !code ? '<h2>ChatGPT sign-in was not completed.</h2><p>You may close this tab.</p>' : '<h2>ChatGPT connected to Vectra.</h2><p>You may close this tab and return to VS Code.</p>');
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      if (error || !code) fail(new Error(error === 'access_denied' ? 'ChatGPT sign-in was cancelled.' : `ChatGPT sign-in failed: ${error || 'missing authorization code'}`));
      else finish({ code, clientId: url.searchParams.get('client_id') || undefined });
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { server.close(); reject(new Error('Could not start the local ChatGPT sign-in callback.')); return; }
      resolve({
        redirectUri: `http://127.0.0.1:${address.port}/auth/callback`,
        result,
        close: () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          server.close();
        }
      });
    });
  });
}

function randomUrlSafe(bytes: number): string { return randomBytes(bytes).toString('base64url'); }
function splitScopes(value?: string): string[] { return (value || '').split(/\s+/).filter(Boolean); }
function normalizeRefreshTime(value?: number): number | undefined {
  if (!value) return undefined;
  return value > 10_000_000_000 ? value : value * 1000;
}
function safeServerMessage(text: string, status: number): string {
  try {
    const data = JSON.parse(text) as { error?: { message?: string }; detail?: string };
    return data.error?.message || data.detail || `OpenAI returned HTTP ${status}.`;
  } catch { return `OpenAI returned HTTP ${status}.`; }
}
