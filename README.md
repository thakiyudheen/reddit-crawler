# HTTP Reddit Questions Crawler

This HTTP Cloud Function searches Reddit for every keyword in the `Input` tab of
an existing Google Sheet and writes the title and URL of each new post to the
`Log` tab through the existing Apps Script web app. It signs in to Reddit with
configured credentials and reuses saved cookies on later runs.

## What this function does

- Reads every keyword from the `Input` tab.
- Reads known URLs from the `Log` tab for deduplication.
- Opens one browser with Puppeteer and the stealth plugin, restores cookies from
  `.session/reddit_cookies.json` (or `REDDIT_SESSION_PATH`), then goes directly
  to `https://www.reddit.com/login/`. A valid cookie session redirects away from
  it; otherwise it signs in with `REDDIT_EMAIL` and `REDDIT_PASSWORD`. Cookies
  are saved after a successful sign-in. No persistent Chrome profile/user_data
  is used by default.
- Searches `https://www.reddit.com/search/?q=<keyword>&type=posts&t=month` for
  each keyword and scrolls until the page height stops changing (3 retries,
  1 second apart, 150 scroll maximum).
- Extracts `topic` (post title) and `url` (post title link) from Reddit's search
  result elements and skips posts older than a month.
- Skips URLs already in `Log`. Unless `DRY_RUN=true`, it posts the new rows to
  `Log` with keyword, topic, url and status `Pending`.
- Logs each scroll, keyword result and the final run summary.
- Closes the browser before sending the response.

## Request contract

### Method

`GET` or `POST`. Both run the same crawl. No query parameters or body are read.

### Headers

None required.

### Body

No request body is read.

### Success response

- Status: `200`
- Body:

```json
{
  "success": true,
  "message": "Ok",
  "totalKeywords": 2,
  "failedCount": 0,
  "failedRowNumbers": [],
  "dryRun": false,
  "results": [
    {
      "rowNumber": 2,
      "keyword": "spain eu blue card",
      "found": 42,
      "rows": 3,
      "errors": [],
      "status": "Posted"
    }
  ]
}
```

Keyword `status` values are `Posted`, `Dry run`, `No new posts`, `Post failed`
and `Failed`.

### Common error responses

- `500`: unexpected failure, returned as `{ "success": false }`. The cause is
  written to the log.

## Usage

1. Set `REDDIT_SHEET_WEBHOOK`, `REDDIT_EMAIL` and `REDDIT_PASSWORD`, and put the
   keywords in column A of the `Input` tab.
2. Run a local crawl with `npm run test:local`, or use `npm run export:csv` to
   write the found rows to `dry-run-reddit-rows.csv` without posting.
3. Send a `GET` or `POST` request to the deployed function to run the crawl and
   write the new rows to `Log`.

## Example

### Run a local crawl

```bash
npm run test:local
```

### Trigger a crawl over HTTP

```bash
curl https://europe-west1-global-mobility-services.cloudfunctions.net/prod-http-reddit-questions-crawler
```

## Environment variables

Use this baseline for local development:

```sh
NODE_ENV=production
LOGS_ENABLED=true
LOGS_LEVEL=debug
HEADLESS=false
DRY_RUN=true
REDDIT_SHEET_WEBHOOK=
REDDIT_EMAIL=
REDDIT_PASSWORD=
REDDIT_SESSION_PATH=
REDDIT_USER_DATA_DIR=
```

`HEADLESS=true` in production. `DRY_RUN=true` crawls without writing to the
sheet. `REDDIT_SHEET_WEBHOOK` is the Apps Script web app URL used for every GET
and POST. `REDDIT_EMAIL` and `REDDIT_PASSWORD` are used only to sign in.
`REDDIT_SESSION_PATH` overrides the local cookie file at
`.session/reddit_cookies.json`. `REDDIT_USER_DATA_DIR` is optional and empty by
default. If Reddit keeps treating the browser as automation, set it locally to
a path such as `./user_data` so Chrome reuses a persistent profile. That path is
gitignored and is not used in production.

The first run signs in and saves cookies to `.session/reddit_cookies.json`.
Later runs reuse that file. If Reddit redirects to the login page again, the
crawler signs in automatically and returns to the search URL. An expired session
plus missing or wrong credentials raises `RedditAuthError` and stops the run.
Use `HEADLESS=false` locally to complete any two-factor or CAPTCHA prompt in the
browser window.

To check only the login flow without crawling or writing to the sheet, set the
credentials in `.env` and run:

```sh
npm run auth:check
```

It signs in, saves the cookies, opens the Reddit home page and closes the
browser.

## Deployment

This function is deployed as **Cloud Functions Gen2** in `europe-west1` with:

- `entry-point`: `main`
- `runtime`: `nodejs24`
- `memory`: `2GiB`
- `timeout`: `3600s`
- `trigger`: HTTP (`--allow-unauthenticated`)
- service account: `cloud-functions@<project>.iam.gserviceaccount.com`

### Deploy to dev

Not configured. Dev and feature-branch functions would write to the same sheet
with the same settings, so only production is deployed.

### Deploy to prod

```sh
npm run deploy:prod
```

The deployment script (`_deployment/deploy.sh`) sets `NODE_ENV`, `LOGS_ENABLED`,
`LOGS_LEVEL`, `HEADLESS=true`, `DRY_RUN=false`, `REDDIT_SHEET_WEBHOOK`,
`REDDIT_SESSION_PATH=/tmp/reddit_cookies.json`, and `REDDIT_EMAIL` for
production. `REDDIT_PASSWORD` is bound from the Secret Manager secret of the
same name (`REDDIT_PASSWORD=REDDIT_PASSWORD:1`), so create that secret before
deploying. Change the email in the script if the Reddit account differs from
the configured value.

### Render (Express API)

`server.js` exposes the same crawler over HTTP:

- `GET /health`
- `GET` or `POST /api/crawl-reddit`

Use `.env.render.example` as the environment-variable template. Set
`HEADLESS=true`, `REDDIT_USER_DATA_DIR=/tmp/reddit-user-data`, and either:

- create a Render Secret File named `reddit_cookies.json` (mounted at
  `/etc/secrets/reddit_cookies.json`) and point `REDDIT_SESSION_PATH` at it, or
- set `REDDIT_COOKIES_JSON` to the one-line cookie JSON and use
  `REDDIT_SESSION_PATH=/tmp/reddit_cookies.json`.

Render Web Service settings:

```text
Build Command: npm install
Start Command: npm start
Health Check Path: /health
```

Long crawls can exceed a web request timeout. Use a Render Cron Job with
`node local.js` for scheduled runs if that happens.

## Notes

- The function is publicly invokable (`--allow-unauthenticated`). Anyone who
  knows the URL can start a crawl that writes to the sheet.
- Logging uses the local `logger.js` helper with no `console.*` calls.
- Posts are collected from the search results only. Individual Reddit post
  pages are not opened.
