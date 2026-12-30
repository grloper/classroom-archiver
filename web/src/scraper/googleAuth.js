/**
 * Browser-side Google authorization using Google Identity Services (GIS).
 *
 * This replaces the Node engine's Desktop-app OAuth client + loopback server +
 * JSON upload. The user clicks "Sign in with Google" and GIS returns a
 * short-lived access token entirely in the browser. No client secret, no
 * server, no files. The only prerequisite is an OAuth *Web* Client ID whose
 * "Authorized JavaScript origins" include this site's origin.
 */
import { config } from '../../config.js';

const GIS_SRC = 'https://accounts.google.com/gsi/client';
let gisLoading = null;

/** How long a renewal without a click may take before we ask for one. */
const SILENT_WAIT_MS = 20_000;

/** Google may answer a "coursework" permission under its older "student-submissions" name. */
const sameScope = (scope) => scope.replace('classroom.student-submissions.', 'classroom.coursework.');

/** Load the GIS client library once. */
export function loadGis() {
  if (typeof window !== 'undefined' && window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisLoading) return gisLoading;
  gisLoading = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GIS_SRC}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('Failed to load Google sign-in.')));
      return;
    }
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Failed to load Google sign-in. Check your connection.'));
    document.head.appendChild(script);
  });
  return gisLoading;
}

/** Extract a course id hint from a pasted Classroom URL (optional convenience). */
export function parseClassroomUrl(url) {
  if (!url) return null;
  const match = String(url).match(/classroom\.google\.com\/(?:u\/\d+\/)?c\/([\w-]+)/i);
  return match ? match[1] : null;
}

export class GoogleSession {
  constructor(clientId = config.google.clientId, scopes = config.google.scopes) {
    this.clientId = clientId;
    this.scopes = scopes;
    this.tokenClient = null;
    this.accessToken = null;
    this.expiresAt = 0;
    this.account = null;
    this.userId = null;
    /** Permissions the person unticked on Google's consent screen. */
    this.missingScopes = [];
    /**
     * Set by the UI: called when the token ran out and the browser will only
     * open Google's window after a click. Resolves once the person clicked.
     */
    this.onNeedClick = null;
    this.pending = null;
  }

  get isConfigured() {
    return Boolean(this.clientId);
  }

  get isSignedIn() {
    return Boolean(this.accessToken) && Date.now() < this.expiresAt - 30_000;
  }

  async init() {
    if (!this.clientId) throw new Error('No Google OAuth Client ID configured.');
    await loadGis();
    // Google fixes the callbacks when the client is created, so they stay in
    // place and settle whichever request is waiting.
    this.tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: this.clientId,
      scope: this.scopes.join(' '),
      callback: (response) => this.settle?.(response),
      error_callback: (error) => this.settle?.({ error: error?.type || 'unknown' })
    });
  }

  /** Ask Google for an access token. Needs a click unless popups are allowed. */
  requestToken({ prompt = '', timeoutMs = 0 } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.tokenClient) {
        reject(new Error('Google session not initialized.'));
        return;
      }
      const timer = timeoutMs
        ? setTimeout(() => this.settle?.({ error: 'popup_failed_to_open' }), timeoutMs)
        : null;
      this.settle = (response) => {
        this.settle = null;
        clearTimeout(timer);
        if (response.error) {
          const err = new Error(describeTokenError(response));
          err.tokenError = response.error;
          reject(err);
          return;
        }
        const granted = response.scope == null ? null : new Set(String(response.scope).split(/\s+/).map(sameScope));
        this.missingScopes = granted ? this.scopes.filter((scope) => !granted.has(sameScope(scope))) : [];
        this.accessToken = response.access_token;
        this.expiresAt = Date.now() + Number(response.expires_in || 3600) * 1000;
        resolve(this.accessToken);
      };
      try {
        this.tokenClient.requestAccessToken({ prompt });
      } catch (err) {
        this.settle = null;
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async signIn() {
    if (!this.tokenClient) await this.init();
    // Always show Google's screen here: it is how a person switches account or
    // ticks a permission that they left out.
    await this.requestToken({ prompt: this.accessToken && !this.missingScopes.length ? '' : 'consent' });
    this.userId = null;
    await this.loadProfile().catch(() => {});
    return this.accessToken;
  }

  /**
   * A valid token. Parallel downloads share one renewal: Google's client
   * answers only the latest request, so separate ones would wait forever.
   */
  getToken() {
    if (this.isSignedIn) return Promise.resolve(this.accessToken);
    this.pending ||= this.renew().finally(() => { this.pending = null; });
    return this.pending;
  }

  dropToken(token) {
    if (this.accessToken === token) this.expiresAt = 0;
  }

  async renew() {
    if (!this.tokenClient) await this.init();
    const ask = async (timeoutMs) => {
      await this.requestToken({ prompt: '', timeoutMs });
      await this.checkSamePerson();
    };
    try {
      if (this.onNeedClick) await ask(SILENT_WAIT_MS).catch(() => this.onNeedClick(ask));
      else await ask();
    } catch (err) {
      err.code = 'signed_out';
      this.expiresAt = 0;
      throw err;
    }
    return this.accessToken;
  }

  /** Continuing as somebody else would mix two people's classes in one archive. */
  async checkSamePerson() {
    if (!this.userId) return;
    const now = await this.fetchProfile().catch(() => null);
    if (now?.id && now.id !== this.userId) {
      this.expiresAt = 0;
      throw new Error('That is a different Google account. Choose the one you started with.');
    }
  }

  async fetchProfile() {
    const res = await fetch('https://classroom.googleapis.com/v1/userProfiles/me', {
      headers: { Authorization: `Bearer ${this.accessToken}` }
    });
    return res.ok ? res.json() : null;
  }

  /** Best-effort account name for display + archive metadata. */
  async loadProfile() {
    const profile = this.accessToken ? await this.fetchProfile() : null;
    this.userId = profile?.id || null;
    this.account = profile?.emailAddress || profile?.name?.fullName || null;
    return this.account;
  }

  signOut() {
    const token = this.accessToken;
    this.accessToken = null;
    this.expiresAt = 0;
    this.account = null;
    this.userId = null;
    if (token && window.google?.accounts?.oauth2?.revoke) {
      try {
        window.google.accounts.oauth2.revoke(token, () => {});
      } catch {
        /* ignore */
      }
    }
  }
}

function describeTokenError(response) {
  const err = response.error;
  if (err === 'popup_closed' || err === 'popup_failed_to_open') {
    return 'Sign-in was cancelled or the popup was blocked. Allow popups and try again.';
  }
  if (err === 'access_denied') {
    return 'Access denied. If the app is in Testing mode, your account must be added as a Test user.';
  }
  return response.error_description || `Google sign-in failed (${err}).`;
}
