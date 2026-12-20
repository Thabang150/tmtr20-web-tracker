import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { AppError } from '../middleware/error-handler.js';
import type { MonthlyReportDocument } from '../models/monthly-report.model.js';

interface EmailWebsite {
  name: string;
  domain: string;
}

export async function sendMonthlyReport(
  recipient: string,
  report: MonthlyReportDocument,
  website: EmailWebsite,
  pdfPath: string,
): Promise<void> {
  const period = `${formatDate(report.periodStart)} to ${formatDate(report.periodEnd)}`;
  const overview = getOverview(report);

  await createTransporter().sendMail({
    from: env.REPORT_EMAIL_FROM,
    to: recipient,
    subject: `TMTR20 monthly report: ${website.name} (${period})`,
    text: [
      `Hello,`,
      '',
      `Your TMTR20 website report for ${website.name} is ready.`,
      `Reporting period: ${period}`,
      '',
      `Visitors: ${overview.visitors ?? 0}`,
      `Sessions: ${overview.sessions ?? 0}`,
      `Page views: ${overview.pageViews ?? 0}`,
      `Conversions: ${overview.conversions ?? 0}`,
      `Conversion rate: ${overview.conversionRate ?? 0}%`,
      '',
      'The full report is attached as a PDF.',
      '',
      'TMTR20 Website Intelligence',
    ].join('\n'),
    attachments: [{ filename: pdfPath.split(/[\\/]/).pop() ?? 'TMTR20-report.pdf', path: pdfPath }],
  });
}

export async function sendPasswordResetEmail(
  recipient: string,
  token: string,
  expiresInMinutes: number,
): Promise<void> {
  if (!env.FRONTEND_BASE_URL) {
    throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'Password recovery email delivery is not configured');
  }

  const frontendUrl = new URL(env.FRONTEND_BASE_URL);
  if (env.NODE_ENV === 'production' && frontendUrl.protocol !== 'https:') {
    throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'Password recovery email delivery is not configured');
  }

  const resetUrl = new URL('/reset-password', frontendUrl);
  resetUrl.hash = new URLSearchParams({ token }).toString();
  const encodedResetUrl = escapeHtml(resetUrl.toString());

  await createTransporter().sendMail({
    from: env.REPORT_EMAIL_FROM,
    to: recipient,
    subject: 'Reset your TMTR20 password',
    text: [
      'TMTR20 Website Intelligence',
      '',
      'We received a request to reset the password for your account.',
      `Use this secure link to choose a new password: ${resetUrl.toString()}`,
      `This link expires in ${expiresInMinutes} minutes and can only be used once.`,
      '',
      'If you did not request a password reset, you can ignore this email. Your password will not change.',
      '',
      'TMTR20 Support',
    ].join('\n'),
    html: [
      '<!doctype html>',
      '<html lang="en"><body style="margin:0;background:#f3f5f8;font-family:Arial,sans-serif;color:#172033">',
      '<main style="max-width:560px;margin:32px auto;padding:32px;background:#fff;border-radius:12px">',
      '<p style="font-size:12px;font-weight:700;letter-spacing:2px;color:#2457d6">TMTR20</p>',
      '<h1 style="font-size:24px">Reset your password</h1>',
      '<p>We received a request to reset the password for your TMTR20 account.</p>',
      `<p><a href="${encodedResetUrl}" style="display:inline-block;padding:12px 20px;background:#2457d6;color:#fff;text-decoration:none;border-radius:6px">Choose a new password</a></p>`,
      `<p>This secure link expires in ${expiresInMinutes} minutes and can only be used once.</p>`,
      '<p>If you did not request a password reset, you can ignore this email. Your password will not change.</p>',
      '<p style="font-size:13px;color:#687386">TMTR20 Website Intelligence</p>',
      '</main></body></html>',
    ].join(''),
  });
}

function createTransporter() {
  if (!env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASSWORD || !env.REPORT_EMAIL_FROM) {
    throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'SMTP email delivery is not configured');
  }

  return nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    requireTLS: !env.SMTP_SECURE,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD },
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] ?? character);
}

function getOverview(report: MonthlyReportDocument): Record<string, unknown> {
  const metrics = report.metrics as Record<string, unknown>;
  const overview = metrics.overview;
  return typeof overview === 'object' && overview !== null ? overview as Record<string, unknown> : {};
}

function formatDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}