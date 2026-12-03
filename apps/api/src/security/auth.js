import { createHash, timingSafeEqual } from 'node:crypto';

// Provision separate high-entropy API tokens per principal. Tokens never enter prompts.
export function authentication(tokens = {}) {
  const entries = Object.entries(tokens);
  if (entries.some(([token, owner]) => token.length < 32 || typeof owner !== 'string' || !owner.trim())) {
    throw new Error('API_TOKENS must map tokens of at least 32 characters to nonempty owner IDs');
  }
  const credentials = entries.map(([token, owner]) => [digest(token), owner]);
  return (req, res, next) => {
    const header = req.get('authorization');
    req.ownerId = null;
    if (!header) return next();
    const match = /^Bearer ([^\s]+)$/i.exec(header);
    const candidate = digest(match?.[1] || '');
    const found = credentials.find(([hash]) => timingSafeEqual(hash, candidate));
    if (!match || !found) return res.status(401).json({ error: 'invalid credentials' });
    req.ownerId = found[1];
    next();
  };
}
function digest(token) { return createHash('sha256').update(token).digest(); }
export function requireOwner(req, res, next) {
  if (!req.ownerId) return res.status(401).json({ error: 'authentication required' });
  next();
}
