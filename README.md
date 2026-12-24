# PostPilot — LinkedIn Content Studio

A responsive React dashboard and Express backend for AI-assisted LinkedIn content creation, manual publishing, and 1–30 day automatic posting.

## Important behaviour
- **Manual posts are preview-first:** generate or edit the post, then explicitly click **Post now**.
- **Automatic plans are opt-in:** the user explicitly starts a 1–30 day plan. After that confirmation, the server generates and publishes one post per day at the selected local time without daily approval.
- Pause, resume, and stop controls are provided.
- Post records, publishing results, plans, and LinkedIn OAuth credentials are stored in SQLite.
- The scheduler checks due plans every minute. The backend must remain online continuously.

## Requirements
- Node.js 20.6+
- Google AI Studio Gemini API key
- LinkedIn Developer app with **Sign In with LinkedIn using OpenID Connect** and **Share on LinkedIn** products/scopes (`openid`, `profile`, `w_member_social`).

## Setup

### 1. Configure backend
```bash
cd backend
cp .env.example .env
```
Fill in:
- `ACCESS_KEY`: private password used to open the dashboard.
- `GEMINI_API_KEY`: Google AI Studio key.
- `LINKEDIN_CLIENT_ID` and `LINKEDIN_CLIENT_SECRET`.
- `LINKEDIN_REDIRECT_URI`: must exactly match the redirect URL configured in your LinkedIn Developer app. For local development use `http://localhost:3001/api/linkedin/callback`.
- `APP_URL`: frontend URL, normally `http://localhost:5173`.

Install and start:
```bash
npm install
npm start
```

### 2. Configure and run frontend (new terminal)
```bash
cd frontend
npm install
npm run dev
```
Open `http://localhost:5173` and sign in with the `ACCESS_KEY` value.

### 3. Connect LinkedIn
Open **Settings → Connect personal LinkedIn** and approve the requested permissions. The backend stores the access token and your LinkedIn member URN in its local SQLite database. Keep the database private and back it up securely.

### 4. Publish
- Manual: Create Post → enter topic → Generate with AI → edit preview → Post now.
- Automatic: Auto Schedule → enter topics → choose 1–30 days and local time → Start automation. The confirmation explicitly warns that posts will publish without daily review.

## Production deployment
- Host the frontend and backend over HTTPS.
- Set `APP_URL`, `LINKEDIN_REDIRECT_URI`, and environment variables to production values.
- Use a persistent disk for `DATABASE_PATH`; ephemeral hosting can lose the database and OAuth token.
- Run a single scheduler-enabled backend process, or add a distributed lock before scaling to multiple instances.
- Restrict access to the dashboard and protect the `.env` and SQLite database.
- LinkedIn access tokens expire; reconnect when required. LinkedIn API access, app review, product approval, scopes, and API version availability are controlled by LinkedIn and may vary by developer account.

## API overview
- `GET /api/health`
- `GET /api/dashboard`
- `GET /api/posts`
- `POST /api/generate` `{ "topic": "..." }`
- `POST /api/publish` `{ "topic": "...", "content": "..." }`
- `POST /api/schedule` `{ "topics": ["..."], "duration": 10, "postingTime": "09:00", "timezone": "Asia/Kolkata" }`
- `POST /api/plans/:id/pause|resume|stop`
- `GET /api/topics/suggest?seed=...`
- `GET /api/linkedin/status`
- `GET /api/linkedin/connect`

All protected API calls use `x-access-key`. OAuth callback is public and validates the one-time state value.

## Limitations / verification
This source package cannot contain your private Gemini or LinkedIn credentials. Live publishing cannot be verified until you configure your own keys, LinkedIn Developer app, redirect URL, permissions, and account. LinkedIn may require additional app review or approval. Automatic publishing requires the backend process and persistent storage to remain available.


## Fixes in this build
- Fixed API authentication route matching so `/api/health` and LinkedIn OAuth connect/callback routes are reachable without the workspace access-key header.
- Made the LinkedIn account status area clickable; it opens Settings.
- Added a working profile dropdown with Edit Profile and Sign out actions.
- Added browser-local profile editing (display name and workspace description).
- Dashboard data refreshes every 10 seconds while the browser tab is visible.
- Added keyboard focus styling and small-screen menu refinements.

Profile edits are stored in the current browser only. They do not change the LinkedIn profile itself.


## n8n one-click publishing (added in this package)

The **Pick a topic & Post now** button on Create Post selects one of the built-in developer topics, generates the post with Gemini on the backend, then sends it to your n8n webhook. n8n publishes it to LinkedIn and returns the result. The existing dashboard layout and other pages are retained.

### A. Import and configure n8n
1. In n8n, choose **Workflows → Import from File** and select `n8n/PostPilot-LinkedIn-Webhook-Workflow.json`.
2. Open the **Validate Post** Code node. Replace `REPLACE_WITH_YOUR_LINKEDIN_MEMBER_ID` with your LinkedIn member ID (the value after `urn:li:person:`). The complete value in the code must look like `urn:li:person:xxxxxxxx`.
3. Open **Publish to LinkedIn → Credential** and create an OAuth2 API credential for your LinkedIn Developer app:
   - Grant type: Authorization Code
   - Authorization URL: `https://www.linkedin.com/oauth/v2/authorization`
   - Access Token URL: `https://www.linkedin.com/oauth/v2/accessToken`
   - Client ID / Client Secret: from your LinkedIn Developer app
   - Scope: `openid profile w_member_social`
   - Auth URI query parameters: `response_type=code` (if the credential UI asks for it)
   - Use the OAuth Redirect URL shown by n8n in your LinkedIn app's **Authorized redirect URLs**.
4. Ensure your LinkedIn app has **Sign In with LinkedIn using OpenID Connect** and **Share on LinkedIn** products approved. Connect the credential, save, and test the workflow.
5. Activate the workflow. Copy its **Production URL** from the Webhook node (not the Test URL).

### B. Configure this app
In `backend/.env` add:
```env
N8N_WEBHOOK_URL=https://YOUR-N8N-HOST/webhook/postpilot-publish
GEMINI_API_KEY=your_google_ai_studio_key
ACCESS_KEY=your_private_dashboard_password
```
Keep `N8N_WEBHOOK_URL` as the Production URL copied from your active workflow. Restart the backend after changing `.env`.

### C. Run and use
Terminal 1:
```bash
cd backend
npm install
npm start
```
Terminal 2:
```bash
cd frontend
npm install
npm run dev
```
Open `http://localhost:5173`, sign in with `ACCESS_KEY`, go to **Create Post**, and click **Pick a topic & Post now**. That single button performs topic selection → Gemini generation → n8n webhook → LinkedIn publishing. The app refreshes the dashboard/history after the webhook confirms success.

### Important
- This package is integration-ready, not pre-authorized: your Gemini key, LinkedIn app approval/OAuth credential, member ID, and n8n Production webhook URL must be supplied by you. No package can publish to your LinkedIn account before those private credentials are connected.
- Test the workflow with a sample post before activating it. The button publishes publicly immediately; review the topic and account before using it for a real submission.
- If n8n reports success but the dashboard shows an error, check the n8n execution details and webhook response. Keep the backend and n8n available.
- The original **Generate with AI** and **Post now** preview-first flow remains available. Auto Schedule continues to use the backend's direct LinkedIn integration; the new one-click action uses n8n.
