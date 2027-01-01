import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { env } from '../config/env.js';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

export type SocialCredentials = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
  refreshTokenExpiresAt?: Date;
  grantedPermissions?: string[];
};

export function encryptSocialCredentials(credentials: SocialCredentials): string {
  const key = getEncryptionKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const plaintext = Buffer.from(JSON.stringify({
    accessToken: credentials.accessToken,
    ...(credentials.refreshToken ? { refreshToken: credentials.refreshToken } : {}),
    ...(credentials.expiresAt ? { expiresAt: credentials.expiresAt.toISOString() } : {}),
    ...(credentials.refreshTokenExpiresAt ? { refreshTokenExpiresAt: credentials.refreshTokenExpiresAt.toISOString() } : {}),
    ...(credentials.grantedPermissions ? { grantedPermissions: credentials.grantedPermissions } : {}),
  }), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

export function decryptSocialCredentials(payload: string): SocialCredentials {
  const key = getEncryptionKey();
  const data = Buffer.from(payload, 'base64');
  if (data.byteLength < IV_LENGTH + 16) throw new Error('Encrypted social credential payload is invalid');
  const iv = data.subarray(0, IV_LENGTH);
  const authTag = data.subarray(IV_LENGTH, IV_LENGTH + 16);
  const encrypted = data.subarray(IV_LENGTH + 16);
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  const parsed = JSON.parse(plaintext.toString('utf8')) as {
    accessToken: string;
    refreshToken?: string;
    expiresAt?: string;
    refreshTokenExpiresAt?: string;
    grantedPermissions?: string[];
  };
  const credentials: SocialCredentials = {
    accessToken: parsed.accessToken,
    ...(parsed.refreshToken ? { refreshToken: parsed.refreshToken } : {}),
    ...(parsed.expiresAt ? { expiresAt: new Date(parsed.expiresAt) } : {}),
    ...(parsed.refreshTokenExpiresAt ? { refreshTokenExpiresAt: new Date(parsed.refreshTokenExpiresAt) } : {}),
    ...(parsed.grantedPermissions ? { grantedPermissions: parsed.grantedPermissions } : {}),
  };
  if (!credentials.accessToken) throw new Error('Encrypted social credentials are incomplete');
  return credentials;
}

function getEncryptionKey(): Buffer {
  const encoded = env.SOCIAL_TOKEN_ENCRYPTION_KEY;
  if (!encoded) {
    throw credentialEncryptionError(
      'SOCIAL_TOKEN_ENCRYPTION_KEY_MISSING',
      'SOCIAL_TOKEN_ENCRYPTION_KEY is not configured',
    );
  }
  const key = /^[a-f0-9]{64}$/i.test(encoded)
    ? Buffer.from(encoded, 'hex')
    : Buffer.from(encoded, 'base64');
  if (key.byteLength !== 32) {
    throw credentialEncryptionError(
      'SOCIAL_TOKEN_ENCRYPTION_KEY_INVALID',
      'SOCIAL_TOKEN_ENCRYPTION_KEY must encode exactly 32 bytes',
    );
  }
  return key;
}

function credentialEncryptionError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
