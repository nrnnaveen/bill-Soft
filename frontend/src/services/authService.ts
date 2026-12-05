import { apiClient, isBackendUnavailableError } from './api';
import { getSupabaseClient, isSupabaseAuthConfigured } from './supabaseClient';
import { db, OfflineUserRecord } from '../offline/db';

export interface AuthUser {
  id: string | number;
  full_name: string;
  username: string;
  email?: string | null;
  phone?: string | null;
  role: string;
  is_active: boolean;
  provider?: 'supabase' | 'backend' | 'offline-trusted';
  created_at: string;
}

export interface RegisterPayload {
  full_name: string;
  username: string;
  email: string;
  phone?: string;
  password: string;
}

export interface LoginPayload {
  identifier: string;
  password: string;
}

export interface RegisterResult {
  user: AuthUser | null;
  offline: boolean;
  needsEmailVerification?: boolean;
  message?: string;
}

const TOKEN_KEY = 'shop_billing_auth_token';
const USER_KEY = 'shop_billing_auth_user';
const OFFLINE_TRUST_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days max offline grace

function fallbackHash(input: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

async function sha256Hex(text: string): Promise<string> {
  if (typeof window !== 'undefined' && window.crypto?.subtle) {
    const data = new TextEncoder().encode(text);
    const digest = await window.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return fallbackHash(text);
}

async function hashLocalPassword(password: string, existingSalt?: string): Promise<string> {
  const salt =
    existingSalt ||
    `${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 10)}`;
  const hash = await sha256Hex(`${salt}:${password}`);
  return `local_sha256$${salt}$${hash}`;
}

async function verifyLocalPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'local_sha256') return false;
  const [, salt] = parts;
  const candidate = await hashLocalPassword(password, salt);
  return candidate === storedHash;
}

function saveSession(token: string, user: AuthUser): void {
  localStorage.setItem(TOKEN_KEY, token);
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

async function cacheTrustedOfflineUser(user: AuthUser, password: string): Promise<void> {
  const password_hash = await hashLocalPassword(password);
  const uname = user.username.toLowerCase();
  const existing = await db.users.where('username').equals(uname).first();
  const record: OfflineUserRecord = {
    ...(existing?.id ? { id: existing.id } : {}),
    server_id: typeof user.id === 'number' ? user.id : undefined,
    full_name: user.full_name,
    username: uname,
    email: user.email ? user.email.toLowerCase() : null,
    phone: user.phone || null,
    password_hash,
    role: user.role || 'owner',
    created_at: new Date().toISOString(), // used as offline trust timestamp
  };
  await db.users.put(record);
}

function mapSupabaseUser(sbUser: any): AuthUser {
  const meta = sbUser?.user_metadata || {};
  const email = sbUser?.email || '';
  const username =
    meta.username || (email ? email.split('@')[0] : sbUser?.id?.slice(0, 8) || 'owner');
  return {
    id: sbUser.id,
    full_name: meta.full_name || username,
    username,
    email: email || null,
    phone: meta.phone || sbUser?.phone || null,
    role: sbUser.role || 'owner',
    is_active: true,
    provider: 'supabase',
    created_at: sbUser.created_at || new Date().toISOString(),
  };
}

export const authService = {
  getSession(): { token: string | null; user: AuthUser | null } {
    try {
      const token = localStorage.getItem(TOKEN_KEY);
      const rawUser = localStorage.getItem(USER_KEY);
      if (!token || !rawUser) return { token: null, user: null };
      const user = JSON.parse(rawUser) as AuthUser;
      if (!user || !user.username) return { token: null, user: null };
      return { token, user };
    } catch {
      return { token: null, user: null };
    }
  },

  async restoreSession(): Promise<AuthUser | null> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        const { data, error } = await supabase.auth.getSession();
        if (!error && data?.session?.access_token && data.session.user) {
          const user = mapSupabaseUser(data.session.user);
          saveSession(data.session.access_token, user);
          return user;
        }
      } catch {
        // Offline fallback: return cached session if still present
      }
    }
    return this.getSession().user;
  },

  subscribeAuthChanges(onSessionChange: (user: AuthUser | null) => void): () => void {
    const supabase = getSupabaseClient();
    if (!supabase) return () => {};
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') {
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_KEY);
        onSessionChange(null);
      } else if (session?.access_token && session.user) {
        const user = mapSupabaseUser(session.user);
        saveSession(session.access_token, user);
        onSessionChange(user);
      }
    });
    return () => data.subscription.unsubscribe();
  },

  async logout(): Promise<void> {
    const supabase = getSupabaseClient();
    if (supabase) {
      try {
        await supabase.auth.signOut();
      } catch {
        // Ignore network errors during signOut; always clear local session
      }
    }
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  },

  async register(payload: RegisterPayload): Promise<RegisterResult> {
    const cleanName = payload.full_name.trim();
    const cleanUsername = payload.username.trim().toLowerCase();
    const cleanEmail = payload.email.trim().toLowerCase();
    const cleanPhone = payload.phone?.trim() || undefined;

    if (cleanName.length < 2) {
      throw new Error('Full name must be at least 2 characters.');
    }
    if (cleanUsername.length < 3 || /\s/.test(cleanUsername)) {
      throw new Error('Username must be at least 3 characters with no spaces.');
    }
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new Error('A valid email address is required.');
    }
    if (payload.password.length < 6) {
      throw new Error('Password must be at least 6 characters.');
    }

    // 1. Primary: Supabase Auth
    const supabase = getSupabaseClient();
    if (supabase) {
      const { data, error } = await supabase.auth.signUp({
        email: cleanEmail,
        password: payload.password,
        options: {
          data: {
            full_name: cleanName,
            username: cleanUsername,
            phone: cleanPhone || null,
          },
        },
      });
      if (error) {
        throw new Error(error.message || 'Supabase account creation failed.');
      }
      if (!data.session && data.user) {
        // Email verification is enabled in Supabase
        return {
          user: null,
          offline: false,
          needsEmailVerification: true,
          message: `Verification link sent to ${cleanEmail}. Please verify your email before signing in.`,
        };
      }
      if (data.session?.access_token && data.user) {
        const user = mapSupabaseUser(data.user);
        saveSession(data.session.access_token, user);
        await cacheTrustedOfflineUser(user, payload.password);
        return { user, offline: false };
      }
    }

    // 2. Secondary: FastAPI Backend Auth
    try {
      const res = await apiClient.post('/auth/register', {
        full_name: cleanName,
        username: cleanUsername,
        email: cleanEmail,
        phone: cleanPhone,
        password: payload.password,
      });
      const { access_token, user } = res.data;
      const mapped: AuthUser = { ...user, provider: 'backend' };
      saveSession(access_token, mapped);
      await cacheTrustedOfflineUser(mapped, payload.password);
      return { user: mapped, offline: false };
    } catch (err: any) {
      if (!isBackendUnavailableError(err)) {
        throw new Error(err?.response?.data?.detail || err?.message || 'Registration failed.');
      }
      if (isSupabaseAuthConfigured()) {
        throw new Error('Network unavailable. Internet connection is required to register a new Supabase account.');
      }
      throw new Error('Backend server is unreachable. Please connect to your server to create a new account.');
    }
  },

  async login(payload: LoginPayload): Promise<{ user: AuthUser; offline: boolean }> {
    const identifier = payload.identifier.trim().toLowerCase();
    if (!identifier || !payload.password) {
      throw new Error('Please enter your email/username and password.');
    }

    // 1. Primary: Supabase Auth (email + password)
    const supabase = getSupabaseClient();
    if (supabase && identifier.includes('@')) {
      try {
        const { data, error } = await supabase.auth.signInWithPassword({
          email: identifier,
          password: payload.password,
        });
        if (error) {
          // Network fetch failure falls through to offline trusted check
          const isNetErr =
            error.message?.toLowerCase().includes('fetch') ||
            error.message?.toLowerCase().includes('network');
          if (!isNetErr) {
            throw new Error(error.message || 'Invalid email or password.');
          }
        } else if (data.session?.access_token && data.user) {
          const user = mapSupabaseUser(data.user);
          saveSession(data.session.access_token, user);
          await cacheTrustedOfflineUser(user, payload.password);
          return { user, offline: false };
        }
      } catch (sbErr: any) {
        if (
          sbErr?.message &&
          !sbErr.message.toLowerCase().includes('fetch') &&
          !sbErr.message.toLowerCase().includes('network')
        ) {
          throw sbErr;
        }
      }
    }

    // 2. Secondary: FastAPI Backend Auth
    try {
      const res = await apiClient.post('/auth/login', {
        identifier,
        password: payload.password,
      });
      const { access_token, user } = res.data;
      const mapped: AuthUser = { ...user, provider: 'backend' };
      saveSession(access_token, mapped);
      await cacheTrustedOfflineUser(mapped, payload.password);
      return { user: mapped, offline: false };
    } catch (err: any) {
      if (!isBackendUnavailableError(err)) {
        throw new Error(err?.response?.data?.detail || err?.message || 'Invalid credentials.');
      }

      // 3. Offline Trusted Session Check (ONLY for previously online-authenticated users within trust TTL)
      const allUsers = await db.users.toArray();
      const matched = allUsers.find(
        (u) => u.username === identifier || (u.email && u.email === identifier)
      );
      if (!matched) {
        throw new Error(
          'Internet/server is unavailable and no previously authenticated session was found on this device.'
        );
      }

      const ageMs = Date.now() - new Date(matched.created_at).getTime();
      if (ageMs > OFFLINE_TRUST_TTL_MS) {
        throw new Error(
          'Offline session trust expired (7 days). Please connect to the internet to re-authenticate.'
        );
      }

      const valid = await verifyLocalPassword(payload.password, matched.password_hash);
      if (!valid) {
        throw new Error('Invalid password.');
      }

      const trustedUser: AuthUser = {
        id: matched.server_id || matched.id || 1,
        full_name: matched.full_name,
        username: matched.username,
        email: matched.email || null,
        phone: matched.phone || null,
        role: matched.role || 'owner',
        is_active: true,
        provider: 'offline-trusted',
        created_at: matched.created_at,
      };
      const offlineToken = `offline-token-${trustedUser.id}-${Date.now()}`;
      saveSession(offlineToken, trustedUser);
      return { user: trustedUser, offline: true };
    }
  },

  async resetPassword(email: string): Promise<string> {
    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new Error('Please enter a valid email address.');
    }
    const supabase = getSupabaseClient();
    if (!supabase) {
      throw new Error('Password recovery requires Supabase Auth to be configured.');
    }
    const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail);
    if (error) {
      throw new Error(error.message || 'Failed to send password reset email.');
    }
    return `Password recovery link sent to ${cleanEmail}. Check your inbox.`;
  },

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    if (newPassword.length < 6) {
      throw new Error('New password must be at least 6 characters.');
    }
    const { user } = this.getSession();
    if (!user) throw new Error('Not logged in.');

    const supabase = getSupabaseClient();
    if (supabase && user.provider === 'supabase') {
      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) {
        throw new Error(error.message || 'Failed to update Supabase password.');
      }
      await cacheTrustedOfflineUser(user, newPassword);
      return;
    }

    try {
      await apiClient.post('/auth/change-password', {
        current_password: currentPassword,
        new_password: newPassword,
      });
    } catch (err: any) {
      if (!isBackendUnavailableError(err)) {
        throw new Error(err?.response?.data?.detail || err?.message || 'Failed to update password.');
      }
      const existing = await db.users.where('username').equals(user.username.toLowerCase()).first();
      if (existing) {
        const ok = await verifyLocalPassword(currentPassword, existing.password_hash);
        if (!ok) throw new Error('Current password is incorrect.');
      }
    }

    await cacheTrustedOfflineUser(user, newPassword);
  },
};
