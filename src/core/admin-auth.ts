// 管理后台鉴权：Bearer token 或登录 cookie（HMAC 签名，30 天）
import type { AppConfig } from './types';

export const ADMIN_COOKIE = 'tvbox_admin';

export async function adminSessionValue(token: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(token), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('tvbox-admin-session-v1'));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function verifyAdmin(request: Request, config: AppConfig): Promise<boolean> {
  const token = config.adminToken;
  if (!token) return false;
  if (request.headers.get('Authorization') === `Bearer ${token}`) return true;
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(new RegExp(`(?:^|;\\s*)${ADMIN_COOKIE}=([0-9a-f]{64})`));
  return !!match && match[1] === (await adminSessionValue(token));
}
