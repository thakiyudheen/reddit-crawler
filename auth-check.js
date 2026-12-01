require('dotenv').config();

const loggerFactory = require('./logger');
const { REDDIT_HOME_URL, SERVICE_NAME } = require('./constants');
const {
  closeRedditSession,
  ensureAuthenticated,
  openRedditSession,
} = require('./reddit');

const logger = loggerFactory(SERVICE_NAME);

async function main() {
  const headless = process.env.HEADLESS === 'true';
  const session = await openRedditSession({ headless });

  try {
    await ensureAuthenticated(session.page, REDDIT_HOME_URL);
    const url = session.page.url();
    const title = await session.page.title();
    logger.info({ url, title }, 'Reddit auth check succeeded');

    if (url !== REDDIT_HOME_URL) {
      await session.page.goto(REDDIT_HOME_URL, {
        waitUntil: 'networkidle2',
        timeout: 30000,
      });
      logger.info(
        { url: session.page.url() },
        'Navigated to Reddit home after auth check'
      );
    }
  } finally {
    await closeRedditSession(session);
  }
}

main()
  .then(() => logger.info('Auth check complete'))
  .catch((err) => {
    logger.error({ err: err.message }, 'Auth check failed');
    process.exitCode = 1;
  });
