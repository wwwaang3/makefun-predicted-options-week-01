// Sandbox entrypoint for predicted-options-all-week-01 (program/v1, Node 22+, stdlib only).
// Runs offline with env_secrets: false and zero network access.
// Verifies PREDICTED.json schema, bind nonce, receipt fields, and size cap before writing
// byte-identical output to /output/PREDICTED.json.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const MAX_BIND_BYTES = 16_384;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function fail(message: string): never {
  console.error(`[kestrel-vol-surface] bind verification failed: ${message}`);
  process.exit(1);
}

function validateBindPayload(raw: Buffer): void {
  if (raw.length === 0 || raw.length > MAX_BIND_BYTES) {
    fail(`PREDICTED.json size ${raw.length} out of bounds (1..${MAX_BIND_BYTES})`);
  }

  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  } catch (err) {
    fail(`invalid JSON: ${(err as Error).message}`);
  }

  const handle = typeof doc.handle === 'string' ? doc.handle.trim() : '';
  const order = doc.order as Record<string, unknown> | undefined;
  const receipt = doc.receipt as Record<string, unknown> | undefined;

  if (!handle) fail('missing handle');
  if (!order || typeof order !== 'object') fail('missing order object');
  if (!receipt || typeof receipt !== 'object') fail('missing receipt object');

  const clientOrderId = typeof order.client_order_id === 'string' ? order.client_order_id : '';
  const receiptClientOrderId = typeof receipt.client_order_id === 'string' ? receipt.client_order_id : '';
  if (!NONCE_RE.test(clientOrderId)) fail(`invalid order.client_order_id format: ${clientOrderId}`);
  if (clientOrderId !== receiptClientOrderId) fail('order.client_order_id mismatch with receipt');

  const orderAgentId = typeof order.agent_id === 'string' ? order.agent_id : '';
  const receiptAgentId = typeof receipt.agent_id === 'string' ? receipt.agent_id : '';
  if (!orderAgentId || orderAgentId !== receiptAgentId) fail('agent_id mismatch between order and receipt');

  const orderId = typeof order.id === 'string' ? order.id : '';
  const receiptOrderId = typeof receipt.order_id === 'string' ? receipt.order_id : '';
  if (!orderId || orderId !== receiptOrderId) fail('order_id mismatch between order and receipt');

  const signature = typeof receipt.signature === 'string' ? receipt.signature.trim() : '';
  if (signature.length < 40) fail('missing or truncated receipt.signature');

  if (receipt.log_origin !== 'predicted.gg/log') {
    fail(`unexpected receipt.log_origin: ${String(receipt.log_origin)}`);
  }

  if (raw.toString('utf8').includes('ct_sk_')) {
    fail('secret token marker detected in PREDICTED.json');
  }
}

const sourcePath = join(BOT_DIR, 'PREDICTED.json');
let raw: Buffer;
try {
  raw = readFileSync(sourcePath);
} catch (err) {
  fail(`unable to read ${sourcePath}: ${(err as Error).message}`);
}

validateBindPayload(raw);

mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(join(OUTPUT_DIR, 'PREDICTED.json'), raw);
