import {
  verifyInviteToken,
  getBandTitle,
  getOwnerEmails,
  roleSk,
  upsertAccess,
  getUserByEmail,
  repairUnfinishedUser,
  isBlockedAccount,
  accountState,
  buildEmailHtml,
  getAppUrl,
} from '../shared/helpers.js';
import { BusinessError } from '../shared/errors.js';

const MIN_PASSWORD_LENGTH = 8;

// The token and the invitation it names, both checked: shared by the info and
// the accept route. Changes nothing.
async function loadInvitation(body, { database, env }) {
  const invitationId = body?.invitation_id;
  const token = body?.token;

  if (invitationId == null || typeof token !== 'string' || !token) {
    throw new BusinessError('INVALID_PAYLOAD', 400, 'invitation_id a token sú povinné.');
  }

  let tokenPayload;
  try {
    tokenPayload = verifyInviteToken(env, token);
  } catch {
    throw new BusinessError('INVALID_TOKEN', 403, 'Neplatný alebo expirovaný aktivačný odkaz.');
  }

  if (String(tokenPayload.invitation_id) !== String(invitationId)) {
    throw new BusinessError('INVALID_TOKEN', 403, 'Token nesúhlasí s pozvánkou.');
  }

  const [invitation] = await database('invitations')
    .where('id', invitationId)
    .select('id', 'email', 'band', 'role_type', 'status')
    .limit(1);

  if (!invitation) {
    throw new BusinessError('INVITATION_NOT_FOUND', 404, 'Pozvánka neexistuje.');
  }
  if (invitation.status !== 'pending') {
    throw new BusinessError('INVITATION_ALREADY_ACCEPTED', 409, 'Táto pozvánka už bola akceptovaná.');
  }
  if (invitation.email !== tokenPayload.email) {
    throw new BusinessError('INVALID_TOKEN', 403, 'Token nesúhlasí s pozvánkou.');
  }

  if (await isBlockedAccount(database, invitation.email)) {
    throw new BusinessError('ACCOUNT_BLOCKED', 403, 'Tento účet je pozastavený alebo archivovaný. Obráťte sa na administrátora.');
  }

  const user = await getUserByEmail(database, invitation.email);
  if (!user) {
    throw new BusinessError('USER_NOT_FOUND', 404, 'Používateľ k pozvánke neexistuje.');
  }

  return { invitation, user };
}

// What the invitation page shows before the invitee acts. The band title comes
// from here because an invitee outside a private band may not read the band;
// the holder of the token already has the title from the invitation mail.
export async function handleInfo(body, { database, env }) {
  const { invitation, user } = await loadInvitation(body, { database, env });
  return {
    invitation_id: invitation.id,
    email: invitation.email,
    band: { id: invitation.band, title: await getBandTitle(database, invitation.band) },
    role_type: invitation.role_type,
    account: await accountState(user, { env, database }),
  };
}

export async function handleAccept(body, { services, database, getSchema, env, logger }, _notifyAdmins, accountability = null) {
  const firstName = typeof body?.first_name === 'string' ? body.first_name.trim() : null;
  const lastName = typeof body?.last_name === 'string' ? body.last_name.trim() : null;
  const password = typeof body?.password === 'string' ? body.password : null;

  const loaded = await loadInvitation(body, { database, env });
  const { invitation } = loaded;
  let { user } = loaded;
  const invitationId = invitation.id;

  // Signed in as another account: the band would go to the invited account
  // while the signed-in one sees nothing, so the invitee must switch first.
  if (accountability?.user && String(accountability.user) !== String(user.id)) {
    throw new BusinessError('WRONG_ACCOUNT', 409, 'Pozvánka patrí inému účtu. Odhláste sa a prihláste sa účtom, na ktorý prišla.');
  }

  const schema = await getSchema();
  const usersService = new services.UsersService({ schema, accountability: { admin: true } });

  // Also covers invitations that were pending before the account was repaired.
  user = await repairUnfinishedUser(user, {
    env, database, usersService, logger, email: invitation.email,
  });

  const wasInvited = user.status === 'invited';
  if (wasInvited) {
    if (!password) {
      throw new BusinessError('PASSWORD_REQUIRED', 400, 'Heslo je povinné pre aktiváciu účtu.');
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new BusinessError('PASSWORD_TOO_SHORT', 400, `Heslo musí mať aspoň ${MIN_PASSWORD_LENGTH} znakov.`);
    }
  }

  const userUpdates = {};
  if (wasInvited) {
    userUpdates.status = 'active';
    userUpdates.password = password;
  }
  // The name is set only with the activation. An existing account keeps its
  // name: the token proves the e-mail, not the right to rename the account.
  if (wasInvited && firstName) userUpdates.first_name = firstName;
  if (wasInvited && lastName) userUpdates.last_name = lastName;
  if (Object.keys(userUpdates).length) {
    await usersService.updateOne(user.id, userUpdates);
  }

  // Verify password was actually persisted — UsersService.updateOne() can
  // silently drop the password (e.g. if argon2 hashing fails internally).
  // This is a critical integrity check: an active user without a password
  // is locked out permanently.
  if (wasInvited) {
    const [check] = await database('directus_users')
      .where('id', user.id)
      .select('password')
      .limit(1);
    if (!check?.password) {
      const err = new Error(
        `Password not persisted for user ${user.id} (${invitation.email}) after UsersService.updateOne(). ` +
        `User is now status=active with no password — manual intervention required.`,
      );
      err.adminsNotified = true;
      if (_notifyAdmins) {
        await _notifyAdmins('invitations:accept-password-lost', err, {
          user_id: user.id,
          email: invitation.email,
          invitation_id: invitation.id,
          band: invitation.band,
        });
      }
      throw err;
    }
  }

  const invitationsService = new services.ItemsService('invitations', {
    schema,
    accountability: { admin: true },
  });
  await invitationsService.updateOne(invitationId, { status: 'accepted' }, { emitEvents: false });

  await upsertAccess(services, schema, invitation.role_type, user.id, invitation.band);

  const mailService = new services.MailService({ schema });
  const bandTitle = await getBandTitle(database, invitation.band);
  const role = roleSk(invitation.role_type);
  const fullName = (wasInvited
    ? [firstName || user.first_name, lastName || user.last_name]
    : [user.first_name, user.last_name]).filter(Boolean).join(' ') || invitation.email;

  mailService.send({
    to: invitation.email,
    subject: `Boli ste pridaný do kapely ${bandTitle}`,
    html: buildEmailHtml({
      heading: `Ahoj ${fullName},`,
      items: [
        `<strong>Kapela:</strong> ${bandTitle}`,
        `<strong>Rola:</strong> ${role}`,
      ],
      ctaText: 'Otvoriť Spevník',
      ctaUrl: getAppUrl(env),
    }),
  }).catch(err => logger.error(`[invitations] Confirmation mail to ${invitation.email} failed: ${err.message}`));

  const ownerEmails = await getOwnerEmails(database, invitation.band);
  if (ownerEmails.length) {
    mailService.send({
      to: ownerEmails,
      subject: `${fullName} akceptoval pozvánku do kapely ${bandTitle}`,
      html: buildEmailHtml({
        heading: 'Pozvánka bola akceptovaná.',
        items: [
          `<strong>Používateľ:</strong> ${fullName} (${invitation.email})`,
          `<strong>Kapela:</strong> ${bandTitle}`,
          `<strong>Rola:</strong> ${role}`,
        ],
      }),
    }).catch(err => logger.error(`[invitations] Owner accept notification failed: ${err.message}`));
  }

  return {
    invitation_id: invitation.id,
    band: { id: invitation.band, title: bandTitle },
    role_type: invitation.role_type,
    was_invited: wasInvited,
    user_id: user.id,
  };
}
