import { Model, Schema, Types, model } from 'mongoose';

export const WEBSITE_PAGE_STATUSES = [
  'active',
  'unverified',
  'temporarily_unavailable',
  'missing',
  'redirected',
  'removed',
] as const;
export type WebsitePageStatus = (typeof WEBSITE_PAGE_STATUSES)[number];

export const WEBSITE_PAGE_DISCOVERY_SOURCES = ['tracking', 'sitemap', 'crawler'] as const;
export type WebsitePageDiscoverySource = (typeof WEBSITE_PAGE_DISCOVERY_SOURCES)[number];

export interface WebsitePage {
  websiteId: Types.ObjectId;
  canonicalPageKey: string;
  canonicalUrl: string;
  canonicalPath: string;
  title?: string;
  metaDescription?: string;
  primaryH1?: string;
  firstDiscoveredAt: Date;
  lastDiscoveredAt: Date;
  lastTrackedAt?: Date;
  lastSitemapLastModAt?: Date;
  lastCheckedAt?: Date;
  discoverySources: WebsitePageDiscoverySource[];
  status: WebsitePageStatus;
  lastVerifiedAt?: Date;
  lastHttpStatus?: number;
  redirectDestination?: string;
  lastObservedUrl?: string;
  observedUrlVariants: string[];
  createdAt: Date;
  updatedAt: Date;
}

const websitePageSchema = new Schema<WebsitePage, Model<WebsitePage>>(
  {
    websiteId: { type: Schema.Types.ObjectId, ref: 'Website', required: true },
    canonicalPageKey: { type: String, required: true, trim: true, minlength: 64, maxlength: 64 },
    canonicalUrl: { type: String, required: true, trim: true, maxlength: 2048 },
    canonicalPath: { type: String, required: true, trim: true, maxlength: 2048 },
    title: { type: String, trim: true, maxlength: 500 },
    metaDescription: { type: String, trim: true, maxlength: 1000 },
    primaryH1: { type: String, trim: true, maxlength: 500 },
    firstDiscoveredAt: { type: Date, required: true },
    lastDiscoveredAt: { type: Date, required: true },
    lastTrackedAt: { type: Date },
    lastSitemapLastModAt: { type: Date },
    lastCheckedAt: { type: Date },
    discoverySources: {
      type: [{ type: String, enum: WEBSITE_PAGE_DISCOVERY_SOURCES }],
      required: true,
      default: [],
    },
    status: { type: String, enum: WEBSITE_PAGE_STATUSES, required: true, default: 'unverified' },
    lastVerifiedAt: { type: Date },
    lastHttpStatus: { type: Number, min: 100, max: 599 },
    redirectDestination: { type: String, trim: true, maxlength: 2048 },
    lastObservedUrl: { type: String, trim: true, maxlength: 2048 },
    observedUrlVariants: { type: [{ type: String, trim: true, maxlength: 2048 }], required: true, default: [] },
  },
  { timestamps: true },
);

websitePageSchema.index({ websiteId: 1, canonicalPageKey: 1 }, { unique: true });
websitePageSchema.index({ websiteId: 1, canonicalPath: 1, _id: 1 });

export const WebsitePageModel = model<WebsitePage>('WebsitePage', websitePageSchema);
