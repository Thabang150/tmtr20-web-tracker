import 'dotenv/config';
import { z } from 'zod';

const optionalString = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().trim().min(1).optional(),
);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  MONGODB_URI: z.string().min(1),
  CORS_ORIGIN: z.string().default('*'),
  TRACKING_SCRIPT_URL: z.string().url().default('http://localhost:3000/tracker.js'),
  TRACKING_API_URL: z.string().url().default('http://localhost:3000/api/track'),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  REPORT_STORAGE_PATH: z.string().default('storage/reports'),
  RESEND_API_KEY: z.preprocess((value) => (value === '' ? undefined : value), z.string().min(1).optional()),
  RESEND_FROM_EMAIL: z.preprocess((value) => (value === '' ? undefined : value), z.string().email().optional()),
  FRONTEND_BASE_URL: z.string().url().optional(),
  REPORT_SCHEDULER_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  REPORT_SCHEDULER_CRON: z.string().default('0 2 1 * *'),
  SCREENSHOT_S3_BUCKET: optionalString,
  SCREENSHOT_S3_REGION: optionalString,
  SCREENSHOT_S3_ENDPOINT: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional(),
  ),
  SCREENSHOT_S3_ACCESS_KEY_ID: optionalString,
  SCREENSHOT_S3_SECRET_ACCESS_KEY: optionalString,
  SCREENSHOT_S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  INSTAGRAM_APP_ID: optionalString,
  INSTAGRAM_APP_SECRET: optionalString,
  INSTAGRAM_OAUTH_CALLBACK_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional(),
  ),
  INSTAGRAM_API_VERSION: optionalString,
  YOUTUBE_CLIENT_ID: optionalString,
  YOUTUBE_CLIENT_SECRET: optionalString,
  YOUTUBE_OAUTH_CALLBACK_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional(),
  ),
  FACEBOOK_APP_ID: optionalString,
  FACEBOOK_APP_SECRET: optionalString,
  FACEBOOK_OAUTH_CALLBACK_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional(),
  ),
  TIKTOK_CLIENT_KEY: optionalString,
  TIKTOK_CLIENT_SECRET: optionalString,
  TIKTOK_OAUTH_CALLBACK_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional(),
  ),
  LINKEDIN_CLIENT_ID: optionalString,
  LINKEDIN_CLIENT_SECRET: optionalString,
  LINKEDIN_OAUTH_CALLBACK_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional(),
  ),
  LINKEDIN_ADDITIONAL_SCOPES: optionalString,
  LINKEDIN_API_VERSION: optionalString,
  SOCIAL_TOKEN_ENCRYPTION_KEY: optionalString,
}).superRefine((configuration, context) => {
  const storageValues = [
    configuration.SCREENSHOT_S3_BUCKET,
    configuration.SCREENSHOT_S3_REGION,
    configuration.SCREENSHOT_S3_ACCESS_KEY_ID,
    configuration.SCREENSHOT_S3_SECRET_ACCESS_KEY,
    configuration.SCREENSHOT_S3_ENDPOINT,
  ];
  if (storageValues.some(Boolean) && storageValues.some((value) => !value)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Screenshot S3 bucket, region, access key and secret must be configured together',
      path: ['SCREENSHOT_S3_BUCKET'],
    });
  }
  const instagramValues = [
    configuration.INSTAGRAM_APP_ID,
    configuration.INSTAGRAM_APP_SECRET,
    configuration.INSTAGRAM_OAUTH_CALLBACK_URL,
  ];
  if (instagramValues.some(Boolean) && instagramValues.some((value) => !value)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Instagram app ID, app secret and callback URL must be configured together',
      path: ['INSTAGRAM_APP_ID'],
    });
  }
  const youtubeValues = [
    configuration.YOUTUBE_CLIENT_ID,
    configuration.YOUTUBE_CLIENT_SECRET,
    configuration.YOUTUBE_OAUTH_CALLBACK_URL,
  ];
  if (youtubeValues.some(Boolean) && youtubeValues.some((value) => !value)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'YouTube client ID, client secret and callback URL must be configured together',
      path: ['YOUTUBE_CLIENT_ID'],
    });
  }
  const facebookValues = [
    configuration.FACEBOOK_APP_ID,
    configuration.FACEBOOK_APP_SECRET,
    configuration.FACEBOOK_OAUTH_CALLBACK_URL,
  ];
  if (facebookValues.some(Boolean) && facebookValues.some((value) => !value)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Facebook app ID, app secret and callback URL must be configured together',
      path: ['FACEBOOK_APP_ID'],
    });
  }
  const tiktokValues = [
    configuration.TIKTOK_CLIENT_KEY,
    configuration.TIKTOK_CLIENT_SECRET,
    configuration.TIKTOK_OAUTH_CALLBACK_URL,
  ];
  if (tiktokValues.some(Boolean) && tiktokValues.some((value) => !value)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'TikTok client key, client secret and callback URL must be configured together',
      path: ['TIKTOK_CLIENT_KEY'],
    });
  }
  const linkedinValues = [
    configuration.LINKEDIN_CLIENT_ID,
    configuration.LINKEDIN_CLIENT_SECRET,
    configuration.LINKEDIN_OAUTH_CALLBACK_URL,
  ];
  if (linkedinValues.some(Boolean) && linkedinValues.some((value) => !value)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'LinkedIn client ID, client secret and callback URL must be configured together',
      path: ['LINKEDIN_CLIENT_ID'],
    });
  }
  const allowedLinkedInScopes = new Set([
    'r_organization_social',
    'r_organization_followers',
    'rw_organization_admin',
    'r_member_profileAnalytics',
    'r_member_postAnalytics',
  ]);
  const linkedinAdditionalScopes = configuration.LINKEDIN_ADDITIONAL_SCOPES?.split(/\s+/).filter(Boolean) ?? [];
  for (const scope of linkedinAdditionalScopes) {
    if (!allowedLinkedInScopes.has(scope)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'LinkedIn additional scopes must be explicitly approved read/analytics scopes',
        path: ['LINKEDIN_ADDITIONAL_SCOPES'],
      });
      break;
    }
  }
  if (configuration.LINKEDIN_API_VERSION && !/^\d{6}$/.test(configuration.LINKEDIN_API_VERSION)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'LINKEDIN_API_VERSION must use the YYYYMM format',
      path: ['LINKEDIN_API_VERSION'],
    });
  }
  if (
    linkedinAdditionalScopes.length > 0 &&
    (!configuration.LINKEDIN_API_VERSION || !linkedinValues.every(Boolean))
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'LinkedIn Community Management scopes require LinkedIn credentials and LINKEDIN_API_VERSION',
      path: ['LINKEDIN_API_VERSION'],
    });
  }
  if (
    (instagramValues.every(Boolean) || youtubeValues.every(Boolean) || facebookValues.every(Boolean) || tiktokValues.every(Boolean) || linkedinValues.every(Boolean)) &&
    !configuration.SOCIAL_TOKEN_ENCRYPTION_KEY
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'SOCIAL_TOKEN_ENCRYPTION_KEY is required when a social integration is configured',
      path: ['SOCIAL_TOKEN_ENCRYPTION_KEY'],
    });
  }
  const socialIntegrationConfigured =
    instagramValues.some(Boolean) || youtubeValues.some(Boolean) || facebookValues.some(Boolean) || tiktokValues.some(Boolean) || linkedinValues.some(Boolean);
  if (socialIntegrationConfigured && configuration.SOCIAL_TOKEN_ENCRYPTION_KEY) {
    const encodedKey = configuration.SOCIAL_TOKEN_ENCRYPTION_KEY;
    const key = /^[a-f0-9]{64}$/i.test(encodedKey)
      ? Buffer.from(encodedKey, 'hex')
      : Buffer.from(encodedKey, 'base64');
    if (key.byteLength !== 32) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'SOCIAL_TOKEN_ENCRYPTION_KEY must encode exactly 32 bytes',
        path: ['SOCIAL_TOKEN_ENCRYPTION_KEY'],
      });
    }
  }
  if (
    configuration.NODE_ENV === 'production' &&
    configuration.INSTAGRAM_OAUTH_CALLBACK_URL &&
    new URL(configuration.INSTAGRAM_OAUTH_CALLBACK_URL).protocol !== 'https:'
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'INSTAGRAM_OAUTH_CALLBACK_URL must use HTTPS in production',
      path: ['INSTAGRAM_OAUTH_CALLBACK_URL'],
    });
  }
  if (
    configuration.NODE_ENV === 'production' &&
    configuration.YOUTUBE_OAUTH_CALLBACK_URL &&
    new URL(configuration.YOUTUBE_OAUTH_CALLBACK_URL).protocol !== 'https:'
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'YOUTUBE_OAUTH_CALLBACK_URL must use HTTPS in production',
      path: ['YOUTUBE_OAUTH_CALLBACK_URL'],
    });
  }
  if (
    configuration.NODE_ENV === 'production' &&
    configuration.FACEBOOK_OAUTH_CALLBACK_URL &&
    new URL(configuration.FACEBOOK_OAUTH_CALLBACK_URL).protocol !== 'https:'
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'FACEBOOK_OAUTH_CALLBACK_URL must use HTTPS in production',
      path: ['FACEBOOK_OAUTH_CALLBACK_URL'],
    });
  }
  if (
    configuration.NODE_ENV === 'production' &&
    configuration.TIKTOK_OAUTH_CALLBACK_URL &&
    new URL(configuration.TIKTOK_OAUTH_CALLBACK_URL).protocol !== 'https:'
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'TIKTOK_OAUTH_CALLBACK_URL must use HTTPS in production',
      path: ['TIKTOK_OAUTH_CALLBACK_URL'],
    });
  }
  if (
    configuration.NODE_ENV === 'production' &&
    configuration.LINKEDIN_OAUTH_CALLBACK_URL &&
    new URL(configuration.LINKEDIN_OAUTH_CALLBACK_URL).protocol !== 'https:'
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'LINKEDIN_OAUTH_CALLBACK_URL must use HTTPS in production',
      path: ['LINKEDIN_OAUTH_CALLBACK_URL'],
    });
  }
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error('Invalid environment configuration', parsedEnv.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsedEnv.data;
