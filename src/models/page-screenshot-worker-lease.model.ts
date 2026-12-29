import { Model, Schema, model } from 'mongoose';

interface PageScreenshotWorkerLease {
  _id: string;
  lockToken?: string;
  lockedUntil?: Date;
}

const pageScreenshotWorkerLeaseSchema = new Schema<PageScreenshotWorkerLease, Model<PageScreenshotWorkerLease>>(
  {
    _id: { type: String, required: true },
    lockToken: { type: String },
    lockedUntil: { type: Date },
  },
  { versionKey: false },
);

export const PageScreenshotWorkerLeaseModel = model<PageScreenshotWorkerLease>(
  'PageScreenshotWorkerLease',
  pageScreenshotWorkerLeaseSchema,
);
