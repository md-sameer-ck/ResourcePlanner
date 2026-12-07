// GET  /api/state  -> { revision, updatedAt, state, canEdit }   open to anyone (read-only view)
// PUT  /api/state  <- { baseRevision, state } -> { revision, updatedAt } | 409 if someone saved first
//                     needs the passcode
//
// Holds the Turso credentials so the browser never sees them.
//
// Environment variables (Netlify -> Site configuration -> Environment variables):
//   TURSO_DATABASE_URL  libsql://<db>-<org>.<region>.turso.io
//   TURSO_AUTH_TOKEN    from `turso db tokens create <db>`
//   PASSCODE            the team passcode that turns on editing. Callers send it as
//                       "Authorization: Bearer <passcode>". Anyone can read the plan; only a
//                       caller with the passcode can save. Unset, anyone can save.
//
// Browsers may call it from this site or from the GitHub Pages copy listed in OTHER_ORIGINS
// (CORS). A script can fake the Origin header; the passcode is the real lock.

import { createClient } from '@libsql/client/web';
import { timingSafeEqual } from 'node:crypto';
import { ensureSchema, readState, writeState } from './lib/store.mjs';

export const config = { path: '/api/state' };

const OTHER_ORIGINS = ['https://sdukesameer.github.io'];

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
  // The app is served from this site or the GitHub Pages copy; a browser request from any other site is refused.
  const origin = req.headers.get('origin');
  const crossOrigin = origin && origin !== new URL(req.url).origin;
  const cors = crossOrigin ? {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, PUT, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  } : {};
  const reply = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...cors } });
  if (crossOrigin && !OTHER_ORIGINS.includes(origin)) {
    return Response.json({ error: 'Origin not allowed' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
  }
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const authorization = req.headers.get('authorization');
  const canEdit = keyMatches(authorization);
  // A passcode that is sent but wrong is refused outright, so the app can check one before unlocking.
  if (authorization && !canEdit) return reply({ error: 'Wrong passcode' }, 401);

  try {
    await ensureSchema(db());
    if (req.method === 'GET') return reply({ ...(await readState(db())), canEdit });
    if (req.method === 'PUT') {
      if (!canEdit) return reply({ error: 'Enter the passcode to save changes' }, 401);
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
