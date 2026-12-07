// GET  /api/state  -> { revision, updatedAt, state }
// PUT  /api/state  <- { baseRevision, state } -> { revision, updatedAt } | 409 if someone saved first
//
// Holds the Turso credentials so the browser never sees them.
//
// Environment variables (Netlify -> Site configuration -> Environment variables):
//   TURSO_DATABASE_URL  libsql://<db>-<org>.<region>.turso.io
//   TURSO_AUTH_TOKEN    from `turso db tokens create <db>`
//   PASSCODE            the team passcode the app's lock screen asks for. Callers send it as
//                       "Authorization: Bearer <passcode>". Unset, the plan is open to anyone.
//
// A script can fake the Origin header; the passcode is the real lock.

import { createClient } from '@libsql/client/web';
import { timingSafeEqual } from 'node:crypto';
import { ensureSchema, readState, writeState } from './lib/store.mjs';

export const config = { path: '/api/state' };

let client;
function db() {
  client ||= createClient({ url: process.env.TURSO_DATABASE_URL, authToken: process.env.TURSO_AUTH_TOKEN });
  return client;
}

function keyMatches(header) {
  const expected = Buffer.from(process.env.PASSCODE || '');
  if (!expected.length) return true; // no PASSCODE: the plan is open to anyone with the link
  const given = Buffer.from((header || '').replace(/^Bearer\s+/i, ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export default async function handler(req) {
  const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

  // The app is served from this same site, so a browser request from any other site is refused.
  const origin = req.headers.get('origin');
  if (origin && origin !== new URL(req.url).origin) return reply({ error: 'Origin not allowed' }, 403);
  if (!keyMatches(req.headers.get('authorization'))) return reply({ error: 'Wrong or missing passcode' }, 401);

  try {
    await ensureSchema(db());
    if (req.method === 'GET') return reply(await readState(db()));
    if (req.method === 'PUT') {
      const body = await req.json().catch(() => null);
      if (!body || !Number.isInteger(body.baseRevision) || !body.state || typeof body.state !== 'object') {
        return reply({ error: 'Expected { baseRevision, state }' }, 400);
      }
      const result = await writeState(db(), body.state, body.baseRevision);
      return result.conflict ? reply({ error: 'Someone else saved first' }, 409) : reply(result);
    }
    return reply({ error: 'Method not allowed' }, 405);
  } catch (err) {
    console.error(err);
    return reply({ error: 'Database error' }, 500);
  }
}
