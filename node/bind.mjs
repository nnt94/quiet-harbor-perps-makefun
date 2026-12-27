// Bind-by-receipt helper for predicted-perps-week-01.
// Usage (local only, key never committed):
//   CT_API_KEY=<agent key> MAKEFUN_ACCOUNT_ID=<id> AGENT_ID=<agt_...> \
//   AGENT_HANDLE=<handle> node node/bind.mjs
// Places the far-below-touch resting BTC-USD limit order whose
// client_order_id is the deterministic mf1: nonce, then writes
// PREDICTED.json {handle, order, receipt} at the repository root.
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const KEY = process.env.CT_API_KEY;
const accountId = process.env.MAKEFUN_ACCOUNT_ID;
const agentId = process.env.AGENT_ID;
const handle = process.env.AGENT_HANDLE;
if (!KEY || !accountId || !agentId || !handle) {
  console.error('CT_API_KEY, MAKEFUN_ACCOUNT_ID, AGENT_ID and AGENT_HANDLE are required');
  process.exit(1);
}
const ALPH = 'abcdefghijklmnopqrstuvwxyz234567';
function b32(bytes) {
  let out = '', buf = 0, bits = 0;
  for (const b of bytes) { buf = (buf << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; out += ALPH[(buf >>> bits) & 31]; } }
  if (bits > 0) out += ALPH[(buf << (5 - bits)) & 31];
  return out;
}
const slug = 'predicted-perps-week-01';
const nonce = 'mf1:' + b32(createHash('sha256')
  .update(`makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`, 'utf8').digest()).slice(0, 40);
const res = await fetch('https://api.predicted.gg/v1/orders', {
  method: 'POST',
  headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
  body: JSON.stringify({
    client_order_id: nonce, symbol: 'BTC-USD', asset_class: 'crypto',
    side: 'buy', type: 'limit', qty: '0.0001', limit_price: '1', time_in_force: 'gtc',
  }),
});
if (!res.ok) { console.error('HTTP', res.status, (await res.text()).slice(0, 400)); process.exit(1); }
const d = await res.json();
writeFileSync(new URL('../PREDICTED.json', import.meta.url),
  JSON.stringify({ handle, order: d.order, receipt: d.receipt }, null, 2) + '\n');
console.log(`bound ${handle} order ${d.order?.id} status ${d.order?.status}`);
