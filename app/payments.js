'use strict';

async function authorizePayment({ env, orderId, amountCents, fetchImpl = fetch }) {
  const gatewayUrl = env.PAYMENT_GATEWAY_URL;
  if (!gatewayUrl) {
    // Since v1.4.0 an unset gateway means the simulated authorisation, so the default
    // checkout is healthy. v1.3.0 threw here; PAYMENT_GATEWAY_REQUIRED=true restores that.
    if (env.PAYMENT_GATEWAY_REQUIRED === 'true') throw new Error('PAYMENT_GATEWAY_URL is not configured');
    return { authorized: true, simulated: true };
  }
  const response = await fetchImpl(new URL('/v1/authorize', gatewayUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ orderId, amountCents }),
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) {
    throw new Error(`Payment gateway returned ${response.status}`);
  }
  return response.json();
}

module.exports = { authorizePayment };
