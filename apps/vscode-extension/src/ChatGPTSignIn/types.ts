export interface ChatGPTIdentity {
  email: string;
  name?: string;
  /** The account's permanent ID, which stays the same even if the email changes. */
  subject: string;
}

/** Everything saved after sign-in: who the user is plus the tokens that prove it. */
export interface ChatGPTSession extends ChatGPTIdentity {
  /** ID that OpenAI issued to this app when the user signed in. */
  clientId: string;
  /** Random ID of this Vectra installation. */
  hostId: string;
  idToken: string;
  accessToken: string;
  refreshToken: string;
  /** When the access token stops working, in milliseconds since 1970. */
  expiresAt: number;
  /** The server asked not to refresh before this time (milliseconds since 1970). */
  earliestRefreshAt?: number;
  scopes: string[];
}

/** The token server's reply, with field names exactly as the server sends them. */
export interface ChatGPTTokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  /** How many seconds the access token stays valid. */
  expires_in: number;
  earliest_refresh_at?: number;
  scope?: string;
}
