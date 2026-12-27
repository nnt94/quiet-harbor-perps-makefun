// Quiet Harbor Perps supervisor: keeps node/bot.mjs alive for the whole
// seven-day race, restarting it after any silent death, with a pidfile
// guard so two supervisors (and therefore two bots) never run at once.
// Stops for good once the bot state file says done (deadline flatten),
// or after the deadline plus one hour. Bot output is inherited, so the
// caller redirects one combined log file.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';

const PID_FILE = process.env.BOT_PID_FILE || new URL('./supervisor.pid', import.meta.url).pathname;
const STATE_FILE = process.env.BOT_STATE_FILE || new URL('./bot-state.json', import.meta.url).pathname;
const STOP_AFTER_MS = Date.parse('2027-01-03T00:48:00Z');

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (existsSync(PID_FILE)) {
  const old = Number(readFileSync(PID_FILE, 'utf8').trim());
  if (old && old !== process.pid) {
    try {
      process.kill(old, 0);
      log('supervisor_already_running', { pid: old });
      process.exit(2);
    } catch { /* stale pidfile, take over */ }
  }
}
writeFileSync(PID_FILE, String(process.pid));
log('supervisor_start', { pid: process.pid, stateFile: STATE_FILE });

function botDone() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')).done === true; }
  catch { return false; }
}

let restarts = 0;
for (;;) {
  if (botDone()) { log('supervisor_stop_bot_done', { restarts }); break; }
  if (Date.now() > STOP_AFTER_MS) { log('supervisor_stop_past_deadline', { restarts }); break; }
  const child = spawn('node', [new URL('./bot.mjs', import.meta.url).pathname], {
    env: process.env, stdio: ['ignore', 'inherit', 'inherit'],
  });
  log('bot_spawned', { pid: child.pid, restarts });
  const code = await new Promise((resolve) => child.on('exit', (c, signal) => resolve({ c, signal })));
  log('bot_exited', { code: code.c, signal: code.signal, restarts });
  if (botDone()) { log('supervisor_stop_bot_done', { restarts }); break; }
  restarts += 1;
  const backoff = Math.min(30_000 * restarts, 5 * 60_000);
  log('bot_restart_scheduled', { restarts, backoffMs: backoff });
  await sleep(backoff);
}
try { unlinkSync(PID_FILE); } catch { /* already gone */ }
