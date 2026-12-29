import type { RequestHandler } from 'express';
import { AppError } from '../middleware/error-handler.js';
import * as websitePageService from '../services/website-page.service.js';
import { analyticsDateRangeSchema, toUtcDateRange } from '../validators/analytics.validators.js';

export const list: RequestHandler = async (request, response, next) => {
  try {
    const userId = requireUserId(request);
    const dateRange = analyticsDateRangeSchema.safeParse(request.query);
    if (!dateRange.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'startDate and endDate must be valid');
    }
    const page = parsePositiveInteger(request.query.page, 1, 100_000, 'page');
    const pageSize = parsePositiveInteger(request.query.pageSize, 100, 250, 'pageSize');
    const data = await websitePageService.listWebsitePages(
      userId,
      getWebsiteId(request),
      toUtcDateRange(dateRange.data),
      page,
      pageSize,
    );
    response.json({ success: true, data, message: 'Website page inventory retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const get: RequestHandler = async (request, response, next) => {
  try {
    const data = await websitePageService.getWebsitePage(
      requireUserId(request),
      getWebsiteId(request),
      getPageId(request),
    );
    response.json({ success: true, data, message: 'Website page retrieved successfully' });
  } catch (error) {
    next(error);
  }
};

export const refresh: RequestHandler = async (request, response, next) => {
  try {
    const data = await websitePageService.refreshWebsitePageInventory(
      requireUserId(request),
      getWebsiteId(request),
    );
    response.status(202).json({ success: true, data, message: 'Website page discovery requested' });
  } catch (error) {
    next(error);
  }
};

function requireUserId(request: Parameters<RequestHandler>[0]): string {
  if (!request.user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required');
  return request.user.id;
}

function getWebsiteId(request: Parameters<RequestHandler>[0]): string {
  const websiteId = request.params.id;
  if (typeof websiteId !== 'string') throw new AppError(404, 'WEBSITE_NOT_FOUND', 'Website not found');
  return websiteId;
}

function getPageId(request: Parameters<RequestHandler>[0]): string {
  const pageId = request.params.pageId;
  if (typeof pageId !== 'string') throw new AppError(404, 'WEBSITE_PAGE_NOT_FOUND', 'Website page not found');
  return pageId;
}

function parsePositiveInteger(
  value: unknown,
  fallback: number,
  maximum: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new AppError(400, 'VALIDATION_ERROR', `${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new AppError(400, 'VALIDATION_ERROR', `${name} is outside the supported range`);
  }
  return parsed;
}
