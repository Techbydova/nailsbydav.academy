const crypto = require('node:crypto');

function toDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isSubscriptionActive(student = {}) {
  const status = String(student.subscriptionStatus || '').toUpperCase();
  const expiresAt = toDate(student.subscriptionEndsAt);
  if (student.subscriptionEndsAt) return Boolean(expiresAt && expiresAt.getTime() > Date.now());

  return status === 'ACTIVE';
}

function hasPaidForAccess(student = {}) {
  if (String(student.paymentProvider || '').toLowerCase() === 'paddle' && !student.paddlePaymentConfirmed) return false;
  if (student.subscriptionEndsAt) return isSubscriptionActive(student);
  if (String(student.paymentStatus || '').toUpperCase() === 'COMPLETE') return true;
  return isSubscriptionActive(student);
}

const PADDLE_SANDBOX_PRICE_IDS = {
  beginner: {
    monthly: 'pri_01m9t6zdw6e32pabt3nwv3snqj',
    annual: 'pri_01m9t70s2fd1f2t1xxn56ff70d',
  },
  advanced: {
    monthly: 'pri_01m9t73adqyy1kfpw4s73wzt04',
    annual: 'pri_01m9t74s1qm8d2c18qhtmkxg46',
  },
  masterclass: {
    monthly: 'pri_01m9t780kpxh6cqvr3c6jbcdvb',
    annual: 'pri_01m9t79s462kg5yh9zjjh6edxj',
  },
};

function getPaddlePriceId(courseId, billingCycle, environment = process.env.PADDLE_ENVIRONMENT || 'sandbox', overrides = process.env) {
  if (!['monthly', 'annual'].includes(billingCycle)) return '';
  const key = 'PADDLE_PRICE_' + String(courseId).replace(/[^a-z0-9]/gi, '_').toUpperCase() + '_' + billingCycle.toUpperCase();
  const override = String(overrides[key] || '').trim();
  if (override) return override;
  return environment === 'sandbox' ? PADDLE_SANDBOX_PRICE_IDS[courseId]?.[billingCycle] || '' : '';
}

function getCourseByPaddlePriceId(priceId, environment = process.env.PADDLE_ENVIRONMENT || 'sandbox', overrides = process.env) {
  for (const [courseId, prices] of Object.entries(PADDLE_SANDBOX_PRICE_IDS)) {
    for (const billingCycle of ['monthly', 'annual']) {
      if (getPaddlePriceId(courseId, billingCycle, environment, overrides) === priceId) {
        return { courseId, billingCycle };
      }
    }
  }
  return null;
}

function verifyPaddleSignature(rawBody, header, secret, now = Date.now()) {
  if (!Buffer.isBuffer(rawBody)) rawBody = Buffer.from(rawBody || '');
  if (!header || !secret) return false;

  const parts = String(header).split(';').map(part => part.trim());
  const timestamp = parts.find(part => part.startsWith('ts='))?.slice(3);
  const signatures = parts.filter(part => part.startsWith('h1=')).map(part => part.slice(3));
  const timestampSeconds = Number(timestamp);
  // Render free instances may take tens of seconds to wake while Paddle's
  // signed request waits at the platform proxy. Bound the freshness window
  // to tolerate wake delays while limiting replay exposure.
  if (!Number.isSafeInteger(timestampSeconds) || Math.abs(now / 1000 - timestampSeconds) > 300) return false;

  const payload = Buffer.concat([Buffer.from(String(timestamp) + ':'), rawBody]);
  const expected = crypto.createHmac('sha256', secret).update(payload).digest();
  return signatures.some(signature => {
    if (!/^[a-f0-9]{64}$/i.test(signature)) return false;
    return crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'));
  });
}

function getSubscriptionPeriodEnd(start, billingCycle) {
  const end = new Date(start);
  const day = end.getUTCDate();
  end.setUTCDate(1);
  end.setUTCMonth(end.getUTCMonth() + (billingCycle === 'annual' ? 12 : 1));
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 0)).getUTCDate();
  end.setUTCDate(Math.min(day, lastDay));
  return end;
}

module.exports = {
  isSubscriptionActive,
  hasPaidForAccess,
  getSubscriptionPeriodEnd,
  getPaddlePriceId,
  getCourseByPaddlePriceId,
  verifyPaddleSignature,
};
