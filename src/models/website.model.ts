import { HydratedDocument, Model, Schema, Types, model } from 'mongoose';

export const WEBSITE_STATUSES = ['ACTIVE', 'PAUSED', 'ARCHIVED'] as const;
export type WebsiteStatus = (typeof WEBSITE_STATUSES)[number];

export const WEBSITE_PAGE_DISCOVERY_STATUSES = [
  'not_started',
  'pending',
  'running',
  'completed',
  'partially_completed',
  'failed',
] as const;
export type WebsitePageDiscoveryStatus = (typeof WEBSITE_PAGE_DISCOVERY_STATUSES)[number];

export interface FunnelStep {
  key: string;
  name: string;
  eventName: string;
  pagePath?: string;
  pagePathPrefix?: string;
}

export interface Funnel {
  key: string;
  name: string;
  active: boolean;
  steps: FunnelStep[];
  createdAt: Date;
  updatedAt: Date;
}

export interface Website {
  ownerId: Types.ObjectId;
  workspaceId?: Types.ObjectId;
  workspaceMigrationClaimId?: string;
  workspaceMigrationWorkspaceId?: Types.ObjectId;
  name: string;
  url: string;
  domain: string;
  trackingId: string;
  timezone: string;
  status: WebsiteStatus;
  funnels: Funnel[];
  pageInventoryDiscoveryStatus: WebsitePageDiscoveryStatus;
  pageInventoryDiscoveryStartedAt?: Date;
  pageInventoryDiscoveryCompletedAt?: Date;
  pageInventoryDiscoveryRunId?: string;
  pageInventoryDiscoveryMessage?: string;
  pageInventoryDiscoveryWarnings: string[];
  pageInventoryDiscoveryPageCount: number;
  pageInventorySitemapPageCount: number;
  pageInventoryCrawlerPageCount: number;
  createdAt: Date;
  updatedAt: Date;
}

export type WebsiteDocument = HydratedDocument<Website>;

const websiteSchema = new Schema<Website, Model<Website>>(
  {
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    workspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', index: true },
    workspaceMigrationClaimId: { type: String, trim: true, maxlength: 64, select: false },
    workspaceMigrationWorkspaceId: { type: Schema.Types.ObjectId, ref: 'BusinessWorkspace', select: false },
    name: { type: String, required: true, trim: true, minlength: 2, maxlength: 150 },
    url: { type: String, required: true, trim: true },
    domain: { type: String, required: true, trim: true, lowercase: true, index: true },
    trackingId: { type: String, required: true, unique: true, index: true },
    timezone: { type: String, required: true, default: 'UTC' },
    status: { type: String, enum: WEBSITE_STATUSES, required: true, default: 'ACTIVE' },
    funnels: { type: Schema.Types.Mixed, default: [] },
    pageInventoryDiscoveryStatus: {
      type: String,
      enum: WEBSITE_PAGE_DISCOVERY_STATUSES,
      required: true,
      default: 'not_started',
    },
    pageInventoryDiscoveryStartedAt: { type: Date },
    pageInventoryDiscoveryCompletedAt: { type: Date },
    pageInventoryDiscoveryRunId: { type: String, select: false },
    pageInventoryDiscoveryMessage: { type: String, trim: true, maxlength: 500 },
    pageInventoryDiscoveryWarnings: { type: [String], default: [] },
    pageInventoryDiscoveryPageCount: { type: Number, min: 0, default: 0 },
    pageInventorySitemapPageCount: { type: Number, min: 0, default: 0 },
    pageInventoryCrawlerPageCount: { type: Number, min: 0, default: 0 },
  },
  { timestamps: true },
);

websiteSchema.index({ ownerId: 1, status: 1 });
websiteSchema.index({ workspaceId: 1, status: 1 });
websiteSchema.index({ workspaceMigrationClaimId: 1 }, { unique: true, sparse: true });

export const WebsiteModel = model<Website>('Website', websiteSchema);