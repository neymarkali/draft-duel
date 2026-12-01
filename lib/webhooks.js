'use strict';
// Outbound webhooks for customers, delivered by Svix.
// Svix signs every message with the Standard Webhooks spec and handles the
// retries, delivery logs and customer endpoint management, so a request here
// never waits on a customer's server.
// Loaded on demand so the game runs with no npm packages installed.
const svixClass = () => require('svix').Svix;

const APP_ID = () => process.env.SVIX_APP_ID || 'fantasy-duel';
const APP_NAME = 'Fantasy Duel';

const EVENTS = {
  USER_REGISTERED: 'user.registered',
  SQUAD_SAVED: 'squad.saved',
  ROUND_SCORED: 'round.scored',
};

const enabled = () => Boolean(process.env.SVIX_API_KEY);
const client = () => new (svixClass())(process.env.SVIX_API_KEY);

// One Svix message per key event. The application is created on first use
// (message.create ignores it once it exists), so SVIX_API_KEY is all that is needed.
async function send(eventType, payload, { eventId } = {}) {
  if (!enabled()) throw new Error('SVIX_API_KEY is not set');
  const message = await client().message.create(APP_ID(), {
    eventType,
    payload,
    application: { name: APP_NAME, uid: APP_ID() },
    ...(eventId ? { eventId } : {}),
  });
  return { id: message.id, eventType };
}

// Fire-and-forget: a webhook failure is logged and never breaks the request.
async function emit(eventType, payload, log = console.log) {
  if (!enabled()) return null;
  try {
    const r = await send(eventType, payload);
    log(`webhook ${eventType} sent to svix (${r.id})`);
    return r;
  } catch (e) {
    log(`webhook ${eventType} failed: ${e.message}`);
    return null;
  }
}

module.exports = { EVENTS, enabled, send, emit };
