'use strict';

const LEVEL = process.env.LOG_LEVEL || 'info';
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const current = LEVELS[LEVEL] ?? 1;

const pad = s => String(s).padStart(2, '0');
const ts  = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())} ` +
         `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

const colors = { debug: '\x1b[36m', info: '\x1b[32m', warn: '\x1b[33m', error: '\x1b[31m', reset: '\x1b[0m' };

function log(level, tag, msg) {
  if (LEVELS[level] < current) return;
  const c = colors[level];
  console.log(`${colors.reset}[${ts()}] ${c}${level.toUpperCase().padEnd(5)}${colors.reset} [${tag}] ${msg}`);
}

module.exports = {
  debug: (tag, msg) => log('debug', tag, msg),
  info:  (tag, msg) => log('info',  tag, msg),
  warn:  (tag, msg) => log('warn',  tag, msg),
  error: (tag, msg) => log('error', tag, msg),
};
