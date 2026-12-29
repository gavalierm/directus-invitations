import jwt from 'jsonwebtoken';

// ── Role mapping ──

const ROLE_SK = { member: 'člen', manager: 'správca', owner: 'vlastník' };
const ACCESS_FIELD = { member: 'member', manager: 'manager', owner: 'owner' };
const ACCESS_VALUE = { member: 'public', manager: 'unlisted', owner: 'unlisted' };

// How long an invitation is valid: token expiry, the text in mails and the daily cleanup.
export const INVITE_TTL_DAYS = 30;

// Only an administrator may bring these accounts back, never an invitation.
const BLOCKED_STATUSES = ['suspended', 'archived'];

export function roleSk(roleType) {
  return ROLE_SK[roleType] || roleType;
}

// ── App URL ──

export function getAppUrl(env) {
  const url = env.INVITATION_APP_URL || env.PUBLIC_URL;
  return url?.replace(/\/+$/, '');
}

// ── Default Directus role for new users ──

export async function getDefaultRole(env, database) {
  if (env.INVITATION_DEFAULT_ROLE) return env.INVITATION_DEFAULT_ROLE;
  try {
    const [row] = await database('directus_settings').select('public_registration_role').limit(1);
    if (row?.public_registration_role) return row.public_registration_role;
  } catch { /* fall through */ }
  return env.AUTH_DEFAULT_ROLE || null;
}

// ── JWT ──

export function createInviteToken(env, email, invitationId) {
  return jwt.sign(
    { email, invitation_id: invitationId, scope: 'invite' },
    env.SECRET,
    { expiresIn: `${INVITE_TTL_DAYS}d`, issuer: 'directus' },
  );
}

export function verifyInviteToken(env, token) {
  const payload = jwt.verify(token, env.SECRET, { issuer: 'directus' });
  if (payload.scope !== 'invite') throw new Error('Invalid token scope');
  if (!payload.invitation_id) throw new Error('Missing invitation_id in token');
  return payload;
}

// ── DB queries ──

export async function getBandTitle(database, bandId) {
  const [row] = await database('bands').where('id', bandId).select('title').limit(1);
  return row?.title || null;
}

export async function getInviterName(database, userId) {
  if (!userId) return 'Spevník';
  const [row] = await database('directus_users').where('id', userId).select('first_name', 'last_name').limit(1);
  if (!row) return 'Spevník';
  return [row.first_name, row.last_name].filter(Boolean).join(' ') || 'Spevník';
}

export async function getUserByEmail(database, email) {
  const [row] = await database('directus_users')
    .where('email', email)
    .select('id', 'status', 'first_name', 'last_name', 'role', 'last_access', 'token', 'provider')
    .limit(1);
  return row || null;
}

// Case-insensitive like Directus login: the stored e-mail keeps its original case.
export async function isBlockedAccount(database, email) {
  const row = await database('directus_users')
    .whereRaw('LOWER(??) = ?', ['email', email.toLowerCase()])
    .whereIn('status', BLOCKED_STATUSES)
    .select('id')
    .first();
  return !!row;
}

// ── Unfinished accounts ──
// An account created outside the invitation flow (Directus Users → Create) has
// no role, so it can do nothing and its owner-creator cannot fix or delete it.
// The invitation repairs it: it gets the default role. If nobody ever used it,
// it also becomes `invited`, so the invitee sets their own password and the one
// typed by the creator stops working.
// Never touched: accounts with a role, a static token, an external provider or
// a policy assigned directly to the user (service accounts).
// Read-only part of the repair: null when the account is left alone, otherwise
// whether it also goes back to `invited` (nobody ever used it).
async function planRepair(user, database) {
  if (user.role || user.token || (user.provider && user.provider !== 'default')) return null;
  const [policy] = await database('directus_access').where('user', user.id).select('id').limit(1);
  if (policy) return null;
  const [access] = await database('access').where('user', user.id).select('id').limit(1);
  // `invited` accounts are deleted when their invitation is cancelled or expires,
  // so an account that already belongs to a band only gets the role.
  return { reset: user.status === 'active' && !user.last_access && !access };
}

export async function repairUnfinishedUser(user, { env, database, usersService, logger, email }) {
  const plan = await planRepair(user, database);
  if (!plan) return user;

  const role = await getDefaultRole(env, database);
  if (!role) {
    logger.error(`[invitations] No default role configured, cannot repair user ${email}`);
    return user;
  }

  const changes = plan.reset ? { role, status: 'invited' } : { role };
  await usersService.updateOne(user.id, changes);
  logger.info(`[invitations] Repaired unfinished user ${email}: ${plan.reset ? 'role + invited' : 'role'}`);
  return { ...user, ...changes };
}

// What the invitee must do on accept, without changing anything:
// 'new' sets a name and a password (an `invited` account, or one the repair
// turns back to `invited`); 'existing' signs in with the account it has.
export async function accountState(user, { env, database }) {
  if (!user || user.status === 'invited') return 'new';
  const plan = await planRepair(user, database);
  if (!plan?.reset) return 'existing';
  // Without a default role the repair changes nothing.
  return (await getDefaultRole(env, database)) ? 'new' : 'existing';
}

export async function getUserName(database, userId, fallbackEmail) {
  if (!userId) return fallbackEmail || null;
  const [row] = await database('directus_users').where('id', userId).select('first_name', 'last_name', 'email').limit(1);
  if (!row) return fallbackEmail || null;
  return [row.first_name, row.last_name].filter(Boolean).join(' ') || row.email;
}

export async function getOwnerEmails(database, bandId) {
  const rows = await database('access')
    .join('directus_users', 'access.user', 'directus_users.id')
    .where('access.band', bandId)
    .whereNotNull('access.owner')
    .whereNotNull('directus_users.email')
    .select('directus_users.email');
  return rows.map(r => r.email);
}

// ── Access upsert ──
// Uses ItemsService so Directus generates the uuid for `id` (raw knex insert
// trips a NOT NULL violation — `access.id` is Directus-managed, no DB default).

export async function upsertAccess(services, schema, roleType, userId, bandId) {
  const field = ACCESS_FIELD[roleType];
  const value = ACCESS_VALUE[roleType];
  if (!field || !value) throw new Error(`Unknown role_type: ${roleType}`);

  const accessService = new services.ItemsService('access', {
    schema,
    accountability: { admin: true },
  });

  const existing = await accessService.readByQuery({
    filter: { user: { _eq: userId }, band: { _eq: bandId } },
    fields: ['id', field],
    limit: 1,
  });

  const row = existing?.[0];
  if (row) {
    if (row[field] === value) return false;
    await accessService.updateOne(row.id, { [field]: value });
    return true;
  }

  await accessService.createOne({ user: userId, band: bandId, [field]: value });
  return true;
}

// ── Deduplication ──

// Only a pending invitation makes a new one a duplicate. An accepted one is history: after the
// member is removed from the band, the same email must be invitable again with the same role.
export async function isDuplicate(database, email, bandId, roleType, excludeId) {
  const [row] = await database('invitations')
    .where({ email, band: bandId, role_type: roleType, status: 'pending' })
    .whereNot('id', excludeId)
    .select('id')
    .limit(1);
  return !!row;
}

// ── Batch notification (shared by delete + expiry) ──

export async function sendBatchNotification(pendingInvitations, mailService, database, logger, {
  inviteeSubject, inviteeHeading, ownerSubject, ownerHeading, ttlNote = false,
}) {
  if (!pendingInvitations.length) return;

  const inviteeEmails = new Set();
  const inviteeLines = [];
  const ownerLines = [];
  const allOwnerEmails = new Set();

  for (const inv of pendingInvitations) {
    const bandTitle = await getBandTitle(database, inv.band);
    if (!bandTitle) continue;

    const role = roleSk(inv.role_type);
    inviteeEmails.add(inv.email);
    inviteeLines.push(`<strong>Kapela:</strong> ${bandTitle} — <strong>Rola:</strong> ${role}`);
    ownerLines.push(`<strong>${inv.email}</strong> — ${bandTitle} (${role})`);

    const ownerEmails = await getOwnerEmails(database, inv.band);
    ownerEmails.forEach(e => allOwnerEmails.add(e));
  }

  if (inviteeEmails.size) {
    await mailService.send({
      to: [...inviteeEmails],
      subject: typeof inviteeSubject === 'function' ? inviteeSubject(pendingInvitations.length) : inviteeSubject,
      html: buildEmailHtml({ heading: inviteeHeading, items: inviteeLines, ttlNote }),
    }).catch(err => logger.error(`[invitations] Batch mail to invitees failed: ${err.message}`));
  }

  if (allOwnerEmails.size) {
    await mailService.send({
      to: [...allOwnerEmails],
      subject: ownerSubject,
      html: buildEmailHtml({ heading: ownerHeading, items: ownerLines }),
    }).catch(err => logger.error(`[invitations] Batch mail to owners failed: ${err.message}`));
  }
}

// ── Orphan cleanup (shared by delete + expiry) ──

export async function cleanupOrphanedUsers(database, emails, logger, services, getSchema) {
  const uniqueEmails = [...new Set(emails)].filter(Boolean);
  if (!uniqueEmails.length) return;

  let usersService = null;

  for (const email of uniqueEmails) {
    const [remaining] = await database('invitations').where('email', email).select('id').limit(1);
    if (remaining) continue;

    const [orphan] = await database('directus_users')
      .where({ email, status: 'invited' })
      .select('id')
      .limit(1);

    if (!orphan) continue;

    try {
      if (!usersService) {
        const schema = await getSchema();
        usersService = new services.UsersService({ schema, accountability: { admin: true } });
      }
      await usersService.deleteOne(orphan.id);
      logger.info(`[invitations] Deleted orphan invited user ${email}`);
    } catch (err) {
      // User may still own files, folders, or other FK references.
      // Orphan cleanup is best-effort — log and continue with the rest.
      logger.warn(`[invitations] Skipped orphan cleanup for ${email}: ${err.message}`);
    }
  }
}

// ── Email HTML ──

export function buildEmailHtml({ heading, items, ctaText, ctaUrl, footer, ttlNote = false }) {
  const listHtml = items.map(i => `<li>${i}</li>`).join('');
  const ctaHtml = ctaUrl
    ? `<p style="margin:20px 0"><a href="${ctaUrl}" style="display:inline-block;background:#2563eb;color:#fff;padding:12px 32px;border-radius:8px;text-decoration:none;font-weight:bold">${ctaText}</a></p>`
    : '';
  const ttlHtml = ttlNote
    ? `<p style="color:#888;font-size:13px;margin-top:16px">Platnosť pozvánky: ${INVITE_TTL_DAYS} dní od odoslania.</p>`
    : '';
  const footerHtml = footer
    ? `<p style="color:#666;font-size:12px;margin-top:20px">${footer}</p>`
    : '';

  return `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:520px;margin:0 auto;padding:24px">`
    + `<p>${heading}</p><ul>${listHtml}</ul>${ctaHtml}${ttlHtml}${footerHtml}</div>`;
}
