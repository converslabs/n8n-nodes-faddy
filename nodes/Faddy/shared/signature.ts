// Faddy signs every webhook delivery: `Faddy-Signature: t=<unix seconds>,v1=<hex>`, where
// v1 = HMAC-SHA256(secret, "<t>.<raw body>") (services/api/src/webhooks/mod.rs). The trigger
// keeps the secret Faddy returned when it subscribed and checks each delivery with it.

import { createHmac, timingSafeEqual } from 'crypto';

/** Deliveries older than this (or this far in the future) are refused: a replayed request. */
export const TOLERANCE_SECONDS = 5 * 60;

export const sign = (secret: string, t: number, body: string): string => createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');

/** True when `header` is a valid signature of `rawBody` with `secret`, made within the tolerance. */
export const verifySignature = (secret: string, header: string | undefined, rawBody: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean => {
  if (!header) return false;
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    }),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !/^[0-9a-f]{64}$/.test(parts.v1 || '')) return false;
  if (Math.abs(nowSeconds - t) > TOLERANCE_SECONDS) return false;
  const want = Buffer.from(sign(secret, t, rawBody), 'hex');
  return timingSafeEqual(want, Buffer.from(parts.v1, 'hex'));
};
