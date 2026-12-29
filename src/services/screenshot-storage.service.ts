import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { env } from '../config/env.js';

export const SCREENSHOT_STORAGE_REQUEST_TIMEOUT_MS = 20_000;
const MAX_SCREENSHOT_BYTES = 25 * 1024 * 1024;
let client: S3Client | undefined;

export function isScreenshotStorageConfigured(): boolean {
  return Boolean(
    env.SCREENSHOT_S3_BUCKET &&
    env.SCREENSHOT_S3_REGION &&
    env.SCREENSHOT_S3_ACCESS_KEY_ID &&
    env.SCREENSHOT_S3_SECRET_ACCESS_KEY,
  );
}

export async function storeScreenshot(key: string, content: Buffer): Promise<void> {
  const storage = getStorage();
  await storage.client.send(
    new PutObjectCommand({
      Bucket: storage.bucket,
      Key: key,
      Body: content,
      ContentType: 'image/jpeg',
      CacheControl: 'private, no-store',
    }),
    { abortSignal: AbortSignal.timeout(SCREENSHOT_STORAGE_REQUEST_TIMEOUT_MS) },
  );
}

export async function readScreenshot(key: string): Promise<Buffer> {
  const storage = getStorage();
  const response = await storage.client.send(
    new GetObjectCommand({ Bucket: storage.bucket, Key: key }),
    { abortSignal: AbortSignal.timeout(SCREENSHOT_STORAGE_REQUEST_TIMEOUT_MS) },
  );
  if (!response.Body) throw new Error('Screenshot object is empty');
  if (response.ContentLength !== undefined && response.ContentLength > MAX_SCREENSHOT_BYTES) {
    throw new Error('Screenshot object exceeded the storage size limit');
  }
  const content = Buffer.from(await response.Body.transformToByteArray());
  if (content.byteLength > MAX_SCREENSHOT_BYTES) {
    throw new Error('Screenshot object exceeded the storage size limit');
  }
  return content;
}

export async function deleteScreenshot(key: string): Promise<void> {
  const storage = getStorage();
  await storage.client.send(
    new DeleteObjectCommand({ Bucket: storage.bucket, Key: key }),
    { abortSignal: AbortSignal.timeout(SCREENSHOT_STORAGE_REQUEST_TIMEOUT_MS) },
  );
}

function getStorage(): { bucket: string; client: S3Client } {
  const bucket = env.SCREENSHOT_S3_BUCKET;
  const region = env.SCREENSHOT_S3_REGION;
  const accessKeyId = env.SCREENSHOT_S3_ACCESS_KEY_ID;
  const secretAccessKey = env.SCREENSHOT_S3_SECRET_ACCESS_KEY;
  if (!bucket || !region || !accessKeyId || !secretAccessKey) {
    throw new Error('Screenshot object storage is not configured');
  }

  if (!client) {
    client = new S3Client({
      region,
      maxAttempts: 2,
      ...(env.SCREENSHOT_S3_ENDPOINT ? { endpoint: env.SCREENSHOT_S3_ENDPOINT } : {}),
      forcePathStyle: env.SCREENSHOT_S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId, secretAccessKey },
    });
  }

  return { bucket, client };
}
