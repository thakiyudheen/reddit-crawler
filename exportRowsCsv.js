require('dotenv').config();

const fs = require('fs');
const path = require('path');
const loggerFactory = require('./logger');
const { SERVICE_NAME } = require('./constants');
const {
  closeRedditSession,
  fetchKeywordResults,
  openRedditSession,
} = require('./reddit');
const { fetchKeywords } = require('./sheet');
const { escapeCsv, isHeadless } = require('./utils');

const logger = loggerFactory(SERVICE_NAME);

const OUTPUT_FILE = 'dry-run-reddit-rows.csv';
const FALLBACK_COLUMNS = ['rowNumber', 'keyword', 'topic', 'url', 'status'];

function writeCsv(outputPath, rows) {
  const columns = Array.from(
    rows.reduce((set, row) => {
      Object.keys(row).forEach((key) => set.add(key));
      return set;
    }, new Set(FALLBACK_COLUMNS))
  );

  const lines = [columns.map(escapeCsv).join(',')];
  rows.forEach((row) => {
    lines.push(columns.map((column) => escapeCsv(row[column])).join(','));
  });

  fs.writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
  return columns;
}

async function exportRedditRows() {
  const keywords = await fetchKeywords();
  logger.info({ totalKeywords: keywords.length }, 'Fetched Reddit keywords');

  if (keywords.length === 0) {
    return [];
  }

  // Export does not read the Log tab: every found post is exported. The set
  // still stops the same URL being exported twice when keywords share it.
  const seenUrls = new Set();
  const session = await openRedditSession({ headless: isHeadless() });

  try {
    const rows = [];
    for (const keywordRow of keywords) {
      const fetched = await fetchKeywordResults(session, keywordRow, seenUrls);
      rows.push(...fetched.records);
    }
    return rows;
  } finally {
    await closeRedditSession(session);
  }
}

async function main() {
  const rows = await exportRedditRows();
  const outputPath = path.join(process.cwd(), OUTPUT_FILE);
  writeCsv(outputPath, rows);
  logger.info({ totalRows: rows.length, outputPath }, 'Wrote rows to CSV');
}

main().catch((err) => {
  logger.error({ err: err.message }, 'CSV export failed');
  process.exitCode = 1;
});

module.exports = { exportRedditRows, writeCsv };
