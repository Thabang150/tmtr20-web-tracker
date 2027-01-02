# TMTR20 Website Intelligence

Backend foundation for website tracking, analytics, audits, and monthly reports.

## Phase 1 and Phase 2

Phase 1 provides the TypeScript/Express application shell, environment validation, MongoDB connection handling, Helmet, CORS, request limits, rate limiting, structured logging, centralized error responses, and health endpoints. Phase 2 adds registration, login, access-token authentication, refresh-token rotation, logout, and the current-user endpoint.

## Requirements

- Node.js 20 or newer
- MongoDB 7 or newer, local or hosted

## Setup

```powershell
npm install
Copy-Item .env.example .env
```

Edit `.env` and replace both JWT secrets with random values of at least 32 characters. Start MongoDB, then run:

```powershell
npm run dev
```

The API listens on `http://localhost:3000` by default.

## Phase 1 checks

```powershell
npm run typecheck
npm run build
Invoke-RestMethod http://localhost:3000/health
Invoke-RestMethod http://localhost:3000/
```

`/health` reports whether the application can currently see an established MongoDB connection.

## Authentication API

All authentication routes are under `/api/auth`:

- `POST /register` creates an `ADMIN` account. The role is assigned server-side.
- `POST /login` returns an access token and refresh token.
- `POST /refresh` rotates a refresh token and revokes the previous one.
- `POST /logout` revokes the supplied refresh token.
- `POST /forgot-password` sends password-reset instructions when an active account exists. It always returns the same generic success response.
- `POST /reset-password` accepts a single-use reset token and a new password, then revokes active refresh tokens.
- `GET /me` requires `Authorization: Bearer <accessToken>`.

Access tokens are short-lived. Refresh tokens are persisted as SHA-256 hashes and expire after seven days. Passwords are hashed with bcrypt and never returned in API responses.
Password-reset tokens are random, stored only as SHA-256 hashes, expire after 30 minutes, and are single-use. The reset operation uses a MongoDB transaction; configure `MONGODB_URI` for a replica-set deployment such as MongoDB Atlas.

Example registration:

```powershell
http POST :3000/api/auth/register name="Test User" email="test@example.com" password="correct-horse-battery-staple"
```

Example login:

```powershell
http POST :3000/api/auth/login email="test@example.com" password="correct-horse-battery-staple"
```

Use the returned `accessToken` with:

```powershell
http GET :3000/api/auth/me "Authorization:Bearer <accessToken>"
```

## Website API

All website routes require `Authorization: Bearer <accessToken>`:

- `POST /api/websites` creates a website and assigns ownership from the token.
- `GET /api/websites` lists only websites owned by the authenticated user.
- `GET /api/websites/:id` retrieves one owned website.
- `PATCH /api/websites/:id` updates an owned website.
- `DELETE /api/websites/:id` archives an owned website rather than physically deleting it.
- `GET /api/websites/:id/pages` lists the persistent page inventory. It requires `startDate` and `endDate` and supports `page` and `pageSize` pagination; page-view counts use that date range.
- `GET /api/websites/:id/pages/:pageId` retrieves metadata for one inventory page.
- `POST /api/websites/:id/pages/refresh` queues an inventory discovery run and returns its current status.
- `GET /api/websites/:id/pages/:pageId/screenshots` lists recent screenshot versions and capture status.
- `POST /api/websites/:id/pages/:pageId/screenshots` queues a capture or recapture.
- `GET /api/websites/:id/pages/:pageId/screenshots/:screenshotId/content` streams a saved screenshot after ownership checks.

Website URLs must use `http` or `https`. URLs are normalized, domains are lowercased, and tracking IDs are generated server-side. The client cannot submit an `ownerId`.
Page inventory is separate from date-limited top-page rankings. Website creation and first inventory access enqueue initial discovery; a MongoDB-backed status and the existing `node-cron` scheduler recover pending or stale runs. Discovery checks `/sitemap.xml` and sitemap indexes first. If fewer than 25 pages are found, the configured homepage is absent, or sitemap processing reports warnings, a bounded crawler supplements the inventory. The crawler honors robots.txt, follows same-domain links only, and caps traversal at 20 fetched pages, depth 3, 250 discovered URLs, 2 MiB per response, and 20 seconds. Sitemap-only and link-discovered pages remain unverified until a tracked page view or successful crawler request confirms access. Sitemap disappearance, crawler omissions, and temporary failures do not mark pages removed. Requests validate same-domain redirects, resolve and pin public IP addresses, and reject private/internal DNS answers. Query strings are canonicalized and tracking or sensitive parameters are excluded from stored page identity.

Example create request:

```powershell
http POST :3000/api/websites `
	"Authorization:Bearer <accessToken>" `
	name="TMTR20 Demo" `
	url="https://Example.com/landing" `
	timezone="Africa/Johannesburg"
```

## Tracking API

`POST /api/track` is public and does not use dashboard JWT authentication. It requires a valid active website tracking ID. Requests are limited to 120 per IP per minute, use a 100KB body limit, and accept only the supported event names.

Supported events:

`page_view`, `session_start`, `whatsapp_click`, `phone_click`, `email_click`, `form_submission`, `cta_click`, `scroll_depth`, `engagement_time`, `outbound_click`, `form_start`, `form_abandonment`, `rage_click`, `dead_click`, `click`

Example:

```powershell
http POST :3000/api/track `
	trackingId="tmtr_<tracking-id>" `
	visitorId="visitor-123" `
	sessionId="session-123" `
	eventName="page_view" `
	pageUrl="https://example.com/services" `
	pagePath="/services" `
	referrer="https://google.com" `
	utmSource="google" `
	utmMedium="organic" `
	device="desktop" `
	browser="Chrome"
```

Accepted events return `202` with `{ "accepted": true }`. Events are tied to the website resolved from the tracking ID. Sessions are upserted by `(websiteId, sessionId)` and page-view events increment their page-view count.

Conversion analytics are available through the authenticated `GET /api/websites/:id/conversions` endpoint. The response includes conversion event totals, unique converting sessions, conversion breakdowns by page/source/device, and a session-based conversion rate. Website owners can define bounded funnels with `GET/POST /api/websites/:id/funnels` and evaluate one with `?funnel=<key>`.

The authenticated `GET /api/websites/:id/intelligence` endpoint connects acquisition, landing page, device, behavior, and conversion data into bounded aggregate rows. It also returns recorded last-page counts. These are aggregate analytics only and do not expose visitor or session identifiers.

The intelligence response also includes deterministic opportunities, problems, trends, anomalies, and recommendation IDs. These are evidence-based patterns with minimum sample thresholds, not causal or AI-generated conclusions.

The `click` event stores only normalized, bucketable coordinates for heatmap aggregation. It excludes form controls and editable content and does not attach screenshot bytes, cursor paths, or session video. Page screenshot versions are captured independently as described below. Behavior and heatmap aggregates are available through the authenticated `GET /api/websites/:id/behavior` endpoint.
Behavior click and scroll aggregates include canonical page keys so the dashboard can filter them against the persistent page inventory. Scroll results remain threshold-reach counts, not continuous scroll tracking.

## Page screenshots

Screenshot capture uses one fixed desktop profile (1440 × 1000 CSS pixels) and stores immutable JPEG versions in a private S3-compatible bucket. Full-page capture is used for pages up to 10,000 pixels tall; taller or horizontally overflowing pages use the viewport. Each version records its capture time, dimensions, viewport, version number, and image fingerprint. It does not store a full URL or expose an object-storage URL. The Behaviour page retrieves image bytes through the authenticated API and labels the selected capture time; screenshots are not yet associated with historical analytics periods.

After inventory discovery, the backend queues at most ten pages without a prior capture. Newly tracked pages are also queued individually. Further pages can be captured from the Behaviour page. A single MongoDB-leased worker processes captures sequentially and retries one stale interrupted job. Capture is not required for website creation, tracking, or page discovery.
Successful capture verifies the page as active, or records an in-domain redirect destination; a failed capture does not mark a page removed.

Configure all four required storage values to enable capture:

```env
SCREENSHOT_S3_BUCKET=private-bucket-name
SCREENSHOT_S3_REGION=us-east-1
SCREENSHOT_S3_ACCESS_KEY_ID=server-side-access-key
SCREENSHOT_S3_SECRET_ACCESS_KEY=server-side-secret-key
```

For S3-compatible providers, optionally set `SCREENSHOT_S3_ENDPOINT` and `SCREENSHOT_S3_FORCE_PATH_STYLE=true` as required by the provider. Keep the bucket private and enable the provider's public-access blocking; the application does not create public URLs. If storage is not configured, inventory and capture-status APIs remain available, but captures cannot be queued or displayed.

Browser navigation and every HTTP(S) subresource are intercepted and fetched through the existing DNS-pinned public-IP validator. The browser is restricted to the configured website origin, redirects are checked individually, non-GET requests and form submissions are blocked, and WebSocket/WebRTC/WebTransport access is disabled. Request count, concurrent fetches, response bytes, navigation time, image dimensions, and screenshot file size are bounded. Pages are not logged in to or interacted with.

## Real website tracking script

The project now exposes a public browser tracker at `/tracker.js` so real external websites can send analytics into the existing backend without changing the core analytics architecture.

### Install the tracker on a website

```html
<script
  src="http://localhost:3000/tracker.js"
  data-site-id="tmtr_<tracking-id>"
  defer>
</script>
```

For production, use the hosted tracker URL configured by the environment, for example:

```html
<script
  src="https://analytics.tmtr20.com/tracker.js"
  data-site-id="tmtr_<tracking-id>"
  defer>
</script>
```

The script automatically:

- creates or reuses an anonymous visitor ID in localStorage
- creates or reuses a session ID with a 30-minute inactivity timeout
- sends `session_start` once per new session
- sends `page_view` on page load and SPA route changes
- tracks WhatsApp, telephone, email, form, and CTA clicks
- captures UTM parameters, referrer, browser, and device metadata
- fails silently if the analytics endpoint is unavailable

### Browser debug mode

Append `?tmtr20_debug=true` to the page URL to enable lightweight console logging for development.

The demo page is intentionally not part of the backend deployment. Use a real client website or a temporary HTML page in a separate project when testing installation.

## Analytics API

All analytics routes require `Authorization: Bearer <accessToken>` and ownership of the requested website:

- `GET /api/websites/:id/overview`
- `GET /api/websites/:id/traffic`
- `GET /api/websites/:id/conversions`
- `GET /api/websites/:id/sources`
- `GET /api/websites/:id/top-pages`

Every route requires `startDate` and `endDate` query parameters. Date-only values are interpreted as UTC calendar dates, with `endDate` inclusive.

Example:

```powershell
http GET ":3000/api/websites/<website-id>/overview?startDate=2026-09-01&endDate=2026-09-30" `
	"Authorization:Bearer <accessToken>"
```

The overview returns visitors, sessions, page views, pages per session, average session duration, conversions, conversion rate, and conversion breakdown. Traffic returns daily trends; sources returns source/medium/campaign rows; top-pages returns page-view rankings.

## Website Audit API

All audit routes require `Authorization: Bearer <accessToken>` and ownership of the requested website:

- `POST /api/websites/:id/audits` runs a new audit. The website must be active.
- `GET /api/websites/:id/audits` returns historical audits, newest first.
- `GET /api/websites/:id/audits/latest` returns the newest audit or `null`.

The current audit engine checks HTTP status, response time, HTTPS, title, meta description, H1, viewport, robots.txt, sitemap.xml, and selected security headers. Results also include bounded server-observed details for SEO, basic accessibility, security headers, mixed content, and same-origin resource statuses. Each run is saved as a separate historical document. The engine does not claim to measure Core Web Vitals, browser JavaScript runtime errors, or provide a complete security/accessibility assessment.

Example:

```powershell
http POST :3000/api/websites/<website-id>/audits `
	"Authorization:Bearer <accessToken>"
```

## Monthly Report API

All report routes require `Authorization: Bearer <accessToken>` and ownership of the requested website:

- `POST /api/websites/:id/reports/monthly` generates report data for a period.
- `GET /api/websites/:id/reports` returns historical reports, newest first.
- `GET /api/websites/:id/reports/latest` returns the newest report or `null`.
- `GET /api/websites/:id/reports/:reportId/pdf` downloads the generated PDF.
- `POST /api/websites/:id/reports/:reportId/email` emails the PDF to the website owner.

Report generation reuses the analytics service and latest website audit. The period is unique per website, so repeating the same request returns the existing report rather than creating a duplicate. PDF files are stored under `REPORT_STORAGE_PATH`, which defaults to `storage/reports`. Filenames use the website name and month, for example `TMTR20-site-for-B-September-2026-report.pdf`.

Example:

```powershell
http POST :3000/api/websites/<website-id>/reports/monthly `
	"Authorization:Bearer <accessToken>" `
	periodStart="2026-09-01" `
	periodEnd="2026-10-01"
```

After generation, copy the report `_id` and download its PDF:

```powershell
http GET :3000/api/websites/<website-id>/reports/<report-id>/pdf `
	"Authorization:Bearer <accessToken>" `
	--download --output tmtr20-report.pdf
```

Email the report after configuring Resend:

```powershell
http POST :3000/api/websites/<website-id>/reports/<report-id>/email `
	"Authorization:Bearer <accessToken>"
```

The email is sent to the website owner’s login email by default and includes the PDF attachment. To provide another recipient:

```powershell
http POST :3000/api/websites/<website-id>/reports/<report-id>/email `
	"Authorization:Bearer <accessToken>" `
	recipientEmail="client@example.com"
```

Successful delivery changes the report status to `SENT`; failed delivery changes it to `FAILED`. The sender is always configured by `RESEND_FROM_EMAIL`.

Required email environment variables:

```env
RESEND_API_KEY=your-resend-api-key
RESEND_FROM_EMAIL=reports@your-verified-domain.example
FRONTEND_BASE_URL=https://your-frontend.example.com
```

Configure `RESEND_API_KEY` with a Resend API key and `RESEND_FROM_EMAIL` with a sender address authorized for your verified Resend domain. Both monthly reports and password recovery use these settings. `FRONTEND_BASE_URL` is used to build the `/reset-password` link and must use HTTPS in production. Email delivery fails safely when Resend is not configured or rejects a request.

## Monthly Scheduler

The scheduler processes every active website, generates the previous completed UTC calendar month, generates its PDF, emails it to the website owner, and records `SENT` or `FAILED` status. Each website is handled independently, and the unique report period prevents duplicate report records on repeated runs.

The scheduler is disabled by default:

```env
REPORT_SCHEDULER_ENABLED=false
REPORT_SCHEDULER_CRON=0 2 1 * *
```

Enable it for production with:

```env
REPORT_SCHEDULER_ENABLED=true
REPORT_SCHEDULER_CRON=0 2 1 * *
```

For a local smoke test, temporarily use `REPORT_SCHEDULER_CRON=* * * * *` and set `REPORT_SCHEDULER_ENABLED=true`, then start the server and watch the logs. Restore the monthly expression and disable the scheduler afterward to avoid repeated test emails.

## Deploying the backend to Render

Render is the recommended host for this backend because it runs as a persistent Node/Express service, maintains a MongoDB connection, serves `/tracker.js`, and can run the monthly scheduler. Vercel serverless functions are not a good fit for this process-oriented architecture.

This repository includes `render.yaml` for a Blueprint deployment and `Dockerfile` for container-based hosting.

### Render setup

1. Push this backend repository to GitHub.
2. In Render, choose **New +** then **Blueprint** and select the repository.
3. Render will build the Dockerfile selected by `render.yaml`; the runtime image supplies the matching Playwright Chromium build.
4. Set the Blueprint's secret environment values:
	 - `MONGODB_URI`: your MongoDB Atlas connection string.
	 - `CORS_ORIGIN`: the exact frontend origin, such as `https://app.example.com`. Use comma-separated origins for more than one frontend.
	 - `TRACKING_SCRIPT_URL`: `https://<your-render-service>.onrender.com/tracker.js`.
	 - `TRACKING_API_URL`: `https://<your-render-service>.onrender.com/api/track`.
	 - `FRONTEND_BASE_URL`: the public frontend origin used in password-reset links.
	 - `RESEND_API_KEY`: a Resend API key (keep this secret).
	 - `RESEND_FROM_EMAIL`: a sender address on a verified Resend domain.
	 - `SCREENSHOT_S3_BUCKET`, `SCREENSHOT_S3_REGION`, `SCREENSHOT_S3_ACCESS_KEY_ID`, and `SCREENSHOT_S3_SECRET_ACCESS_KEY`: credentials and location for a private S3-compatible screenshot bucket.
	 - `SCREENSHOT_S3_ENDPOINT` and `SCREENSHOT_S3_FORCE_PATH_STYLE`: optional provider-specific settings.
5. In MongoDB Atlas, add Render's outbound access as allowed network access. For an initial deployment, `0.0.0.0/0` works technically but should be restricted when your hosting network policy allows it.
6. Confirm the deployment health check at `https://<your-render-service>.onrender.com/health`.
7. Confirm the tracker file at `https://<your-render-service>.onrender.com/tracker.js`.

Verify your sending domain in the Resend dashboard and configure its required DNS records before sending production email. Add the Resend API key and sender address to Render's environment settings; do not put the API key in `render.yaml`.

Do not commit `.env`, database credentials, Resend API keys, or JWT secrets. Use `.env.example` as the local template and Render's environment settings for production secrets.

### Render free-tier note

Render's free web services can sleep after inactivity. The first tracking request after sleep may be delayed or missed by a visitor leaving immediately. Use an always-on plan for dependable production analytics, or keep the service warm with an external health check if that fits your deployment policy.

## Connecting a real external website

1. Start the backend locally or deploy it to Render.
2. Create the website through the authenticated dashboard/API. The backend generates the `trackingId`; never invent or expose an owner ID in the browser.
3. Copy the generated tracking ID from the website record.
4. Add this snippet inside the external website's `<head>`:

```html
<script
	src="https://<your-render-service>.onrender.com/tracker.js"
	data-site-id="tmtr_<tracking-id-from-tmtr20>"
	defer>
</script>
```

The served script uses the backend's `TRACKING_API_URL` configuration automatically. You can override it explicitly with `data-api-url="https://<your-render-service>.onrender.com/api/track"` when a proxy or custom domain separates the script and API hosts.

5. Publish the external website and visit it once.
6. Confirm the browser Network panel shows `POST /api/track` requests returning `202`.
7. Use the dashboard analytics endpoints with the website's authenticated owner account to confirm sessions and page views.

The same snippet works in plain HTML, WordPress/custom HTML headers, React's public HTML template, and Next.js `app/layout.tsx` or `pages/_document.tsx`. Replace only the `src` URL and `data-site-id`; do not put JWTs, MongoDB credentials, or other backend secrets in the snippet.

## Instagram integration configuration

Instagram API with Instagram Login supports professional Instagram Business and Creator accounts. Configure the following secrets only in backend environment settings:

```env
INSTAGRAM_APP_ID=
INSTAGRAM_APP_SECRET=
INSTAGRAM_OAUTH_CALLBACK_URL=https://<your-backend>.onrender.com/api/social/oauth/instagram/callback
INSTAGRAM_API_VERSION=v27.0
SOCIAL_TOKEN_ENCRYPTION_KEY=
FRONTEND_BASE_URL=https://app.example.com
```

`SOCIAL_TOKEN_ENCRYPTION_KEY` must encode exactly 32 bytes as 64 hexadecimal characters or base64.

In the Meta Developer App:

1. Create or select an app and enable Instagram API with Instagram Login.
2. Add `instagram_business_basic` and `instagram_business_manage_insights`.
3. Register `INSTAGRAM_OAUTH_CALLBACK_URL` as an allowed OAuth redirect URL.
4. Add the exact production callback URL to the app configuration.
5. Use the Instagram login flow with professional accounts; personal accounts are not supported.
6. Before production use for client-owned accounts, complete Meta app review and verify that advanced access is available for the required permissions.

Do not add publishing, messaging, advertising or comment-management permissions for this integration.

## YouTube integration configuration

YouTube uses Google OAuth with read-only channel and Analytics access. Add the following values to the backend environment, and store the client secret only in Render's secret settings:

```env
YOUTUBE_CLIENT_ID=
YOUTUBE_CLIENT_SECRET=
YOUTUBE_OAUTH_CALLBACK_URL=https://tmtr20-web-tracker.onrender.com/api/social/oauth/youtube/callback
SOCIAL_TOKEN_ENCRYPTION_KEY=
FRONTEND_BASE_URL=https://app.example.com
```

`SOCIAL_TOKEN_ENCRYPTION_KEY` is shared by all social integrations and must encode exactly 32 bytes as 64 hexadecimal characters or base64. The callback URL must exactly match the authorized redirect URI in Google Cloud Console; production callback URLs must use HTTPS.

In Google Cloud Console:

1. Create an OAuth client with application type **Web application** and register the exact callback URL above.
2. Enable the **YouTube Data API v3** and **YouTube Analytics API** for the project.
3. Configure the OAuth consent screen and add the required test users while the app is in testing.
4. Keep the requested scopes limited to `https://www.googleapis.com/auth/youtube.readonly` and `https://www.googleapis.com/auth/yt-analytics.readonly`.
5. Complete Google OAuth verification as required before serving external users. Testing-mode refresh tokens may expire, and unverified-app user limits can block broader use.

The integration identifies a channel through the authenticated account. For safety, an account returning multiple accessible channels is not connected because this v1 flow does not provide channel selection. Public channel statistics are retrieved separately from private channel Analytics. Analytics uses a recent complete daily range and omits metrics not returned by YouTube; API reporting delays and channel eligibility can affect availability.

## Facebook Pages integration configuration

Facebook Pages uses Facebook Login and the Pages API v27.0. Configure a Facebook app ID and secret, the exact callback URL below, and the existing shared social token encryption key in the backend environment:

```env
FACEBOOK_APP_ID=
FACEBOOK_APP_SECRET=
FACEBOOK_OAUTH_CALLBACK_URL=https://tmtr20-web-tracker.onrender.com/api/social/oauth/facebook/callback
SOCIAL_TOKEN_ENCRYPTION_KEY=
FRONTEND_BASE_URL=https://app.example.com
```

In the Meta Developer App, enable Facebook Login, register the callback URL as a valid OAuth redirect URI, and request only `pages_show_list`, `pages_read_engagement`, and `read_insights`. The app must have the access level required for the Pages it will serve. Use a Facebook Login app with these permissions; Instagram Login credentials are not assumed to be interchangeable.

The callback verifies the authenticated Facebook identity and discovers only Pages where the user has the `ANALYZE` task. Each eligible Page is stored as a separate workspace-scoped connection, with its Page access token encrypted using `SOCIAL_TOKEN_ENCRYPTION_KEY`. Reconnecting the same Page updates its existing connection; disconnecting removes its stored credential but leaves historical snapshots intact. The user access token used to discover Pages is not persisted. Facebook Page tokens are not refreshed by this integration; expired or revoked access requires reconnecting.

The initial and manual syncs query the official Page Insights API for daily `page_media_view`, `page_total_media_view_unique`, `page_post_engagements`, `page_follows`, and `page_total_actions` values over a rolling range of up to 90 days. Each metric is requested separately so one unavailable metric does not hide the others. Unique viewers and lifetime follower counts are not added across days; daily media views, engagements, and Page action clicks are shown as separate returned daily totals. Public Page statistics are not substituted for Insights. Meta only provides Page Insights for Pages with at least 100 likes, most data updates about every 24 hours, and historical access is limited to two years. Missing or restricted data is omitted rather than represented as zero.

## TikTok integration configuration

TikTok uses Login Kit and the official Display API. Configure these backend variables in Render; keep the client secret there and do not add it to frontend configuration:

```env
TIKTOK_CLIENT_KEY=
TIKTOK_CLIENT_SECRET=
TIKTOK_OAUTH_CALLBACK_URL=https://tmtr20-web-tracker.onrender.com/api/social/oauth/tiktok/callback
SOCIAL_TOKEN_ENCRYPTION_KEY=
FRONTEND_BASE_URL=https://app.example.com
```

In the TikTok for Developers portal, enable Login Kit and Display API, register the exact HTTPS callback URL, and request only `user.info.basic`, `user.info.profile`, `user.info.stats`, and `video.list`. The web authorization flow uses a server-generated single-use state token and does not add PKCE parameters because the documented web flow does not specify PKCE.

TikTok access and refresh token lifetimes are taken from `expires_in` and `refresh_expires_in`. Refresh tokens rotate; the backend serializes refresh attempts and atomically stores the returned access token and replacement refresh token encrypted with the shared `SOCIAL_TOKEN_ENCRYPTION_KEY`. Reauthorization is required after revoked or expired refresh credentials.

The Display API returns cumulative profile and per-video counters, not daily audience analytics. The dashboard labels these as authorized profile snapshots or cumulative video counters, keeps each video separate, and only calculates a change when two timestamped observations exist. Video cover URLs expire after six hours and are omitted from API responses after expiry until a later sync refreshes them. Missing scopes and unavailable counters are not represented as zero. TikTok account approval and API availability depend on the app's product configuration and TikTok's access review.

## LinkedIn integration configuration

LinkedIn uses OAuth 2.0 and OpenID Connect for member identity. Configure the client credentials and exact callback URL in Render; the shared token encryption key remains server-only:

```env
LINKEDIN_CLIENT_ID=
LINKEDIN_CLIENT_SECRET=
LINKEDIN_OAUTH_CALLBACK_URL=https://tmtr20-web-tracker.onrender.com/api/social/oauth/linkedin/callback
SOCIAL_TOKEN_ENCRYPTION_KEY=
FRONTEND_BASE_URL=https://app.tmtr20.com
```

The default request is limited to `openid profile`; it does not grant analytics or organization access. After LinkedIn approves the Community Management API product and each needed permission, configure only those approved scopes in `LINKEDIN_ADDITIONAL_SCOPES`. Supported additions are `r_organization_social`, `r_organization_followers`, `rw_organization_admin`, `r_member_profileAnalytics`, and `r_member_postAnalytics`. `rw_organization_admin` is required by LinkedIn's current organization discovery/reporting endpoints and has broader LinkedIn privileges, but this integration only issues read requests and implements no publishing or management actions. Do not configure any `w_*` scope.

When Community Management scopes are enabled, set `LINKEDIN_API_VERSION` to a currently supported `YYYYMM` release. LinkedIn publishes versioned Marketing APIs monthly; the current official documentation lists `202611`. OAuth and OpenID Connect remain available without a Marketing API version. Programmatic refresh tokens are only issued to approved Marketing Developer Platform partners; the integration stores and uses a refresh token only when LinkedIn actually returns one. Otherwise, the member must reconnect after the access token expires.

LinkedIn sync stores only metrics returned by the API, with provider identifiers and metric periods. Organization reporting snapshots expire after one year; member analytics snapshots expire after 48 hours. Organization name and vanity metadata is isolated in a TTL collection and expires after 30 days. Authenticated-member name/photo storage is disclosed beside the Connect action; disconnect deletes those fields, organization records and metric snapshots. Company post text and publication timestamps are not stored. Organization post metrics and daily statistics depend on approved permissions and company administrator access. Each sync processes up to five company pages, prioritizing pages with the oldest sync to stay within LinkedIn Development-tier limits. LinkedIn does not document an OAuth token-revocation endpoint for this flow, so members may also revoke the app in LinkedIn account settings.

For local testing, use `http://localhost:3000/tracker.js` and a real active tracking ID. The external page must be opened from a web server rather than relying on `file://` when testing browser requests.

The tracker automatically sends `session_start` and `page_view`, reuses anonymous visitor/session IDs, detects SPA navigation, and records WhatsApp, phone, email, form, and CTA events. It does not collect form values or passwords. Add `?tmtr20_debug=true` to a test page URL for non-sensitive console diagnostics.

## Planned architecture

`User -> Website -> Event, Session, Lead, WebsiteAudit, MonthlyReport`

Every analytics record is website-scoped. Authenticated website and analytics routes will enforce ownership server-side. The public tracking route will use a website tracking ID, strict validation, and separate rate limits.