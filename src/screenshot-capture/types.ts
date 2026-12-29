export type CaptureRequest = {
  url: string;
  viewportWidth: number;
  viewportHeight: number;
  overlap: number;
  renderDelayMs: number;
  maxPageHeight: number;
  maxViewports: number;
  maxDurationMs: number;
  allowedHostname?: string;
  allowedPort?: number;
};

export type CaptureStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export type CaptureProgress = {
  currentScrollY: number;
  totalHeight: number;
  completedViewports: number;
  estimatedViewports: number;
};

export type ViewportCaptureMetadata = {
  index: number;
  scrollY: number;
  viewportWidth: number;
  viewportHeight: number;
  imageWidth: number;
  imageHeight: number;
  bytes: number;
  imageUrl: string;
};

export type CaptureResult = {
  width: number;
  height: number;
  bytes: number;
  durationMs: number;
  imageUrl: string;
  captures: ViewportCaptureMetadata[];
  documentWidth: number;
  documentHeight: number;
  httpStatus: number;
  finalUrl: string;
  title?: string;
};

export type CaptureJobSnapshot = {
  id: string;
  status: CaptureStatus;
  progress: CaptureProgress;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  durationMs?: number;
  result?: CaptureResult;
  error?: {
    code: string;
    message: string;
  };
};
