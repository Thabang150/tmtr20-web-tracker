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
      'TMTR20 | ACCOUNT SECURITY',
      '',
      'Reset your password',
      '',
      'We received a request to reset your TMTR20 password.',
      `The secure link below can be used once and expires in ${expiresInMinutes} minutes.`,
      'If you did not request this change, you can ignore this message. Your password will remain unchanged.',
      '',
      `Reset link: ${resetUrl.toString()}`,
      '',
      'TMTR20 Website Intelligence',
    ].join('\n'),
    html: [
      '<!doctype html>',
      '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>',
      '<body style="margin:0;padding:0;background-color:#f1f3f5;font-family:Arial,Helvetica,sans-serif;color:#15181d">',
      `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all">Reset your TMTR20 password with a secure one-time link. It expires in ${expiresInMinutes} minutes.</div>`,
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;background-color:#f1f3f5">',
      '<tr><td align="center" style="padding:28px 12px">',
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:560px;border:1px solid #dfe3e8;border-collapse:collapse;background-color:#ffffff">',
      '<tr><td style="padding:20px 24px;border-bottom:1px solid #e4e7eb">',
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">',
      '<tr><td width="4" bgcolor="#2864dc" style="width:4px;background-color:#2864dc;font-size:0;line-height:0">&nbsp;</td>',
      '<td style="padding-left:12px"><strong style="font-size:16px;letter-spacing:1px;color:#15181d">TMTR20</strong><br>',
      '<span style="font-size:10px;letter-spacing:1.5px;color:#667085">WEBSITE INTELLIGENCE</span></td></tr></table>',
      '</td></tr>',
      '<tr><td style="padding:28px 24px">',
      '<p style="margin:0 0 8px;font-size:10px;font-weight:bold;letter-spacing:1.5px;color:#2864dc">ACCOUNT SECURITY</p>',
      '<h1 style="margin:0 0 16px;font-size:24px;line-height:1.25;font-weight:600;color:#15181d">Reset your password</h1>',
      '<p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#424a55">We received a request to reset your TMTR20 password. Use the secure link below to choose a new one.</p>',
      '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">',
      `<tr><td bgcolor="#2864dc" style="background-color:#2864dc"><a href="${encodedResetUrl}" style="display:inline-block;padding:13px 20px;color:#ffffff;font-size:14px;font-weight:bold;text-decoration:none">Reset password</a></td></tr>`,
      '</table>',
      `<p style="margin:18px 0 0;font-size:13px;line-height:1.6;color:#424a55">This single-use link expires in ${expiresInMinutes} minutes.</p>`,
      '<p style="margin:14px 0 0;font-size:13px;line-height:1.6;color:#667085">If you did not request this change, you can ignore this message. Your password will remain unchanged.</p>',
      '</td></tr>',
      '<tr><td style="padding:16px 24px;border-top:1px solid #e4e7eb;background-color:#f7f8fa;color:#667085;font-size:11px;line-height:1.5">TMTR20 Website Intelligence &nbsp;|&nbsp; Account Security</td></tr>',
      '</table>',
      '</td></tr></table>',
      '</body></html>',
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