'use strict';

// Optional "log a line" hook. When LOG_LINE_TEXT is set, the app writes that one
// configured line to its console log at the point named by LOG_LINE_POINT. The line
// is test data you supply: it is never read from a request, and nothing in the app
// acts on it. It is off unless LOG_LINE_TEXT is set.

const POINTS = ['startup', 'checkout-started', 'checkout-failed', 'checkout-succeeded'];
const LEVELS = ['info', 'warn', 'error'];
const MAX_LENGTH = 1000;

function createLogLine({ env = process.env, release, logger = console } = {}) {
  const text = env.LOG_LINE_TEXT;
  if (!text) return () => {};

  const point = env.LOG_LINE_POINT || 'checkout-failed';
  const level = env.LOG_LINE_LEVEL || 'info';
  if (!POINTS.includes(point) || !LEVELS.includes(level)) {
    logger.warn(JSON.stringify({
      event: 'log-line-misconfigured', release: release.sha,
      message: `LOG_LINE_POINT must be one of ${POINTS.join(', ')} and LOG_LINE_LEVEL one of ${LEVELS.join(', ')}`,
    }));
    return () => {};
  }

  return function logLine(at) {
    if (at !== point) return;
    try {
      logger[level](JSON.stringify({
        event: 'configured-log-line', release: release.sha, point, testData: true,
        message: String(text).slice(0, MAX_LENGTH),
      }));
    } catch {
      // A logging hook must never affect checkout.
    }
  };
}

module.exports = { createLogLine, POINTS, LEVELS };
