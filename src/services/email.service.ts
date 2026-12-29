import { readFile } from 'node:fs/promises';
import { Resend } from 'resend';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';
import { AppError } from '../middleware/error-handler.js';
import type { MonthlyReportDocument } from '../models/monthly-report.model.js';

interface EmailWebsite {
  name: string;
  domain: string;
}

const resendClient = env.RESEND_API_KEY ? new Resend(env.RESEND_API_KEY) : null;

export async function sendMonthlyReport(
  recipient: string,
  report: MonthlyReportDocument,
  website: EmailWebsite,
  pdfPath: string,
): Promise<string> {
  const period = `${formatDate(report.periodStart)} to ${formatDate(report.periodEnd)}`;
  const overview = getOverview(report);
  const attachment = await readFile(pdfPath);

  return sendWithResend({
    from: getConfiguredFromAddress(),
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
    attachments: [{ filename: pdfPath.split(/[\\/]/).pop() ?? 'TMTR20-report.pdf', content: attachment }],
  });
}

export async function sendPasswordResetEmail(
  recipient: string,
  token: string,
  expiresInMinutes: number,
): Promise<string> {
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

  return sendWithResend({
    from: getConfiguredFromAddress(),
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

export async function sendWorkspaceInvitationEmail(
  recipient: string,
  workspaceName: string,
  token: string,
  expiresInDays: number,
): Promise<string> {
  if (!env.FRONTEND_BASE_URL) {
    throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'Workspace invitation email delivery is not configured');
  }

  const frontendUrl = new URL(env.FRONTEND_BASE_URL);
  if (env.NODE_ENV === 'production' && frontendUrl.protocol !== 'https:') {
    throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'Workspace invitation email delivery is not configured');
  }

  const invitationUrl = new URL('/workspace-invitations/accept', frontendUrl);
  invitationUrl.hash = `token=${encodeURIComponent(token)}`;
  const encodedUrl = escapeHtml(invitationUrl.toString());
  return sendWithResend({
    from: getConfiguredFromAddress(),
    to: recipient,
    subject: `Join ${workspaceName} on TMTR20`,
    text: [
      'TMTR20 | WORKSPACE INVITATION',
      '',
      `You have been invited to join ${workspaceName}.`,
      `Accept invitation: ${invitationUrl.toString()}`,
      `This invitation expires in ${expiresInDays} days.`,
      '',
      'TMTR20 Website Intelligence',
    ].join('\n'),
    html: [
      '<!doctype html>',
      '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>',
      '<body style="margin:0;padding:0;background:#f1f3f5;font-family:Arial,sans-serif;color:#15181d">',
      '<div style="max-width:560px;margin:28px auto;padding:28px;background:#ffffff;border:1px solid #dfe3e8">',
      '<p style="margin:0 0 8px;color:#2864dc;font-size:12px;font-weight:bold">TMTR20 WORKSPACE INVITATION</p>',
      `<h1 style="margin:0 0 16px;font-size:24px">Join ${escapeHtml(workspaceName)}</h1>`,
      `<p style="line-height:1.6">Use the secure link below to accept this one-time invitation. It expires in ${expiresInDays} days.</p>`,
      `<p><a href="${encodedUrl}" style="display:inline-block;padding:12px 18px;background:#2864dc;color:#ffffff;text-decoration:none;font-weight:bold">Accept invitation</a></p>`,
      '</div></body></html>',
    ].join(''),
  });
}

async function sendWithResend(email: Parameters<Resend['emails']['send']>[0]): Promise<string> {
  if (!resendClient) {
    throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'Email delivery is not configured');
  }

  try {
    const { data, error } = await resendClient.emails.send(email);
    if (error) {
      logger.error(
        { provider: 'resend', error: getSafeProviderDiagnostics(error) },
        'Resend rejected an email request',
      );
      throw new AppError(503, 'EMAIL_DELIVERY_FAILED', 'Email delivery could not be completed');
    }

    if (!data?.id) {
      logger.error({ provider: 'resend' }, 'Resend accepted no email ID in its response');
      throw new AppError(503, 'EMAIL_DELIVERY_FAILED', 'Email delivery could not be completed');
    }

    return data.id;
  } catch (error) {
    if (error instanceof AppError) throw error;

    logger.error(
      { provider: 'resend', error: getSafeProviderDiagnostics(error) },
      'Resend email request failed',
    );
    throw new AppError(503, 'EMAIL_DELIVERY_FAILED', 'Email delivery could not be completed');
  }
}

function getConfiguredFromAddress(): string {
  if (!resendClient || !env.RESEND_FROM_EMAIL) {
    throw new AppError(503, 'EMAIL_NOT_CONFIGURED', 'Email delivery is not configured');
  }
  return env.RESEND_FROM_EMAIL;
}

function getSafeProviderDiagnostics(error: unknown): Record<string, string | number> {
  if (typeof error !== 'object' || error === null) return { errorType: typeof error };

  const details = error as { name?: unknown; statusCode?: unknown; code?: unknown };
  const diagnostics: Record<string, string | number> = {};
  if (typeof details.name === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(details.name)) {
    diagnostics.errorName = details.name;
  }
  if (typeof details.statusCode === 'number' && Number.isInteger(details.statusCode)) {
    diagnostics.statusCode = details.statusCode;
  }
  if (typeof details.code === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(details.code)) {
    diagnostics.errorCode = details.code;
  }
  return diagnostics;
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