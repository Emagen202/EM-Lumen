// Vercel Function entry point: every dynamic route (/api, /auth, /login, /healthz, /media) is rewritten here by vercel.json.
// Static files (/admin, /player, /shared) are served by the Vercel CDN from /public.
import { handler } from '../server/app.js';

import { handleBlob } from '../server/state.js';
export default async function entry(req,res) { return handleBlob(req,res,handler); }
