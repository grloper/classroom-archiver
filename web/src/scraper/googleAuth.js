/**
 * Browser-side Google authorization using Google Identity Services (GIS).
 *
 * This replaces the Node engine's Desktop-app OAuth client + loopback server +
 * JSON upload. The user clicks "Sign in with Google" and GIS returns a
 * short-lived access token entirely in the browser. No client secret, no
 * server, no files. The only prerequisite is an OAuth *Web* Client ID whose
 * "Authorized JavaScript origins" include this site's origin.
 */
import { abortError, sleep } from './googleFetch.js';
import { config } from '../../config.js';

const PROFILE = 'https://classroom.googleapis.com/v1/userProfiles/me';
const DRIVE_ABOUT = 'https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)';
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
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      gisLoading = null; // The next press of the button tries again.
      script.remove();
      reject(new Error('Failed to load Google sign-in. Check your connection.'));
    };
    document.head.appendChild(script);
  });
  return gisLoading;
}

/** Extract a course id hint from a pasted Classroom URL (optional convenience). */
export function parseClassroomUrl(url) {
  if (!url) return null;
  const match = String(url).match(/classroom\.google\.com\/(?:u\/\d+\/)?[a-z]\/([\w-]+)/i);
  return match ? match[1] : null;
}

export class GoogleSession {
  constructor(clientId = config.google.clientId, scopes = config.google.scopes) {
    this.clientId = clientId;
    this.scopes = scopes;
    this.tokenClient = null;
    this.clientFor = null; // The Client ID that tokenClient was made with.
    this.accessToken = null;
    this.expiresAt = 0;
    this.account = null;
    this.userId = null;
    /** Used to recognize the person when Classroom does not say who they are. */
    this.driveId = null;
    this.unknownPerson = false;
    /** Permissions the person unticked on Google's consent screen. */
    this.missingScopes = [];
    /**
     * Set by the UI: called when the token ran out and the browser will only
     * open Google's window after a click. Resolves once the person clicked.
     */
    this.onNeedClick = null;
    /** Set while a renewal waits: gives up on it, so that Stop really stops. */
    this.cancelRenewal = null;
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
    this.clientFor = this.clientId;
    // Google fixes the callbacks when the client is created, so they stay in
    // place and settle whichever request is waiting.
    this.tokenClient = window.google.accounts.oauth2.initTokenClient({
      client_id: this.clientId,
      scope: this.scopes.join(' '),
      callback: (response) => this.settle?.(response),
      error_callback: (error) => this.settle?.({ error: error?.type || 'unknown' })
    });
  }

  /**
   * Ask Google for a permission, without using it yet: who it belongs to is
   * checked first. Needs a click unless popups are allowed.
   */
  requestToken({ prompt = '', timeoutMs = 0, hint = null } = {}) {
    return new Promise((resolve, reject) => {
      if (!this.tokenClient) {
        reject(new Error('Google session not initialized.'));
        return;
      }
      const settle = (response) => {
        if (this.settle === settle) this.settle = null;
        clearTimeout(timer);
        if (response.error) {
          const err = new Error(describeTokenError(response));
          err.tokenError = response.error;
          reject(err);
          return;
        }
        const granted = response.scope == null ? null : new Set(String(response.scope).split(/\s+/).map(sameScope));
        resolve({
          token: response.access_token,
          expiresAt: Date.now() + Number(response.expires_in || 3600) * 1000,
          missingScopes: granted ? this.scopes.filter((scope) => !granted.has(sameScope(scope))) : []
        });
      };
      const timer = timeoutMs ? setTimeout(() => settle({ error: 'popup_failed_to_open' }), timeoutMs) : null;
      this.settle = settle;
      try {
        this.tokenClient.requestAccessToken({ prompt, ...(hint?.includes('@') ? { login_hint: hint } : {}) });
      } catch (err) {
        this.settle = null;
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async signIn() {
    const corrected = this.clientFor && this.clientFor !== this.clientId;
    if (!this.tokenClient || corrected) await this.init();
    // Always show Google's screen here: it is how a person switches account or
    // ticks a permission that they left out.
    const grant = await this.requestToken({ prompt: this.accessToken && !this.missingScopes.length ? '' : 'consent' });
    const profile = await this.fetchWho(PROFILE, grant.token);
    const drive = profile?.id ? null : (await this.fetchWho(DRIVE_ABOUT, grant.token))?.user;
    this.use(grant);
    this.userId = profile?.id || null;
    this.driveId = drive?.permissionId || null;
    this.unknownPerson = !this.userId && !this.driveId;
    this.account = profile?.emailAddress || profile?.name?.fullName || drive?.emailAddress || null;
    return this.accessToken;
  }

  use({ token, expiresAt, missingScopes }) {
    this.accessToken = token;
    this.expiresAt = expiresAt;
    this.missingScopes = missingScopes;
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
      const grant = await this.requestToken({ prompt: '', timeoutMs, hint: this.account });
      await this.checkSamePerson(grant.token);
      this.use(grant);
    };
    let over = false;
    const cancelled = new Promise((_, reject) => { this.cancelRenewal = () => { over = true; reject(abortError()); }; });
    try {
      const renewed = this.onNeedClick ? ask(SILENT_WAIT_MS).catch((err) => { if (over) throw err; return this.onNeedClick(ask); }) : ask();
      await Promise.race([renewed, cancelled]);
    } catch (err) {
      err.code ||= 'signed_out';
      this.expiresAt = 0;
      throw err;
    } finally {
      this.cancelRenewal = null;
    }
    return this.accessToken;
  }

  /** Continuing as somebody else would mix two people's classes in one archive. */
  async checkSamePerson(token) {
    if (this.unknownPerson) throw new Error('Google does not say whose account this is, so the archive cannot safely go on. Press Stop, sign in again and tick every box.');
    if (!this.userId && !this.driveId) return;
    const now = this.userId ? (await this.fetchWho(PROFILE, token))?.id : (await this.fetchWho(DRIVE_ABOUT, token))?.user?.permissionId;
    if (!now) throw new Error('Google did not confirm which account this is. Press Continue to try again.');
    if (now !== (this.userId || this.driveId)) throw new Error('That is a different Google account. Choose the one you started with.');
  }

  /** Who a permission belongs to, or null if Google does not say. */
  async fetchWho(address, token) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (attempt) await sleep(400 * 2 ** attempt);
      const res = await fetch(address, {
        signal: AbortSignal.timeout(15_000),
        headers: { Authorization: `Bearer ${token}` }
      }).catch(() => null);
      if (res?.ok) return res.json();
      if (res && res.status < 500 && res.status !== 429) return null;
    }
    return null;
  }

  signOut() {
    const token = this.accessToken;
    this.accessToken = null;
    this.expiresAt = 0;
    this.account = null;
    this.userId = null;
    this.driveId = null;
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
