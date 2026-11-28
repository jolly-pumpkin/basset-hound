// Path templating: /users/42 and /users/9f1c...-uuid both become /users/:id, so a route is one row
// no matter which record it showed. Query strings and fragments are dropped.

const ID_SEGMENT = [
  /^\d+$/,                                                               // numbers
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,     // UUIDs
  /^(?=.*\d)[0-9a-f]{8,}$/i,                                             // hex ids
  /^[0-9A-HJKMNP-TV-Z]{26}$/,                                            // ULIDs
  /^[a-z]+_\d{3,}$/i,                                                    // prefixed sequence ids (inv_00012)
];

export function templatePath(pathOrUrl: string): string {
  let path = pathOrUrl;
  try { path = new URL(pathOrUrl, 'http://x').pathname; } catch { /* already a path */ }
  const segs = path.split('/').map((s) => (s && ID_SEGMENT.some((re) => re.test(s)) ? ':id' : s));
  let out = segs.join('/') || '/';
  if (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}
