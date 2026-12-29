#!/usr/bin/env node
// End-to-end checks of the invitation page routes (/invitations-accept and
// /invitations-accept/info) against the TEST Directus of spevnik, never production.
// Use it before and after a change of this extension: the same run on the old and
// the new build shows which behaviour changed.
//
// usage: node scripts/e2e-accept.mjs <test-directus.env> <test-directus.json>
//   both files come from the spevnik repo (local/tajomstva/), written by
//   scripts/test-directus/test-directus.mjs reset. The env file has SECRET and the
//   admin login, the json the API URL, the band and the actors owner, member, nobody.
// Output: JSON with one row per check (ok = the behaviour this version wants).
// Cleans up after itself: invitations, access rows, the new account, names.

import fs from 'node:fs';
import crypto from 'node:crypto';

const [envPath, accountsPath] = process.argv.slice(2);
if (!envPath || !accountsPath) {
  console.error('usage: node scripts/e2e-accept.mjs <test-directus.env> <test-directus.json>');
  process.exit(2);
}
const env = Object.fromEntries(fs.readFileSync(envPath, 'utf8').split('\n')
  .filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const T = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
const API = T.api;
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(API)) throw new Error(`refusing a non-local API: ${API}`);

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function sign(payload, secret = env.SECRET) {
  const h = b64({ alg: 'HS256', typ: 'JWT' });
  const p = b64({ scope: 'invite', iss: 'directus', exp: Math.floor(Date.now() / 1000) + 3600, ...payload });
  return `${h}.${p}.${crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`;
}

async function call(method, url, { body, token } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const r = await fetch(API + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  return { status: r.status, data: json?.data ?? null, code: json?.errors?.[0]?.extensions?.code ?? null };
}
async function must(method, url, opts) {
  const r = await call(method, url, opts);
  if (r.status >= 300) throw new Error(`${method} ${url}: ${r.status} ${r.code}`);
  return r.data;
}

const admin = (await must('POST', '/auth/login', { body: { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } })).access_token;
const { owner, member, nobody } = T.accounts;
const band = T.band;
const results = [];
const check = (name, ok, seen) => results.push({ name, ok: !!ok, seen });
const created = { invitations: [], users: [] };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The create hook runs after the response (it makes the invited account and may
// delete a duplicate), so wait until the account exists and the invitation stays.
async function invite(email) {
  const inv = await must('POST', '/items/invitations', { body: { email, band, role_type: 'member' }, token: owner.token });
  created.invitations.push(inv.id);
  for (let i = 0; i < 25; i++) {
    await sleep(200);
    const user = (await must('GET', `/users?filter[email][_eq]=${encodeURIComponent(email)}&fields=id`, { token: admin }))[0];
    if (user) break;
  }
  await sleep(300);
  const kept = await call('GET', `/items/invitations/${inv.id}?fields=id`, { token: admin });
  if (kept.status !== 200) throw new Error(`invitation ${inv.id} for ${email} was removed by the create hook`);
  return { id: inv.id, token: sign({ email, invitation_id: inv.id }) };
}
const accessOf = async (userId) => (await must('GET', `/items/access?filter[user][_eq]=${userId}&filter[band][_eq]=${band}&fields=id`, { token: admin }));
const nameOf = async (userId) => must('GET', `/users/${userId}?fields=first_name,last_name,status`, { token: admin });
async function dropAccess(userId) {
  for (const a of await accessOf(userId)) await must('DELETE', `/items/access/${a.id}`, { token: admin });
}

const bandTitle = (await must('GET', `/items/bands/${band}?fields=title`, { token: admin })).title;
const nobodyBefore = await nameOf(nobody.user);
if ((await accessOf(nobody.user)).length) throw new Error('nobody already has access to the band');

try {
  // 1. Existing account, not signed in: the page learns the band and that the account exists.
  const a = await invite(nobody.email);
  const info = await call('POST', '/invitations-accept/info', { body: { invitation_id: a.id, token: a.token } });
  check('info: existing account gets band title and account=existing',
    info.status === 200 && info.data?.band?.title === bandTitle && info.data?.account === 'existing',
    { status: info.status, code: info.code, band: info.data?.band, account: info.data?.account });

  // 2. A token signed with another secret, and a token of another invitation.
  const bad = await call('POST', '/invitations-accept/info', { body: { invitation_id: a.id, token: sign({ email: nobody.email, invitation_id: a.id }, 'wrong-secret') } });
  check('info: forged token refused', bad.status === 403 && bad.code === 'INVALID_TOKEN', { status: bad.status, code: bad.code });
  const other = await call('POST', '/invitations-accept/info', { body: { invitation_id: a.id, token: sign({ email: nobody.email, invitation_id: a.id + 99999 }) } });
  check('info: token of another invitation refused', other.status === 403 && other.code === 'INVALID_TOKEN', { status: other.status, code: other.code });

  // 3. Signed in as another account: refused, nothing changes.
  const wrong = await call('POST', '/invitations-accept', { body: { invitation_id: a.id, token: a.token }, token: member.token });
  const stillPending = (await must('GET', `/items/invitations/${a.id}?fields=status`, { token: admin })).status === 'pending';
  const accessAfterWrong = (await accessOf(nobody.user)).length;
  check('accept: signed in as another account is refused and changes nothing',
    wrong.status === 409 && wrong.code === 'WRONG_ACCOUNT' && stillPending && accessAfterWrong === 0,
    { status: wrong.status, code: wrong.code, stillPending, accessAfterWrong });
  if (!stillPending) {
    // An old build accepted it: put the state back for the next check.
    await dropAccess(nobody.user);
    await must('PATCH', `/items/invitations/${a.id}`, { body: { status: 'pending' }, token: admin });
  }

  // 4. Not signed in, an old page sends a name and a password: the invitation is
  //    accepted, the existing account keeps its name and its password.
  const rename = await call('POST', '/invitations-accept', {
    body: { invitation_id: a.id, token: a.token, first_name: 'Zmenene', last_name: 'Meno', password: 'ine-heslo-123' },
  });
  const nobodyAfter = await nameOf(nobody.user);
  const login = await call('POST', '/auth/login', { body: { email: nobody.email, password: nobody.password } });
  check('accept: existing account keeps its name and password',
    rename.status === 200 && nobodyAfter.first_name === nobodyBefore.first_name
      && nobodyAfter.last_name === nobodyBefore.last_name && login.status === 200,
    { status: rename.status, code: rename.code, before: nobodyBefore, after: nobodyAfter, oldPasswordLogin: login.status });
  check('accept: band access created', (await accessOf(nobody.user)).length === 1, {});

  // 5. An accepted invitation.
  const again = await call('POST', '/invitations-accept/info', { body: { invitation_id: a.id, token: a.token } });
  check('info: accepted invitation answers INVITATION_ALREADY_ACCEPTED',
    again.status === 409 && again.code === 'INVITATION_ALREADY_ACCEPTED', { status: again.status, code: again.code });

  // 6. The member is removed from the band and invited again with the same role while the old,
  //    accepted invitation still exists: the new one stays (only a pending one is a duplicate).
  //    Then, signed in as the invited account itself: accepted.
  await dropAccess(nobody.user);
  let b = null;
  try { b = await invite(nobody.email); } catch (e) { b = null; }
  check('create: re-invite with the same role after an accepted invitation is kept', !!b, { kept: !!b });
  if (!b) {
    // An old build dropped it: remove the accepted one so the rest of the run can go on.
    await call('DELETE', `/items/invitations/${a.id}`, { token: admin });
    b = await invite(nobody.email);
  }
  const self = await call('POST', '/invitations-accept', { body: { invitation_id: b.id, token: b.token }, token: nobody.token });
  check('accept: signed in as the invited account is accepted',
    self.status === 200 && (await accessOf(nobody.user)).length === 1, { status: self.status, code: self.code });

  // 7. A new address: account=new, then the name and password are set.
  const email = `spevnik-test-e2e-${Date.now()}@example.com`;
  const c = await invite(email);
  const newUser = (await must('GET', `/users?filter[email][_eq]=${encodeURIComponent(email)}&fields=id,status`, { token: admin }))[0];
  if (newUser) created.users.push(newUser.id);
  const infoNew = await call('POST', '/invitations-accept/info', { body: { invitation_id: c.id, token: c.token } });
  check('info: new address gets account=new',
    infoNew.status === 200 && infoNew.data?.account === 'new' && infoNew.data?.band?.title === bandTitle,
    { status: infoNew.status, code: infoNew.code, account: infoNew.data?.account, userStatus: newUser?.status });
  const activate = await call('POST', '/invitations-accept', {
    body: { invitation_id: c.id, token: c.token, first_name: 'Nova', last_name: 'Osoba', password: 'nove-heslo-123' },
  });
  const activated = newUser ? await nameOf(newUser.id) : null;
  const newLogin = await call('POST', '/auth/login', { body: { email, password: 'nove-heslo-123' } });
  check('accept: new account gets its name, password and status active',
    activate.status === 200 && activated?.first_name === 'Nova' && activated?.last_name === 'Osoba'
      && activated?.status === 'active' && newLogin.status === 200,
    { status: activate.status, code: activate.code, activated, login: newLogin.status });

  // 8. An account made in Data Studio without a role and never used: the
  //    invitation turns it back to `invited`, so the page asks for a password.
  const bare = `spevnik-test-e2e-bare-${Date.now()}@example.com`;
  const bareUser = await must('POST', '/users', { body: { email: bare, password: crypto.randomUUID(), status: 'active' }, token: admin });
  created.users.push(bareUser.id);
  const d = await invite(bare);
  const infoBare = await call('POST', '/invitations-accept/info', { body: { invitation_id: d.id, token: d.token } });
  check('info: unused account without a role gets account=new',
    infoBare.status === 200 && infoBare.data?.account === 'new', { status: infoBare.status, code: infoBare.code, account: infoBare.data?.account });

  // 9. A second invitation equal to a pending one is still deleted as a duplicate.
  const dup = await must('POST', '/items/invitations', { body: { email: bare, band, role_type: 'member' }, token: owner.token });
  created.invitations.push(dup.id);
  let dupGone = false;
  for (let i = 0; i < 25 && !dupGone; i++) {
    await sleep(200);
    dupGone = (await call('GET', `/items/invitations/${dup.id}?fields=id`, { token: admin })).status !== 200;
  }
  const firstKept = (await call('GET', `/items/invitations/${d.id}?fields=id`, { token: admin })).status === 200;
  check('create: a duplicate of a pending invitation is deleted, the pending one stays', dupGone && firstKept, { dupGone, firstKept });
} finally {
  await dropAccess(nobody.user).catch(() => {});
  await must('PATCH', `/users/${nobody.user}`, { body: { first_name: nobodyBefore.first_name, last_name: nobodyBefore.last_name, password: nobody.password }, token: admin }).catch(() => {});
  for (const id of created.users) {
    await dropAccess(id).catch(() => {});
    await call('DELETE', `/users/${id}`, { token: admin });
  }
  for (const id of created.invitations) await call('DELETE', `/items/invitations/${id}`, { token: admin });
}

const version = (await must('GET', '/extensions', { token: admin }))
  .find((e) => e.schema?.name === 'directus-hook-invitation-handler')?.schema?.version;
console.log(JSON.stringify({ extension: version, ok: results.every((r) => r.ok), results }, null, 1));
