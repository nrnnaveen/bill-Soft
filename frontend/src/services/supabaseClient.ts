import { createClient, SupabaseClient } from '@supabase/supabase-js';

let cachedClient: SupabaseClient | null = null;
let cachedKey = '';

export function getSupabaseConfig(): { url: string; anonKey: string } {
  const envUrl = ((import.meta as any).env?.VITE_SUPABASE_URL as string | undefined) || '';
  const envKey = ((import.meta as any).env?.VITE_SUPABASE_ANON_KEY as string | undefined) || '';

  const localUrl =
    typeof window !== 'undefined' ? localStorage.getItem('SHOP_BILLING_SUPABASE_URL') || '' : '';
  const localKey =
    typeof window !== 'undefined' ? localStorage.getItem('SHOP_BILLING_SUPABASE_ANON_KEY') || '' : '';

  return {
    url: (localUrl || envUrl).trim().replace(/\/+$/, ''),
    anonKey: (localKey || envKey).trim(),
  };
}

export function isSupabaseAuthConfigured(): boolean {
  const { url, anonKey } = getSupabaseConfig();
  return Boolean(url && anonKey && url.startsWith('http'));
}

export function getSupabaseClient(): SupabaseClient | null {
  const { url, anonKey } = getSupabaseConfig();
  if (!url || !anonKey || !url.startsWith('http')) {
    return null;
  }
  const key = `${url}|${anonKey}`;
  if (cachedClient && cachedKey === key) {
    return cachedClient;
  }
  cachedClient = createClient(url, anonKey, {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });
  cachedKey = key;
  return cachedClient;
}
