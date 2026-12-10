// Beginner guide: Data shapes for a ChatGPT sign-in session and its tokens.
export interface ChatGPTIdentity {
  email: string;
  name?: string;
  subject: string;
}

export interface ChatGPTSession extends ChatGPTIdentity {
  clientId: string;
  hostId: string;
  idToken: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  earliestRefreshAt?: number;
  scopes: string[];
}

export interface ChatGPTTokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  earliest_refresh_at?: number;
  scope?: string;
}
