import { Model, Schema, Types, model } from 'mongoose';

export const PAGE_SCREENSHOT_STATUSES = ['pending', 'running', 'completed', 'failed'] as const;
export type PageScreenshotStatus = (typeof PAGE_SCREENSHOT_STATUSES)[number];
export const PAGE_SCREENSHOT_CAPTURE_MODES = ['full_page', 'viewport_limited', 'viewport_fallback'] as const;
export type PageScreenshotCaptureMode = (typeof PAGE_SCREENSHOT_CAPTURE_MODES)[number];

export interface PageScreenshot {
  websiteId: Types.ObjectId;
  websitePageId: Types.ObjectId;
  canonicalPageKey: string;
  captureVersion: number;
  status: PageScreenshotStatus;
  activeCapture: boolean;
  storageKey?: string;
  capturedAt?: Date;
  viewportWidth: number;
  viewportHeight: number;
  screenshotWidth?: number;
  screenshotHeight?: number;
  captureMode?: PageScreenshotCaptureMode;
  snapshotId?: string;
  failureCode?: string;
  failureMessage?: string;
  recoveryAttempts: number;
  startedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const pageScreenshotSchema = new Schema<PageScreenshot, Model<PageScreenshot>>(
  {
    websiteId: { type: Schema.Types.ObjectId, ref: 'Website', required: true },
    websitePageId: { type: Schema.Types.ObjectId, ref: 'WebsitePage', required: true },
    canonicalPageKey: { type: String, required: true, trim: true, minlength: 64, maxlength: 64 },
    captureVersion: { type: Number, required: true, min: 1 },
    status: { type: String, enum: PAGE_SCREENSHOT_STATUSES, required: true, default: 'pending' },
    activeCapture: { type: Boolean, required: true, default: true },
    storageKey: { type: String, select: false },
    capturedAt: { type: Date },
    viewportWidth: { type: Number, required: true, default: 1440 },
    viewportHeight: { type: Number, required: true, default: 1000 },
    screenshotWidth: { type: Number, min: 1 },
    screenshotHeight: { type: Number, min: 1 },
    captureMode: { type: String, enum: PAGE_SCREENSHOT_CAPTURE_MODES },
    snapshotId: { type: String, trim: true, minlength: 64, maxlength: 64 },
    failureCode: { type: String, trim: true, maxlength: 50 },
    failureMessage: { type: String, trim: true, maxlength: 200 },
    recoveryAttempts: { type: Number, required: true, min: 0, default: 0 },
    startedAt: { type: Date },
  },
  { timestamps: true },
);

pageScreenshotSchema.index(
  { websitePageId: 1 },
  { unique: true, partialFilterExpression: { activeCapture: true } },
);
pageScreenshotSchema.index({ websiteId: 1, websitePageId: 1, capturedAt: -1 });
pageScreenshotSchema.index({ status: 1, activeCapture: 1, createdAt: 1 });

export const PageScreenshotModel = model<PageScreenshot>('PageScreenshot', pageScreenshotSchema);
