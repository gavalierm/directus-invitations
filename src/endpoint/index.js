import { handleAccept, handleInfo } from './accept-handler.js';
import { notifyAdmins } from '../shared/notify-admin.js';

export default {
  id: 'invitations-accept',
  handler: (router, context) => {
    const { services, database, getSchema, logger, env } = context;
    const ctx = { services, database, getSchema, logger, env };

    // A business error goes to the client with its code; anything else is
    // reported to the admins once and answered with a plain 500.
    async function respond(req, res, source, run) {
      try {
        res.status(200).json({ data: await run() });
      } catch (err) {
        if (err?.isBusinessError) {
          res.status(err.status).json({
            errors: [{ message: err.message, extensions: { code: err.code } }],
          });
          return;
        }
        if (!err.adminsNotified) {
          await notifyAdmins(ctx, source, err, {
            body: req.body,
            ip: req.ip,
            ua: req.headers?.['user-agent'],
          });
        }
        res.status(500).json({
          errors: [{
            message: 'An unexpected error occurred.',
            extensions: { code: 'INTERNAL_SERVER_ERROR' },
          }],
        });
      }
    }

    // POST, not GET: the token stays out of URLs and access logs.
    router.post('/info', (req, res) => respond(req, res, 'invitations:info-endpoint',
      () => handleInfo(req.body || {}, ctx)));

    router.post('/', (req, res) => respond(req, res, 'invitations:accept-endpoint', () => {
      const notify = (source, err, context) => notifyAdmins(ctx, source, err, context);
      return handleAccept(req.body || {}, ctx, notify, req.accountability);
    }));
  },
};
