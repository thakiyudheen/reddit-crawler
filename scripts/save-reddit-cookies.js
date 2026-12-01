require('dotenv').config();

const fs = require('fs');
const os = require('os');
const path = require('path');

const OUTPUT = path.join(__dirname, '..', '.session', 'reddit_cookies.json');

// Read cookies from the browser profile, not from an existing saved session.
// This avoids restoring stale cookies over the profile being exported.
process.env.REDDIT_SESSION_PATH = path.join(
  os.tmpdir(),
  `reddit-session-source-${process.pid}.json`
);

const { openRedditSession, closeRedditSession } = require('../reddit');

const KEEP = ['loid', 'csv', 'edgebucket'];

async function main() {
  const session = await openRedditSession({ headless: false });
  try {
    await session.page.goto('https://www.reddit.com/', {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
    const cookies = await session.page.cookies();
    const saved = cookies.filter(
      (cookie) =>
        cookie.domain.includes('reddit') && KEEP.includes(cookie.name)
    );

    if (saved.length === 0) {
      throw new Error(
        'No Reddit cookies found. Use a profile that already passes Reddit.'
      );
    }

    fs.mkdirSync(path.dirname(OUTPUT), { recursive: true });
    fs.writeFileSync(OUTPUT, JSON.stringify(saved, null, 2), { mode: 0o600 });
    console.log(
      `Saved ${saved.length} cookies (${saved
        .map((cookie) => cookie.name)
        .join(',')}) to ${OUTPUT}`
    );
  } finally {
    await closeRedditSession(session);
  }
}

main().catch((err) => {
  console.error('Could not save Reddit cookies:', err.message);
  process.exit(1);
});
