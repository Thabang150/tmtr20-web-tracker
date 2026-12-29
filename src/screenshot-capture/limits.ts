export const CAPTURE_LIMITS = {
  maxPageHeight: 12_000,
  maxViewports: 40,
  minDurationMs: 15_000,
  maxDurationMs: 180_000,
  maxOutputBytes: 25_000_000,
  maxViewportImageBytes: 5_000_000,
  maxDebugCaptureBytes: 80_000_000,
  maxViewportWidth: 1_600,
  maxViewportHeight: 1_200,
  maxRenderDelayMs: 1_000,
  maxOverlap: 400,
} as const;
