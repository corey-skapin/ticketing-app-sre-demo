'use strict';

// The built-in reservation simulates a hold service. It places a hold for the
// order, then waits for the service to acknowledge it. A slow acknowledgement is
// retried once, so a hiccup does not fail the checkout.

const ACK_TIMEOUT_MS = 40;
const FAST_ACK_MS = 2;
const SLOW_ACK_MS = 80;
const SLOW_EVERY = 8;

function createReservations() {
  let calls = 0;
  const holds = new Map();

  async function placeHold(orderId) {
    calls += 1;
    holds.set(orderId, (holds.get(orderId) || 0) + 1);
    const ackMs = calls % SLOW_EVERY === 0 ? SLOW_ACK_MS : FAST_ACK_MS;
    await new Promise((resolve) => setTimeout(resolve, ackMs));
  }

  async function acknowledged(promise) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Hold acknowledgement timed out')), ACK_TIMEOUT_MS);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  return async function reserveTickets({ orderId }) {
    try {
      await acknowledged(placeHold(orderId));
    } catch {
      await acknowledged(placeHold(orderId));
    }
    return { reserved: true, holds: holds.get(orderId) };
  };
}

module.exports = { createReservations };
