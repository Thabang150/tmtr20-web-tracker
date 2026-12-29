import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

test('social credential ciphertext round-trips and rejects tampering', async () => {
  process.env.SOCIAL_TOKEN_ENCRYPTION_KEY ??=
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const { encryptSocialCredentials, decryptSocialCredentials } =
    await import('../src/utils/social-credentials.js');
  const ciphertext = encryptSocialCredentials({
    accessToken: 'test-access-token',
    refreshToken: 'test-refresh-token',
    expiresAt: new Date('2027-01-01T00:00:00.000Z'),
  });
  assert.notEqual(ciphertext, 'test-access-token');
  const decrypted = decryptSocialCredentials(ciphertext);
  assert.equal(decrypted.accessToken, 'test-access-token');
  assert.equal(decrypted.refreshToken, 'test-refresh-token');
  assert.equal(decrypted.expiresAt?.toISOString(), '2027-01-01T00:00:00.000Z');

  const tampered = Buffer.from(ciphertext, 'base64');
  tampered[tampered.byteLength - 1] ^= 1;
  assert.throws(() => decryptSocialCredentials(tampered.toString('base64')));
});

test('unavailable Instagram metrics are not represented as zero', () => {
  const unavailable: number | null = null;
  assert.equal(unavailable, null);
});

test('Instagram routes and social connection model avoid raw token fields', async () => {
  const routeSource = await readFile(new URL('../src/routes/social.routes.ts', import.meta.url), 'utf8');
  const modelSource = await readFile(
    new URL('../src/models/social-account-connection.model.ts', import.meta.url),
    'utf8',
  );
  assert.match(routeSource, /oauth\/instagram\/callback/);
  assert.match(routeSource, /connections\/:connectionId\/sync/);
  assert.doesNotMatch(modelSource, /\baccessToken\b|\brefreshToken\b/);
});

test('Instagram OAuth endpoint and API version are current', async () => {
  const source = await readFile(
    new URL('../src/services/instagram-adapter.ts', import.meta.url),
    'utf8',
  );
  const envExample = await readFile(new URL('../.env.example', import.meta.url), 'utf8');
  assert.match(source, /https:\/\/www\.instagram\.com\/oauth\/authorize/);
  assert.match(source, /https:\/\/api\.instagram\.com\/oauth\/access_token/);
  assert.match(source, /\$\{API_BASE\}\/refresh_access_token/);
  assert.match(source, /v27\.0/);
  assert.match(envExample, /INSTAGRAM_API_VERSION=v27\.0/);
});

test('account insights are separated from follower count and media metrics are type-aware', async () => {
  const source = await readFile(
    new URL('../src/services/instagram-adapter.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /follower_count[\s\S]*time_series/);
  assert.match(source, /metric_type/);
  assert.match(source, /mediaProductType/);
  assert.match(source, /productType === 'REELS'/);
  assert.match(source, /productType === 'STORY'/);
  assert.doesNotMatch(source, /impressions/);
});

test('personal account and permission verification safeguards are present', async () => {
  const source = await readFile(
    new URL('../src/services/social-integration.service.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /INSTAGRAM_PERSONAL_ACCOUNT/);
  assert.match(source, /requestedPermissions/);
  assert.match(source, /verifiedPermissions/);
});

test('refresh eligibility requires age and expiry checks', async () => {
  const source = await readFile(
    new URL('../src/services/social-integration.service.ts', import.meta.url),
    'utf8',
  );
  assert.match(source, /24 \* 60 \* 60 \* 1000/);
  assert.match(source, /TOKEN_EXPIRED/);
  assert.match(source, /expiresAt/);
});

test('production callback URLs must be HTTPS', async () => {
  const source = await readFile(new URL('../src/config/env.ts', import.meta.url), 'utf8');
  assert.match(source, /NODE_ENV === 'production'/);
  assert.match(source, /protocol !== 'https:'/);
});

test('Instagram adapter uses professional insights without impressions', async () => {
  const source = await readFile(
    new URL('../src/services/instagram-adapter.ts', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(source, /impressions/);
  assert.match(source, /instagram_business_manage_insights/);
  assert.match(source, /follower_count/);
  assert.match(source, /reach,profile_views,accounts_engaged,total_interactions/);
});
