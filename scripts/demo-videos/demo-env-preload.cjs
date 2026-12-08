// Demo run only: let the shell environment (local yannis_demo DB, blank SMS/email/payment keys)
// win over apps/api/.env, which main.ts loads with override: true.
const dotenv = require(require.resolve('dotenv', { paths: [process.cwd()] }));
const orig = dotenv.config;
dotenv.config = (opts = {}) => orig({ ...opts, override: false });
if (!/localhost:5432\/yannis_demo/.test(process.env.DATABASE_URL || '')) { console.error('demo-env-wins: DATABASE_URL is not yannis_demo'); process.exit(1); }

// The API forces ssl:{rejectUnauthorized:false}; local Postgres has no TLS. Demo DB only: connect without SSL.
const path = require('path');
const roots = [process.cwd(), path.resolve(process.cwd(), '../../packages/shared')];
for (const root of roots) {
  let id; try { id = require.resolve('postgres', { paths: [root] }); } catch { continue; }
  if (require.cache[id]?.__demoWrapped) continue;
  const orig = require(id);
  const real = typeof orig === 'function' ? orig : orig.default;
  const wrapped = function (url, opts) {
    if (typeof url === 'object' && url) return real({ ...url, ssl: false });
    return real(url, { ...(opts || {}), ssl: false });
  };
  Object.assign(wrapped, real);
  wrapped.default = wrapped;
  require.cache[id].exports = wrapped;
  require.cache[id].__demoWrapped = true;
}
