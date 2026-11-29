// Path globs for fix.test_globs and fix.forbidden_paths: `**` (any number of directories), `*` and
// `?` (within one segment), `{a,b}` alternatives. Dotfiles match like any other name. Paths are
// repository-relative with forward slashes.
const cache = new Map<string, RegExp>();

function expandBraces(glob: string): string[] {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  return m[1]!.split(',').flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)));
}

function toRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        re += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function globMatch(glob: string, path: string): boolean {
  let res = cache.get(glob);
  if (!res) {
    const alts = expandBraces(glob).map((g) => toRegex(g).source);
    res = new RegExp(alts.join('|'));
    cache.set(glob, res);
  }
  return res.test(path);
}

export const matchesAny = (globs: readonly string[], path: string) => globs.some((g) => globMatch(g, path));
