export class BusinessError extends Error {
  constructor(code, status, message) {
    super(message);
    this.code = code;
    this.status = status;
    this.isBusinessError = true;
  }
}

// Directus recognises its errors by `name === 'DirectusError'`. Do not import @directus/errors:
// it is not resolvable for extensions at runtime and silently breaks loading the whole hook.
export class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DirectusError';
    this.code = 'FORBIDDEN';
    this.status = 403;
    this.extensions = { code: 'FORBIDDEN' };
  }
}
