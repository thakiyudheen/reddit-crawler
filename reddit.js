const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');

puppeteer.use(StealthPlugin());
const loggerFactory = require('./logger');
const {
  REDDIT_HOME_URL,
  REDDIT_LOGIN_URL,
  SEARCH_URL,
  SERVICE_NAME,
} = require('./constants');
const {
  fetchExistingUrls,
  fetchKeywords,
  postCrawlResults,
} = require('./sheet');
const { isDryRun, isHeadless, requestJitter, sleep } = require('./utils');

const logger = loggerFactory(SERVICE_NAME);


const RESULT_SELECTOR =
  '[data-testid="sdui-post-unit"], [data-testid="search-post-with-content-preview"]';
const POST_SELECTOR =
  '[data-testid="search-post-with-content-preview"], [data-testid="search-post-unit"]';
const TITLE_SELECTOR = 'a[data-testid="post-title-text"]';
// Headless crawls use a fixed viewport because the Reddit search layout depends on it
const DEFAULT_VIEWPORT = { width: 1920, height: 1080 };
// Reddit renders its login form with faceplate-text-input web components. The
// actual <input> lives in each component's shadow root, so query the host first
// and then pierce into it. The plain input selectors remain as a fallback.
const USERNAME_HOST_SELECTOR =
  'faceplate-text-input#login-username, faceplate-text-input[name="username"]';
const PASSWORD_HOST_SELECTOR =
  'faceplate-text-input#login-password, faceplate-text-input[name="password"]';
const USERNAME_HOST_INPUT_SELECTOR = 'input:not([type="hidden"])';
const PASSWORD_HOST_INPUT_SELECTOR =
  'input[type="password"], input:not([type="hidden"])';
const USERNAME_DIRECT_SELECTOR =
  'input[name="username"], input[id="username"], input[autocomplete="username"]';
const PASSWORD_DIRECT_SELECTOR =
  'input[type="password"], input[name="password"]';
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
const SESSION_FILE_PATH =
  process.env.REDDIT_SESSION_PATH ||
  path.join(__dirname, '.session', 'reddit_cookies.json');
// Optional, local-only Chrome profile. Disabled by default so production uses
// the same cookies-only method as the Quora crawler. Set REDDIT_USER_DATA_DIR
// (for example ./user_data) if Reddit keeps flagging the browser as automation.
const USER_DATA_DIR = String(
  process.env.REDDIT_USER_DATA_DIR ||
  (fs.existsSync(path.join(__dirname, 'user_data')) ? './user_data' : '')
).trim();
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// Hosted platforms (for example Render) start with a fresh, read-only image and
// cannot keep user_data. REDDIT_COOKIES_JSON lets the saved browser cookies be
// supplied as a secret and written to REDDIT_SESSION_PATH before launch.
if (process.env.REDDIT_COOKIES_JSON) {
  try {
    const cookies = JSON.parse(process.env.REDDIT_COOKIES_JSON);
    if (Array.isArray(cookies) && cookies.length > 0) {
      fs.mkdirSync(path.dirname(SESSION_FILE_PATH), { recursive: true });
      fs.writeFileSync(
        SESSION_FILE_PATH,
        JSON.stringify(cookies, null, 2),
        { mode: 0o600 }
      );
      logger.info(
        { count: cookies.length, path: SESSION_FILE_PATH },
        'Wrote Reddit session cookies from REDDIT_COOKIES_JSON'
      );
    } else {
      logger.warn('REDDIT_COOKIES_JSON is not a non-empty array');
    }
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Could not write Reddit session cookies from REDDIT_COOKIES_JSON'
    );
  }
}

// Thrown when Reddit sends the browser to its login page, so the saved session
// expired and the run must stop instead of silently collecting no posts.
class RedditAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RedditAuthError';
  }
}

// ==========================================
// Session and authentication
// ==========================================

/** Restores cookies saved by a previous run. Returns true when restored. */
async function restoreSession(page) {
  if (!fs.existsSync(SESSION_FILE_PATH)) {
    return false;
  }

  try {
    const cookies = JSON.parse(fs.readFileSync(SESSION_FILE_PATH, 'utf8'));
    if (!Array.isArray(cookies) || cookies.length === 0) {
      return false;
    }
    await page.setCookie(...cookies);
    logger.info(
      { count: cookies.length, source: SESSION_FILE_PATH },
      'Restored Reddit session cookies'
    );
    return true;
  } catch (err) {
    logger.warn(
      { err: err.message, path: SESSION_FILE_PATH },
      'Could not read Reddit session file'
    );
    return false;
  }
}

/** Saves the session cookies after a successful sign-in. */
async function saveSession(page) {
  try {
    const cookies = await page.cookies();
    if (cookies.length === 0) return;
    fs.mkdirSync(path.dirname(SESSION_FILE_PATH), { recursive: true });
    fs.writeFileSync(
      SESSION_FILE_PATH,
      JSON.stringify(cookies, null, 2),
      'utf8'
    );
    logger.info({ count: cookies.length }, 'Saved Reddit session cookies');
  } catch (err) {
    logger.warn({ err: err.message }, 'Could not save Reddit session cookies');
  }
}

/**
 * Finds an <input> in the light DOM or inside a shadow root. Reddit's login
 * fields are faceplate-text-input components, so the real input is not a direct
 * child of document.
 */
async function findEditableInput(
  page,
  hostSelector,
  hostInputSelector,
  directInputSelector
) {
  const handle = await page.evaluateHandle(
    (hosts, nestedInputs, directInputs) => {
      const find = (root) => {
        for (const host of root.querySelectorAll(hosts)) {
          if (!host.shadowRoot) continue;
          const input = host.shadowRoot.querySelector(nestedInputs);
          if (input) return input;
        }

        const direct = root.querySelector(directInputs);
        if (direct) return direct;

        for (const node of root.querySelectorAll('*')) {
          if (node.shadowRoot) {
            const nested = find(node.shadowRoot);
            if (nested) return nested;
          }
        }
        return null;
      };
      return find(document);
    },
    hostSelector,
    hostInputSelector,
    directInputSelector
  );

  const element = handle.asElement();
  if (!element) {
    await handle.dispose();
    return null;
  }
  return element;
}

async function isHandleVisible(handle) {
  try {
    return await handle.evaluate((element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        rect.width > 0 &&
        rect.height > 0
      );
    });
  } catch {
    return false;
  }
}

async function isVisibleInput(
  page,
  hostSelector,
  hostInputSelector,
  directInputSelector
) {
  const handle = await findEditableInput(
    page,
    hostSelector,
    hostInputSelector,
    directInputSelector
  );
  if (!handle) return false;
  try {
    return await isHandleVisible(handle);
  } finally {
    await handle.dispose();
  }
}

/**
 * Waits for a field that is actually rendered. Reddit keeps the password input
 * in the DOM with an "oidc-hide" class before the username step, so merely
 * finding the input is not enough.
 */
async function waitForVisibleEditableInput(
  page,
  hostSelector,
  hostInputSelector,
  directInputSelector,
  timeout
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const handle = await findEditableInput(
      page,
      hostSelector,
      hostInputSelector,
      directInputSelector
    );
    if (handle) {
      if (await isHandleVisible(handle)) return handle;
      await handle.dispose();
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for a visible ${hostSelector}`);
}

/** Checks for a visible login form; hidden modals do not count. */
async function hasVisibleLoginForm(page) {
  const usernameVisible = await isVisibleInput(
    page,
    USERNAME_HOST_SELECTOR,
    USERNAME_HOST_INPUT_SELECTOR,
    USERNAME_DIRECT_SELECTOR
  );
  const passwordVisible = await isVisibleInput(
    page,
    PASSWORD_HOST_SELECTOR,
    PASSWORD_HOST_INPUT_SELECTOR,
    PASSWORD_DIRECT_SELECTOR
  );
  return usernameVisible || passwordVisible;
}

async function isLoginPage(page) {
  const url = page.url();
  if (url.includes('/login') || url.includes('/auth/login')) {
    return true;
  }

  const title = await page.title().catch(() => '');
  if (/just a moment|access denied/i.test(title)) {
    return true;
  }

  return hasVisibleLoginForm(page);
}

async function typeInto(
  page,
  hostSelector,
  hostInputSelector,
  directInputSelector,
  value,
  timeout,
  label
) {
  const handle = await waitForVisibleEditableInput(
    page,
    hostSelector,
    hostInputSelector,
    directInputSelector,
    timeout
  );
  try {
    // Small pauses make the fill look less like a single scripted action.
    await sleep(300 + Math.random() * 400);
    await handle.click({ clickCount: 3 });
    await handle.type(value, { delay: 40 + Math.random() * 40 });
    // faceplate-text-input commits its value on blur; Tab triggers that.
    await handle.press('Tab');
    await sleep(300 + Math.random() * 400);
    const chars = await handle
      .evaluate((element) => String(element.value || '').length)
      .catch(() => 0);
    logger.info({ field: label, chars }, 'Filled Reddit login field');
  } finally {
    await handle.dispose();
  }
}

/**
 * Finds the real submit button, including buttons rendered inside a
 * faceplate/other component's shadow root. SSO buttons are skipped so we do not
 * click "Continue with Google" or "Continue with Phone Number" by mistake.
 */
async function findSubmitButton(page) {
  const handle = await page.evaluateHandle(() => {
    let best = null;
    let bestScore = 0;

    const visible = (element) => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        rect.width > 0 &&
        rect.height > 0
      );
    };

    const visit = (root) => {
      const candidates = root.querySelectorAll(
        'button, input[type="submit"], a[role="button"], [role="button"], faceplate-button'
      );

      for (const element of candidates) {
        if (
          element.disabled ||
          element.getAttribute('aria-disabled') === 'true' ||
          !visible(element)
        ) {
          continue;
        }

        const type = String(
          element.type || element.getAttribute('type') || ''
        ).toLowerCase();
        const text = (
          element.textContent ||
          element.value ||
          element.getAttribute('aria-label') ||
          ''
        ).trim();

        if (/continue with|sign in with|one-time link|phone number/i.test(text)) {
          continue;
        }

        let score = 0;
        if (type === 'submit' || /^(log\s*in|sign\s*in|submit)$/i.test(text)) {
          score = 2;
        } else if (/^continue$/i.test(text)) {
          score = 1;
        }

        if (score > bestScore) {
          best = element;
          bestScore = score;
        }
      }

      for (const node of root.querySelectorAll('*')) {
        if (node.shadowRoot) visit(node.shadowRoot);
      }
    };

    visit(document);
    return best;
  });

  const element = handle.asElement();
  if (!element) {
    await handle.dispose();
    return null;
  }
  return element;
}

async function clickSubmit(page) {
  const submit = await findSubmitButton(page);
  if (!submit) return false;

  const label = await submit
    .evaluate(
      (element) =>
        (
          element.textContent ||
          element.value ||
          element.getAttribute('aria-label') ||
          ''
        ).trim()
    )
    .catch(() => '');
  logger.info({ label }, 'Clicking Reddit login submit button');

  await sleep(600 + Math.random() * 800);
  try {
    await submit.click();
  } catch (err) {
    logger.warn({ err: err.message }, 'Could not click the Reddit login button');
    return false;
  } finally {
    await submit.dispose();
  }

  await sleep(1500);
  return true;
}

/**
 * Fills and submits the Reddit login form using REDDIT_EMAIL and
 * REDDIT_PASSWORD.
 */
async function autoFillLogin(page) {
  const email = String(process.env.REDDIT_EMAIL || '').trim();
  const password = process.env.REDDIT_PASSWORD || '';
  if (!email || !password) {
    logger.warn(
      'REDDIT_EMAIL or REDDIT_PASSWORD is not set, cannot auto-fill the Reddit login'
    );
    return;
  }

  logger.info(
    { url: page.url(), emailChars: email.length, passwordChars: password.length },
    'Auto-filling Reddit login'
  );

  try {
    if (!page.url().includes('/login')) {
      await page.goto(REDDIT_LOGIN_URL, {
        waitUntil: 'networkidle2',
        timeout: 60000,
      });
    }

    await typeInto(
      page,
      USERNAME_HOST_SELECTOR,
      USERNAME_HOST_INPUT_SELECTOR,
      USERNAME_DIRECT_SELECTOR,
      email,
      15000,
      'username'
    );

    const passwordWasVisible = await isVisibleInput(
      page,
      PASSWORD_HOST_SELECTOR,
      PASSWORD_HOST_INPUT_SELECTOR,
      PASSWORD_DIRECT_SELECTOR
    );
    logger.info({ passwordWasVisible }, 'Checked Reddit password field');

    if (!passwordWasVisible) {
      // First step: submit the username and wait for the password field to be
      // rendered and visible. The field exists in the DOM earlier but is hidden.
      if (!(await clickSubmit(page))) {
        await page.keyboard.press('Enter');
      }
      await typeInto(
        page,
        PASSWORD_HOST_SELECTOR,
        PASSWORD_HOST_INPUT_SELECTOR,
        PASSWORD_DIRECT_SELECTOR,
        password,
        45000,
        'password'
      );
    } else {
      await typeInto(
        page,
        PASSWORD_HOST_SELECTOR,
        PASSWORD_HOST_INPUT_SELECTOR,
        PASSWORD_DIRECT_SELECTOR,
        password,
        15000,
        'password'
      );
    }

    if (!(await clickSubmit(page))) {
      await page.keyboard.press('Enter');
    }
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Could not auto-fill the Reddit login form'
    );
  }
}

async function gotoAfterLogin(page, targetUrl) {
  const url = targetUrl || REDDIT_HOME_URL;
  if (page.url() === url) return;

  try {
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 30000 });
    logger.info({ url }, 'Navigated back to the target URL after login');
  } catch (err) {
    logger.warn({ err: err.message, url }, 'Could not navigate after login');
  }
}

async function ensureAuthenticated(page, targetUrl = REDDIT_HOME_URL) {
  // Always start at /login. A valid cookie session redirects away from it, so
  // this works for both a fresh login and a restored session.
  await sleep(requestJitter());
  try {
    await page.goto(REDDIT_LOGIN_URL, {
      waitUntil: 'networkidle2',
      timeout: 30000,
    });
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Initial Reddit login navigation failed, checking login state anyway'
    );
  }

  if (!(await isLoginPage(page))) {
    logger.info('Reddit session is active');
    await saveSession(page);
    await gotoAfterLogin(page, targetUrl);
    return;
  }

  logger.info('Reddit login page detected, signing in');
  await autoFillLogin(page);

  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!(await isLoginPage(page))) {
      logger.info('Signed in to Reddit');
      await saveSession(page);
      // Reddit leaves the browser on /login after the form submit. Go back to
      // the URL the crawler actually needs before continuing.
      await gotoAfterLogin(page, targetUrl);
      return;
    }
    await sleep(2000);
  }

  throw new RedditAuthError(
    `Reddit login unsuccessful, still on ${page.url()}. Check REDDIT_EMAIL and REDDIT_PASSWORD`
  );
}

/**
 * Opens a browser, restores the session and signs in. Call closeRedditSession
 * when done. Cookies are the default, same as the Quora crawler. An optional
 * REDDIT_USER_DATA_DIR can be enabled locally if Reddit keeps flagging the
 * browser; that directory is ignored by git and is not part of deployment.
 */
async function openRedditSession({ headless = false } = {}) {
  logger.info(
    { headless, userDataDir: USER_DATA_DIR || null },
    'Launching Puppeteer for Reddit'
  );
  // A visible browser uses the real window size like a normal Chrome window.
  // Forcing a 1920x1080 viewport on it is what clipped and zoomed the page.
  const launchOptions = {
    headless,
    defaultViewport: headless ? DEFAULT_VIEWPORT : null,
    // timeout: 60000,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--disable-blink-features=AutomationControlled',
      ...(headless ? [] : ['--start-maximized']),
    ],
    userDataDir: './user_data'
  };
  if (USER_DATA_DIR) {
    launchOptions.userDataDir = USER_DATA_DIR;
  }

  const browser = await puppeteer.launch(launchOptions);

  try {
    const page = await browser.newPage();
    await page.setUserAgent(USER_AGENT);
    await restoreSession(page);
    // Directly return the session without going to /login upfront.
    // Navigation to the destination page happens directly; if Reddit redirects
    // to login, authentication is handled lazily on-demand.
    return { browser, page };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

async function closeRedditSession({ browser }) {
  await browser.close();
}

// ==========================================
// Crawling
// ==========================================

/**
 * Searches Reddit for one keyword and returns every post from the past month.
 */
async function searchRedditForPosts(page, keyword) {
  logger.info({ keyword }, 'Searching Reddit');

  const searchUrl = `${SEARCH_URL}${encodeURIComponent(
    keyword
  )}&type=posts&t=month`;
  await page.goto(searchUrl, { waitUntil: 'networkidle2' });

  // Same as the working crawler: no automatic login attempts during search.
  if (await isLoginPage(page)) {
    throw new RedditAuthError('Reddit sent the search to its login page; sign in with HEADLESS=false first');
  }

  try {
    await page.waitForSelector(RESULT_SELECTOR, { timeout: 10000 });
  } catch (err) {
    logger.warn(
      {
        keyword,
        err: err.message,
        url: page.url(),
        title: await page.title().catch(() => ''),
        bodyText: await page
          .evaluate(() => document.body?.innerText?.slice(0, 300) || '')
          .catch(() => ''),
      },
      'No Reddit results found or CAPTCHA blocked'
    );
    return [];
  }

  let lastHeight = await page.evaluate(() => document.body.scrollHeight);
  let pageHeight = lastHeight;
  let retries = 0;
  let scrolls = 0;
  const absoluteMaxScrolls = 150; // Safety net so it doesn't run forever if it glitches

  while (true) {
    pageHeight = await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      return document.body.scrollHeight;
    });
    scrolls++;
    logger.info(
      { keyword, scrolls, retries, pageHeight },
      'Scrolled Reddit search results'
    );

    if (pageHeight === lastHeight) {
      retries++;
      // If height hasn't changed for 3 seconds (3 retries), we are at the bottom
      if (retries >= 3 || scrolls >= absoluteMaxScrolls) {
        break;
      }
    } else {
      // New content loaded, reset retries
      retries = 0;
      lastHeight = pageHeight;
      if (scrolls >= absoluteMaxScrolls) {
        break;
      }
    }

    await sleep(1000); // Check and scroll every 1 second
  }

  const posts = await page.evaluate(
    (postSelector, titleSelector, currentKeyword) => {
      const results = [];
      const postElements = document.querySelectorAll(postSelector);

      postElements.forEach((el) => {
        const titleEl = el.querySelector(titleSelector);
        const title = titleEl ? titleEl.innerText.trim() : null;
        const url = titleEl ? titleEl.href : null;

        const timeEl = el.querySelector('time');
        // Get the inner text (e.g. "23d ago") instead of the ISO date
        const postedAt = timeEl ? timeEl.innerText.trim() : null;

        if (title) {
          // Double check that we don't accidentally grab a post older than a
          // month (e.g. "2 mo ago", "1 yr ago") if Reddit's t=month filter glitches
          const isOlderThanMonth =
            postedAt &&
            (postedAt.includes('mo ago') || postedAt.includes('yr ago'));

          if (!isOlderThanMonth) {
            results.push({
              keyword: currentKeyword,
              topic: title, // Map to topic for the Google Sheet
              url,
              status: 'Pending',
            });
          }
        }
      });
      return results;
    },
    POST_SELECTOR,
    TITLE_SELECTOR,
    keyword
  );

  logger.info({ keyword, found: posts.length }, 'Extracted Reddit posts');
  return posts;
}

/**
 * Searches one keyword and returns every post that is not already in Log,
 * as topic and url only. No post pages are opened.
 */
async function fetchKeywordResults(session, keywordRow, existingUrls) {
  const { rowNumber, keyword } = keywordRow;
  const errors = [];
  logger.info({ rowNumber, keyword }, 'Crawling keyword');

  try {
    const found = await searchRedditForPosts(session.page, keyword);
    const fresh = found.filter((post) => !existingUrls.has(post.url));
    logger.info(
      {
        rowNumber,
        keyword,
        found: found.length,
        alreadyInLog: found.length - fresh.length,
        newPosts: fresh.length,
      },
      'Keyword search summary'
    );

    if (fresh.length === 0) {
      logger.warn(
        { rowNumber, keyword, found: found.length },
        'No new posts for keyword'
      );
      return {
        rowNumber,
        keyword,
        status: 'No new posts',
        found: found.length,
        errors,
        records: [],
      };
    }

    const records = fresh.map((post) => {
      existingUrls.add(post.url);
      return {
        rowNumber,
        keyword,
        topic: post.topic,
        url: post.url,
        status: post.status || 'Pending',
      };
    });

    return { rowNumber, keyword, found: found.length, errors, records };
  } catch (err) {
    logger.error({ rowNumber, keyword, err: err.message }, 'Keyword failed');
    return {
      rowNumber,
      keyword,
      status: 'Failed',
      found: 0,
      errors: [...errors, err.message],
      records: [],
    };
  }
}

/**
 * Opens one browser, crawls every keyword and closes the browser before
 * returning. The response is sent by the caller only after this helper has
 * released Chrome.
 */
async function fetchCrawlResults({ keywords, existingUrls, dryRun }) {
  const session = await openRedditSession({ headless: isHeadless() });
  try {
    const results = [];

    for (const keywordRow of keywords) {
      let result;
      try {
        const fetched = await fetchKeywordResults(
          session,
          keywordRow,
          existingUrls
        );
        const base = {
          rowNumber: fetched.rowNumber,
          keyword: fetched.keyword,
          found: fetched.found,
          rows: fetched.records.length,
          errors: fetched.errors,
        };

        if (fetched.records.length === 0) {
          result = { ...base, status: fetched.status || 'No new posts' };
        } else if (dryRun) {
          logger.info(
            { rowNumber: fetched.rowNumber, rows: fetched.records.length },
            'Dry run enabled, rows not sent'
          );
          result = { ...base, status: 'Dry run' };
        } else {
          try {
            const posted = await postCrawlResults(fetched.records);
            result = { ...base, status: 'Posted', posted };
          } catch (err) {
            logger.error(
              { rowNumber: fetched.rowNumber, err: err.message },
              'Post failed for keyword'
            );
            result = { ...base, status: 'Post failed', error: err.message };
          }
        }
      } catch (err) {
        result = {
          rowNumber: keywordRow.rowNumber,
          keyword: keywordRow.keyword,
          status: 'Failed',
          found: 0,
          rows: 0,
          error: err.message,
        };
      }

      logger.info(
        {
          rowNumber: result.rowNumber,
          keyword: result.keyword,
          status: result.status,
          rows: result.rows,
        },
        'Keyword result'
      );
      results.push(result);
      await sleep(requestJitter());
    }

    return results;
  } finally {
    await closeRedditSession(session);
  }
}

/**
 * Crawls all keywords from the Input tab and writes the new posts back to the
 * existing Google Sheet.
 */
async function run(res) {
  const dryRun = isDryRun();
  const keywords = await fetchKeywords();
  logger.info({ totalKeywords: keywords.length }, 'Fetched Reddit keywords');

  if (keywords.length === 0) {
    logger.info('No keywords in "Input"');
    return res.status(200).send({
      success: true,
      message: 'Ok',
      totalKeywords: 0,
      failedCount: 0,
      failedRowNumbers: [],
      results: [],
      dryRun,
    });
  }

  const existingUrls = new Set(await fetchExistingUrls());
  logger.info(
    { keywords: keywords.length, knownUrls: existingUrls.size },
    'Starting Reddit crawl'
  );

  const results = await fetchCrawlResults({ keywords, existingUrls, dryRun });
  const failedResults = results.filter((result) =>
    ['Post failed', 'Failed'].includes(result.status)
  );
  const failedRowNumbers = failedResults.map((result) => result.rowNumber);
  const success = failedResults.length === 0;
  const summary = {
    success,
    totalKeywords: keywords.length,
    failedCount: failedResults.length,
    failedRowNumbers,
    dryRun,
  };
  if (success) {
    logger.info(summary, 'Reddit crawl completed successfully');
  } else {
    logger.error(summary, 'Reddit crawl finished with failures');
  }

  return res.status(200).send({ ...summary, message: 'Ok', results });
}

module.exports = {
  closeRedditSession,
  ensureAuthenticated,
  fetchKeywordResults,
  openRedditSession,
  run,
};
