import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, Server } from 'node:http';
import * as vscode from 'vscode';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { ChatGPTIdentity, ChatGPTSession, ChatGPTTokenResponse } from './types';

/** Web page the browser opens so the user can sign in and approve access. */
const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize';
/** Address where a sign-in code, or an old session, is swapped for fresh tokens. */
const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token';
/** Address used to cancel a session on OpenAI's side when signing out. */
const REVOKE_URL = 'https://auth.openai.com/api/accounts/oauth/revoke';
/** Who must have issued the identity token for it to be trusted. */
const ISSUER = 'https://auth.openai.com';
/** The API the tokens are requested for. */
const RESOURCE = 'https://api.openai.com/v1';
/** The permissions Vectra asks for; the last one allows using the user's ChatGPT plan. */
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
/** Name under which the session is kept in VS Code's encrypted secret storage. */
const SESSION_KEY = 'vectra.chatgpt.session';
/** Name under which this installation's ID is kept in VS Code's ordinary storage. */
const HOST_KEY = 'vectra.chatgpt.hostId';
/** OpenAI's public signing keys, downloaded when needed to check identity tokens are genuine. */
const JWKS = createRemoteJWKSet(new URL('https://auth.openai.com/.well-known/jwks.json'));

/** Handles signing in to ChatGPT, keeping the session fresh, and signing out. */
export class ChatGPTAuthManager {
  /** The refresh currently in progress, shared so that overlapping requests do not refresh twice. */
  private refreshPromise?: Promise<ChatGPTSession>;

  /** Keeps the extension context, which gives access to VS Code's storage. */
  constructor(private readonly context: vscode.ExtensionContext) {}

  /** True when a saved session exists. */
  async isSignedIn(): Promise<boolean> { return Boolean(await this.readSession()); }

  /** Returns who is signed in (email, name, account ID), or undefined when nobody is. */
  async identity(): Promise<ChatGPTIdentity | undefined> {
    const session = await this.readSession();
    return session ? { email: session.email, name: session.name, subject: session.subject } : undefined;
  }

  /** Runs the whole browser sign-in and saves the resulting session. */
  async signIn(): Promise<ChatGPTIdentity> {
    const current = await this.readSession();
    const hostId = await this.hostId();
    // Make one-time random values that prove the reply belongs to this sign-in attempt.
    const state = randomUrlSafe(32);
    const nonce = randomUrlSafe(32);
    const verifier = randomUrlSafe(64);
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    // Start a small local web server that the browser is sent back to after sign-in.
    const callback = await openCallbackServer(state);
    // Reuse the client ID from an earlier sign-in, or use the placeholder that asks for a new one.
    const clientId = current?.clientId || 'dynamic_agent_client';
    // Build the sign-in page address with everything OpenAI needs to know about the request.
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
    // When signing in again, point at the same account; otherwise suggest a name for this app.
    if (current) {
      authorization.searchParams.set('id_token_hint', current.idToken);
      authorization.searchParams.set('login_hint', current.email);
    } else {
      authorization.searchParams.set('agent_name_hint', 'Vectra');
    }

    // Open the sign-in page in the user's browser.
    const opened = await vscode.env.openExternal(vscode.Uri.parse(authorization.toString()));
    if (!opened) {
      callback.close();
      throw new Error('Could not open the browser for ChatGPT sign-in.');
    }

    // Wait for the browser to come back, then make sure a real client ID for the same account was issued.
    const result = await callback.result;
    const issuedClientId = result.clientId || current?.clientId;
    if (!issuedClientId || issuedClientId === 'dynamic_agent_client') throw new Error('ChatGPT did not return an issued client ID.');
    if (current && issuedClientId !== current.clientId) throw new Error('ChatGPT returned a different client registration than the selected account.');
    // Swap the one-time code for tokens, then check the identity and the granted permissions.
    const tokens = await exchangeCode(result.code, issuedClientId, verifier, callback.redirectUri);
    if (!tokens.id_token || !tokens.refresh_token) throw new Error('ChatGPT sign-in did not return the required identity and refresh tokens.');
    const identity = await verifyIdentity(tokens.id_token, issuedClientId, nonce);
    const scopes = splitScopes(tokens.scope);
    if (!scopes.includes('chatgpt.tokens.use.direct')) throw new Error('ChatGPT plan access was not granted. Sign in again and allow Vectra to use your plan.');
    // Put everything into one session record and store it securely.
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

  /** Returns a usable access token, refreshing it first when it expires within the next minute. */
  async accessToken(): Promise<string> {
    const session = await this.readSession();
    if (!session) throw new Error('Connect ChatGPT first.');
    if (Date.now() < session.expiresAt - 60_000) return session.accessToken;
    return (await this.refresh(session)).accessToken;
  }

  /** Asks OpenAI to cancel the session, then removes it from this computer either way. */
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

  /** Starts a refresh, or joins the one already running so only one request is sent at a time. */
  private async refresh(session: ChatGPTSession): Promise<ChatGPTSession> {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.performRefresh(session).finally(() => { this.refreshPromise = undefined; });
    return this.refreshPromise;
  }

  /** Trades the saved refresh token for new tokens and saves the updated session. */
  private async performRefresh(session: ChatGPTSession): Promise<ChatGPTSession> {
    // Respect the server's "do not refresh before this time" instruction.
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
    // Keep the old values for anything the server did not send again.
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

  /** Returns a random ID for this installation, created once and reused afterwards. */
  private async hostId(): Promise<string> {
    const saved = this.context.globalState.get<string>(HOST_KEY);
    if (saved) return saved;
    const value = `urn:uuid:${randomUUID()}`;
    await this.context.globalState.update(HOST_KEY, value);
    return value;
  }

  /** Loads the saved session from secret storage; an unreadable one is deleted and treated as signed out. */
  private async readSession(): Promise<ChatGPTSession | undefined> {
    const raw = await this.context.secrets.get(SESSION_KEY);
    if (!raw) return undefined;
    try { return JSON.parse(raw) as ChatGPTSession; }
    catch { await this.context.secrets.delete(SESSION_KEY); return undefined; }
  }

  /** Writes the session to VS Code's encrypted secret storage. */
  private async saveSession(session: ChatGPTSession): Promise<void> {
    await this.context.secrets.store(SESSION_KEY, JSON.stringify(session));
  }
}

/** Swaps the one-time code from the browser for access, refresh, and identity tokens. */
async function exchangeCode(code: string, clientId: string, verifier: string, redirectUri: string): Promise<ChatGPTTokenResponse> {
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: redirectUri, resource: RESOURCE })
  });
  return readTokenResponse(response, 'complete ChatGPT sign-in');
}

/** Reads the token server's reply, turning failures into an error that names the step that failed. */
async function readTokenResponse(response: Response, action: string): Promise<ChatGPTTokenResponse> {
  const text = await response.text();
  if (!response.ok) throw new Error(`Could not ${action}: ${safeServerMessage(text, response.status)}`);
  try { return JSON.parse(text) as ChatGPTTokenResponse; }
  catch { throw new Error(`Could not ${action}: OpenAI returned an invalid token response.`); }
}

/** Checks the identity token is genuine and meant for this sign-in, then returns who signed in. */
async function verifyIdentity(idToken: string, clientId: string, nonce: string): Promise<ChatGPTIdentity> {
  const { payload } = await jwtVerify(idToken, JWKS, { issuer: ISSUER, audience: clientId });
  if (payload.nonce !== nonce) throw new Error('ChatGPT sign-in nonce validation failed.');
  if (!payload.sub || typeof payload.email !== 'string') throw new Error('ChatGPT did not return a valid account identity.');
  return { subject: payload.sub, email: payload.email, name: typeof payload.name === 'string' ? payload.name : undefined };
}

/** Starts a temporary web server on this computer that receives the browser's sign-in result. */
function openCallbackServer(expectedState: string): Promise<{ redirectUri: string; result: Promise<{ code: string; clientId?: string }>; close(): void }> {
  return new Promise((resolve, reject) => {
    // `settled` makes sure the sign-in result is delivered only once (success, failure, or timeout).
    let server: Server;
    let settled = false;
    let finish: (value: { code: string; clientId?: string }) => void;
    let fail: (error: Error) => void;
    const result = new Promise<{ code: string; clientId?: string }>((res, rej) => { finish = res; fail = rej; });
    // Give up if the user has not finished signing in after five minutes.
    const timer = setTimeout(() => {
      if (!settled) { settled = true; server.close(); fail(new Error('ChatGPT sign-in timed out.')); }
    }, 5 * 60_000);
    // Handle the browser's return visit.
    server = createServer((request, response) => {
      const url = new URL(request.url || '/', 'http://127.0.0.1');
      // Ignore every address except the callback path.
      if (url.pathname !== '/auth/callback') { response.writeHead(404).end(); return; }
      const state = url.searchParams.get('state');
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      // Reject visits that do not carry the random value made for this sign-in attempt.
      if (state !== expectedState) {
        response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Vectra could not verify this sign-in. You may close this tab.');
        return;
      }
      // Show the user a short success or failure page in the browser tab.
      response.writeHead(error || !code ? 400 : 200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(error || !code ? '<h2>ChatGPT sign-in was not completed.</h2><p>You may close this tab.</p>' : '<h2>ChatGPT connected to Vectra.</h2><p>You may close this tab and return to VS Code.</p>');
      // Stop the server and hand the result (or the error) back to the waiting sign-in.
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.close();
      if (error || !code) fail(new Error(error === 'access_denied' ? 'ChatGPT sign-in was cancelled.' : `ChatGPT sign-in failed: ${error || 'missing authorization code'}`));
      else finish({ code, clientId: url.searchParams.get('client_id') || undefined });
    });
    server.once('error', reject);
    // Listen on any free port, reachable from this computer only, and report the address to use.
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

/** Makes a random string that is safe to put in a web address. */
function randomUrlSafe(bytes: number): string { return randomBytes(bytes).toString('base64url'); }
/** Splits a space-separated permission list into an array. */
function splitScopes(value?: string): string[] { return (value || '').split(/\s+/).filter(Boolean); }
/** Converts a time to milliseconds; small numbers are assumed to be seconds. */
function normalizeRefreshTime(value?: number): number | undefined {
  if (!value) return undefined;
  return value > 10_000_000_000 ? value : value * 1000;
}
/** Picks a readable error message from the server's reply, falling back to the HTTP status. */
function safeServerMessage(text: string, status: number): string {
  try {
    const data = JSON.parse(text) as { error?: { message?: string }; detail?: string };
    return data.error?.message || data.detail || `OpenAI returned HTTP ${status}.`;
  } catch { return `OpenAI returned HTTP ${status}.`; }
}
