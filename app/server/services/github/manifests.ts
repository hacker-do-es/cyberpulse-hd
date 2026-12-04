/* What a repository runs, read from its files (no code is executed):

     direct dependencies  the libraries its manifests declare (package.json,
                          requirements.txt, pyproject.toml, go.mod,
                          composer.json, Cargo.toml, Gemfile, pom.xml,
                          *.csproj), with the exact version from the lock
                          file next to it when there is one, else from an
                          exact pin in the manifest. Development-only
                          dependencies are skipped: they do not ship.
     base images          Dockerfile FROM lines and docker-compose image:
     runtimes             .nvmrc, .node-version, .python-version,
                          runtime.txt, the go directive of go.mod
     GitHub Actions       `uses:` of the workflows

   Transitive dependencies are left out on purpose (hundreds per repository
   would bury the stack); Dependabot alerts cover them. */

export type Ecosystem = 'npm' | 'PyPI' | 'Go' | 'Packagist' | 'crates.io' | 'RubyGems' | 'Maven' | 'NuGet' | 'GitHub Actions';

export interface DirectDep {
  ecosystem: Ecosystem;
  name: string;
  /* Exact version, or null when only a range is known. */
  version: string | null;
  manifest: string;
}

export interface Runtime {
  tech: 'Node.js' | 'Python' | 'Go';
  version: string | null;
  file: string;
}

export interface RepoFindings {
  deps: DirectDep[];
  images: Array<{ ref: string; file: string }>;
  runtimes: Runtime[];
}

/* ------------------------------------------------------------------ */
/*  Which files to read                                                */
/* ------------------------------------------------------------------ */

const SKIP_DIR = /(^|\/)(node_modules|vendor|third_party|bower_components|\.yarn|dist|build|out|target|coverage|tests?|__tests__|spec|fixtures?|examples?|samples?|docs?|testdata|\.venv|venv)\//i;

const FILE_RULES: RegExp[] = [
  /(^|\/)package\.json$/, /(^|\/)package-lock\.json$/, /(^|\/)npm-shrinkwrap\.json$/, /(^|\/)pnpm-lock\.yaml$/, /(^|\/)yarn\.lock$/,
  /(^|\/)requirements[\w.-]*\.txt$/i, /(^|\/)pyproject\.toml$/, /(^|\/)poetry\.lock$/, /(^|\/)uv\.lock$/,
  /(^|\/)go\.mod$/,
  /(^|\/)composer\.json$/, /(^|\/)composer\.lock$/,
  /(^|\/)Cargo\.toml$/, /(^|\/)Cargo\.lock$/,
  /(^|\/)Gemfile$/, /(^|\/)Gemfile\.lock$/,
  /(^|\/)pom\.xml$/,
  /\.csproj$/i, /(^|\/)Directory\.Packages\.props$/,
  /(^|\/)Dockerfile[\w.-]*$/, /\.dockerfile$/i, /(^|\/)(docker-)?compose[\w.-]*\.ya?ml$/i,
  /(^|\/)\.nvmrc$/, /(^|\/)\.node-version$/, /(^|\/)\.python-version$/, /(^|\/)runtime\.txt$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/,
];

export function isRelevantPath(path: string): boolean {
  if (path.startsWith('.github/workflows/')) return FILE_RULES.some((r) => r.test(path));
  if (SKIP_DIR.test(path)) return false;
  return FILE_RULES.some((r) => r.test(path));
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

function join(dir: string, file: string): string {
  return dir ? `${dir}/${file}` : file;
}

function json(text: string | undefined): any {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const EXACT = /^=?\s*v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/;

/* "1.2.3" / "=1.2.3" / "v1.2.3" → "1.2.3"; ranges → null. */
export function exactVersion(spec: string | null | undefined): string | null {
  const m = String(spec ?? '').trim().match(EXACT);
  return m ? m[1] : null;
}

/* The lock file of the manifest's directory, else of a parent directory
   (workspaces keep one lock at the root). */
function nearest(files: Map<string, string>, dir: string, names: string[]): { path: string; text: string } | null {
  let d = dir;
  for (;;) {
    for (const n of names) {
      const p = join(d, n);
      const t = files.get(p);
      if (t !== undefined) return { path: p, text: t };
    }
    if (!d) return null;
    d = dirOf(d);
  }
}

/* ------------------------------------------------------------------ */
/*  npm                                                                */
/* ------------------------------------------------------------------ */

function npmLockVersion(lock: { path: string; text: string }, manifestDir: string, name: string, spec: string): string | null {
  const base = lock.path.split('/').pop()!;
  const lockDir = dirOf(lock.path);
  const rel = manifestDir === lockDir ? '' : manifestDir.slice(lockDir ? lockDir.length + 1 : 0);
  if (base === 'package-lock.json' || base === 'npm-shrinkwrap.json') {
    const j = json(lock.text);
    if (!j) return null;
    const pk = j.packages ?? {};
    const v = pk[`${rel ? `${rel}/` : ''}node_modules/${name}`]?.version ?? pk[`node_modules/${name}`]?.version ?? j.dependencies?.[name]?.version;
    return typeof v === 'string' && /^\d/.test(v) ? v : null;
  }
  if (base === 'pnpm-lock.yaml') return pnpmVersion(lock.text, rel || '.', name);
  if (base === 'yarn.lock') return yarnVersion(lock.text, name, spec);
  return null;
}

/* pnpm-lock.yaml: importers['.'].dependencies.<name>.version (v6+), or the
   older flat "dependencies:\n  name: 1.2.3". Line based (no YAML parser). */
export function pnpmVersion(text: string, importer: string, name: string): string | null {
  const lines = text.split(/\r?\n/);
  const quoted = (s: string) => s.replace(/^['"]|['"]$/g, '');
  let start = 0;
  let indent = 0;
  const imp = lines.findIndex((l) => /^importers:\s*$/.test(l));
  if (imp >= 0) {
    const at = lines.findIndex((l, i) => i > imp && /^ {2}\S/.test(l) && quoted(l.trim().replace(/:$/, '')) === importer);
    if (at < 0) return null;
    start = at + 1;
    indent = 4;
  }
  for (let i = start; i < lines.length; i++) {
    const l = lines[i];
    if (indent && l.trim() && !l.startsWith(' '.repeat(indent))) break;
    const m = l.match(/^(\s*)['"]?([^'":\s][^'":]*)['"]?:\s*(.*)$/);
    if (!m || m[1].length !== indent + 2 || quoted(m[2]) !== name) continue;
    if (m[3]) return cleanPnpm(m[3]);
    const v = lines.slice(i + 1, i + 4).map((x) => x.match(/^\s+version:\s*['"]?([^'"\s]+)/)?.[1]).find(Boolean);
    return v ? cleanPnpm(v) : null;
  }
  return null;
}

function cleanPnpm(v: string): string | null {
  const s = v.replace(/^['"]|['"]$/g, '').replace(/\(.*$/, '').replace(/^\//, '');
  const m = s.match(/(\d+\.\d+\.\d+(?:-[\w.]+)?)/);
  return m ? m[1] : null;
}

/* yarn.lock v1 ("version \"1.2.3\"") and berry ("version: 1.2.3"). */
export function yarnVersion(text: string, name: string, spec: string): string | null {
  const blocks = text.split(/\r?\n(?=\S)/);
  let fallback: string | null = null;
  for (const b of blocks) {
    const [header, ...rest] = b.split(/\r?\n/);
    const keys = header.replace(/:$/, '').split(/,\s*/).map((k) => k.trim().replace(/^"|"$/g, ''));
    if (!keys.some((k) => k.startsWith(`${name}@`))) continue;
    const v = rest.map((l) => l.match(/^\s+version:?\s+"?([^"\s]+)"?/)?.[1]).find(Boolean) ?? null;
    if (!v) continue;
    if (keys.includes(`${name}@${spec}`) || keys.includes(`${name}@npm:${spec}`)) return v;
    fallback ??= v;
  }
  return fallback;
}

function parseNpm(files: Map<string, string>, path: string, text: string, out: RepoFindings): void {
  const pkg = json(text);
  if (!pkg || typeof pkg !== 'object') return;
  const dir = dirOf(path);
  const lock = nearest(files, dir, ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock']);
  const deps: Record<string, unknown> = { ...(pkg.dependencies ?? {}), ...(pkg.optionalDependencies ?? {}) };
  for (const [name, raw] of Object.entries(deps)) {
    const spec = String(raw ?? '');
    if (/^(workspace:|file:|link:|portal:|git|github:|https?:)/.test(spec) || /^[\w-]+\/[\w.-]+(#.*)?$/.test(spec)) continue;
    const version = (lock && npmLockVersion(lock, dir, name, spec)) || exactVersion(spec);
    out.deps.push({ ecosystem: 'npm', name, version, manifest: path });
  }
  const engine = exactVersion(String(pkg.engines?.node ?? '').replace(/^[~^]/, ''));
  if (pkg.engines?.node) out.runtimes.push({ tech: 'Node.js', version: engine, file: path });
}

/* ------------------------------------------------------------------ */
/*  Python                                                             */
/* ------------------------------------------------------------------ */

export function pyName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, '-');
}

/* "Django[argon2]==5.0.1 ; python_version>'3'" → { django, 5.0.1 }. */
function pyRequirement(line: string): { name: string; version: string | null } | null {
  const l = line.replace(/\s+#.*$/, '').split(';')[0].trim();
  if (!l || l.startsWith('#') || l.startsWith('-') || /^(git\+|https?:|\.|\/)/.test(l)) return null;
  const m = l.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*(.*)$/);
  if (!m) return null;
  const pin = m[3].match(/^===?\s*([\w.+!-]+)\s*$/);
  return { name: pyName(m[1]), version: pin ? pin[1] : null };
}

function pyLockVersions(text: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!text) return out;
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const n = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
    const v = block.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    if (n && v) out.set(pyName(n), v);
  }
  return out;
}

/* A TOML table's body (up to the next [header]). */
function tomlTable(text: string, header: string): string | null {
  const re = new RegExp(`^\\[${header.replace(/[.]/g, '\\.')}\\]\\s*$`, 'm');
  const m = re.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const end = rest.search(/^\[/m);
  return end < 0 ? rest : rest.slice(0, end);
}

/* A TOML array value spanning lines: key = [ "a", "b" ]. */
function tomlArray(body: string, key: string): string[] {
  const m = body.match(new RegExp(`^${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm'));
  if (!m) return [];
  return Array.from(m[1].matchAll(/"([^"]*)"|'([^']*)'/g)).map((x) => x[1] ?? x[2]);
}

function parsePython(files: Map<string, string>, path: string, text: string, out: RepoFindings): void {
  const dir = dirOf(path);
  const lock = pyLockVersions((nearest(files, dir, ['poetry.lock', 'uv.lock']) ?? undefined)?.text);
  const add = (r: { name: string; version: string | null } | null) => {
    if (!r || r.name === 'python') return;
    out.deps.push({ ecosystem: 'PyPI', name: r.name, version: lock.get(r.name) ?? r.version, manifest: path });
  };
  if (/requirements[\w.-]*\.txt$/i.test(path)) {
    if (/(^|[/_.-])(dev|test|tests|lint|docs?)([_.-]|\.txt$)/i.test(path.split('/').pop()!)) return;
    for (const line of text.split(/\r?\n/)) add(pyRequirement(line));
    return;
  }
  /* pyproject.toml: PEP 621 [project] dependencies, or Poetry. */
  const project = tomlTable(text, 'project');
  if (project) for (const req of tomlArray(project, 'dependencies')) add(pyRequirement(req));
  const poetry = tomlTable(text, 'tool.poetry.dependencies');
  if (poetry) {
    for (const m of poetry.matchAll(/^([A-Za-z0-9][\w.-]*)\s*=\s*(?:"([^"]*)"|\{([^}]*)\})/gm)) {
      const spec = m[2] ?? m[3]?.match(/version\s*=\s*"([^"]*)"/)?.[1] ?? '';
      add({ name: pyName(m[1]), version: exactVersion(spec) });
    }
  }
}

/* ------------------------------------------------------------------ */
/*  Go                                                                 */
/* ------------------------------------------------------------------ */

function parseGoMod(path: string, text: string, out: RepoFindings): void {
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^require\s*\($/.test(line)) { inBlock = true; continue; }
    if (inBlock && line === ')') { inBlock = false; continue; }
    const body = inBlock ? line : line.match(/^require\s+(.*)$/)?.[1];
    if (!body || /\/\/\s*indirect/.test(body)) continue;
    const m = body.match(/^(\S+)\s+v(\d+\.\d+\.\d+[\w.+-]*)/);
    if (m) out.deps.push({ ecosystem: 'Go', name: m[1], version: m[2].replace(/\+incompatible$/, ''), manifest: path });
  }
  const toolchain = text.match(/^toolchain\s+go(\d+\.\d+(?:\.\d+)?)/m)?.[1];
  const go = text.match(/^go\s+(\d+\.\d+(?:\.\d+)?)/m)?.[1];
  if (toolchain || go) out.runtimes.push({ tech: 'Go', version: toolchain ?? go ?? null, file: path });
}

/* ------------------------------------------------------------------ */
/*  PHP (Composer), Rust (Cargo), Ruby (Bundler)                        */
/* ------------------------------------------------------------------ */

function parseComposer(files: Map<string, string>, path: string, text: string, out: RepoFindings): void {
  const j = json(text);
  if (!j) return;
  const lock = json(files.get(join(dirOf(path), 'composer.lock')));
  const locked = new Map<string, string>((lock?.packages ?? []).map((p: any) => [String(p?.name).toLowerCase(), String(p?.version ?? '').replace(/^v/, '')]));
  for (const [name, spec] of Object.entries(j.require ?? {})) {
    if (!name.includes('/')) continue; // php, ext-*, lib-*, composer-*
    const n = name.toLowerCase();
    out.deps.push({ ecosystem: 'Packagist', name: n, version: (locked.get(n) || exactVersion(String(spec))) ?? null, manifest: path });
  }
}

function parseCargo(files: Map<string, string>, path: string, text: string, out: RepoFindings): void {
  const lockText = files.get(join(dirOf(path), 'Cargo.lock')) ?? (nearest(files, dirOf(path), ['Cargo.lock'])?.text);
  const locked = pyLockVersionsRaw(lockText);
  const body = tomlTable(text, 'dependencies') ?? '';
  const names = new Set<string>();
  for (const m of body.matchAll(/^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|\{([^}]*)\})/gm)) {
    names.add(m[1]);
    const spec = m[2] ?? m[3]?.match(/version\s*=\s*"([^"]*)"/)?.[1] ?? '';
    if (m[3] && /\b(path|git)\s*=/.test(m[3])) continue;
    out.deps.push({ ecosystem: 'crates.io', name: m[1], version: locked.get(m[1]) ?? exactVersion(spec), manifest: path });
  }
  /* [dependencies.foo] tables */
  for (const m of text.matchAll(/^\[dependencies\.([A-Za-z0-9_-]+)\]\s*$/gm)) {
    if (names.has(m[1])) continue;
    out.deps.push({ ecosystem: 'crates.io', name: m[1], version: locked.get(m[1]) ?? null, manifest: path });
  }
}

/* Cargo.lock keeps names as written (no PyPI normalisation). */
function pyLockVersionsRaw(text: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!text) return out;
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const n = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
    const v = block.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
    if (n && v && !out.has(n)) out.set(n, v);
  }
  return out;
}

function parseGemfile(files: Map<string, string>, path: string, text: string, out: RepoFindings): void {
  const lock = files.get(join(dirOf(path), 'Gemfile.lock'));
  if (lock) {
    const specs = new Map<string, string>();
    for (const m of lock.matchAll(/^ {4}([A-Za-z0-9_.-]+) \(([^)]+)\)\s*$/gm)) if (!specs.has(m[1])) specs.set(m[1], m[2].split('-')[0]);
    const deps = lock.split(/^DEPENDENCIES\s*$/m)[1]?.split(/^\S/m)[0] ?? '';
    for (const m of deps.matchAll(/^ {2}([A-Za-z0-9_.-]+)/gm)) {
      out.deps.push({ ecosystem: 'RubyGems', name: m[1], version: specs.get(m[1]) ?? null, manifest: path });
    }
    return;
  }
  /* No lock: gems outside development/test groups, exact pins only. */
  let group = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^group\b.*\b(development|test)\b.*\bdo\b/.test(line)) { group++; continue; }
    if (group && line === 'end') { group--; continue; }
    if (group) continue;
    const m = line.match(/^gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/);
    if (m) out.deps.push({ ecosystem: 'RubyGems', name: m[1], version: exactVersion(m[2]), manifest: path });
  }
}

/* ------------------------------------------------------------------ */
/*  Java (Maven) and .NET (NuGet)                                      */
/* ------------------------------------------------------------------ */

function xmlTag(block: string, tag: string): string | null {
  return block.match(new RegExp(`<${tag}>\\s*([^<]*?)\\s*</${tag}>`))?.[1] ?? null;
}

function parsePom(path: string, text: string, out: RepoFindings): void {
  const clean = text.replace(/<!--[\s\S]*?-->/g, '');
  const props = new Map<string, string>();
  const propsBlock = clean.match(/<properties>([\s\S]*?)<\/properties>/)?.[1] ?? '';
  for (const m of propsBlock.matchAll(/<([\w.-]+)>\s*([^<]*?)\s*<\/\1>/g)) props.set(m[1], m[2]);
  const projectVersion = xmlTag(clean.replace(/<parent>[\s\S]*?<\/parent>/, '').replace(/<dependencies>[\s\S]*$/, ''), 'version');
  if (projectVersion) props.set('project.version', projectVersion);
  /* Only <dependencies> outside <dependencyManagement> (those are declared, not used). */
  const body = clean.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '');
  for (const deps of body.matchAll(/<dependencies>([\s\S]*?)<\/dependencies>/g)) {
    for (const d of deps[1].matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
      const scope = xmlTag(d[1], 'scope');
      if (scope === 'test' || scope === 'provided' || scope === 'system') continue;
      const g = xmlTag(d[1], 'groupId');
      const a = xmlTag(d[1], 'artifactId');
      if (!g || !a) continue;
      let v = xmlTag(d[1], 'version');
      if (v) v = v.replace(/\$\{([^}]+)\}/g, (_, k) => props.get(k) ?? `\${${k}}`);
      out.deps.push({ ecosystem: 'Maven', name: `${g}:${a}`, version: v && !v.includes('${') && /^\d/.test(v) && !/[[(,]/.test(v) ? v : null, manifest: path });
    }
  }
}

function parseNuget(files: Map<string, string>, path: string, text: string, out: RepoFindings): void {
  if (/Directory\.Packages\.props$/.test(path)) return; // read through the projects
  const central = nearest(files, dirOf(path), ['Directory.Packages.props'])?.text ?? '';
  const centralVersions = new Map<string, string>();
  for (const m of central.matchAll(/<PackageVersion\s+Include="([^"]+)"\s+Version="([^"]+)"/g)) centralVersions.set(m[1].toLowerCase(), m[2]);
  for (const m of text.matchAll(/<PackageReference\s+([^>]*?)(\/>|>([\s\S]*?)<\/PackageReference>)/g)) {
    const name = m[1].match(/Include="([^"]+)"/)?.[1];
    if (!name) continue;
    const v = m[1].match(/Version="([^"]+)"/)?.[1] ?? m[3]?.match(/<Version>([^<]+)<\/Version>/)?.[1] ?? centralVersions.get(name.toLowerCase()) ?? null;
    out.deps.push({ ecosystem: 'NuGet', name, version: v && /^\d+(\.\d+)+([-+][\w.-]+)?$/.test(v) ? v : null, manifest: path });
  }
}

/* ------------------------------------------------------------------ */
/*  Containers, runtimes, workflows                                    */
/* ------------------------------------------------------------------ */

function parseDockerfile(path: string, text: string, out: RepoFindings): void {
  const args = new Map<string, string>();
  const stages = new Set<string>();
  const joined = text.replace(/\\\r?\n/g, ' ');
  for (const raw of joined.split(/\r?\n/)) {
    const line = raw.trim();
    const arg = line.match(/^ARG\s+(\w+)=["']?([^"'\s]+)["']?/i);
    if (arg) { args.set(arg[1], arg[2]); continue; }
    const from = line.match(/^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i);
    if (!from) continue;
    const ref = from[1].replace(/\$\{?(\w+)(?::-([^}]*))?\}?/g, (_, k, d) => args.get(k) ?? d ?? '');
    if (from[2]) stages.add(from[2].toLowerCase());
    if (!ref || ref === 'scratch' || stages.has(ref.toLowerCase()) || ref.includes('$')) continue;
    out.images.push({ ref, file: path });
  }
}

function parseCompose(path: string, text: string, out: RepoFindings): void {
  for (const m of text.matchAll(/^\s+image:\s*["']?([^"'\s#]+)["']?/gm)) {
    if (!m[1].includes('$')) out.images.push({ ref: m[1], file: path });
  }
}

function parseRuntimeFile(path: string, text: string, out: RepoFindings): void {
  const first = text.trim().split(/\r?\n/)[0]?.trim() ?? '';
  const name = path.split('/').pop()!;
  if (name === '.nvmrc' || name === '.node-version') {
    const v = first.match(/^v?(\d+(?:\.\d+){0,2})$/)?.[1];
    out.runtimes.push({ tech: 'Node.js', version: v && v.split('.').length === 3 ? v : null, file: path });
  } else if (name === '.python-version') {
    const v = first.match(/^(\d+\.\d+(?:\.\d+)?)/)?.[1];
    out.runtimes.push({ tech: 'Python', version: v ?? null, file: path });
  } else if (name === 'runtime.txt') {
    const v = first.match(/^python-(\d+\.\d+(?:\.\d+)?)/)?.[1];
    if (v) out.runtimes.push({ tech: 'Python', version: v, file: path });
  }
}

function parseWorkflow(path: string, text: string, out: RepoFindings): void {
  for (const m of text.matchAll(/^\s*-?\s*uses:\s*["']?([^"'\s#]+)["']?/gm)) {
    const ref = m[1];
    if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
    const at = ref.lastIndexOf('@');
    if (at < 0) continue;
    const [owner, repo] = ref.slice(0, at).split('/');
    if (!owner || !repo) continue;
    const v = ref.slice(at + 1).match(/^v?(\d+\.\d+\.\d+)$/)?.[1] ?? null;
    out.deps.push({ ecosystem: 'GitHub Actions', name: `${owner}/${repo}`, version: v, manifest: path });
  }
}

/* ------------------------------------------------------------------ */
/*  Entry point                                                        */
/* ------------------------------------------------------------------ */

/* `files`: path → content of every relevant file of one repository. */
export function analyzeRepository(files: Map<string, string>): RepoFindings {
  const out: RepoFindings = { deps: [], images: [], runtimes: [] };
  for (const [path, text] of files) {
    const name = path.split('/').pop()!;
    try {
      if (name === 'package.json') parseNpm(files, path, text, out);
      else if (/^requirements[\w.-]*\.txt$/i.test(name) || name === 'pyproject.toml') parsePython(files, path, text, out);
      else if (name === 'go.mod') parseGoMod(path, text, out);
      else if (name === 'composer.json') parseComposer(files, path, text, out);
      else if (name === 'Cargo.toml') parseCargo(files, path, text, out);
      else if (name === 'Gemfile') parseGemfile(files, path, text, out);
      else if (name === 'pom.xml') parsePom(path, text, out);
      else if (/\.csproj$/i.test(name)) parseNuget(files, path, text, out);
      else if (/^Dockerfile/.test(name) || /\.dockerfile$/i.test(name)) parseDockerfile(path, text, out);
      else if (/^(docker-)?compose[\w.-]*\.ya?ml$/i.test(name)) parseCompose(path, text, out);
      else if (path.startsWith('.github/workflows/')) parseWorkflow(path, text, out);
      else parseRuntimeFile(path, text, out);
    } catch {
      /* One odd file must not lose the rest of the repository. */
    }
  }
  /* One entry per package: the first exact version wins. */
  const byKey = new Map<string, DirectDep>();
  for (const d of out.deps) {
    const k = `${d.ecosystem}|${d.name}`;
    const prev = byKey.get(k);
    if (!prev || (!prev.version && d.version)) byKey.set(k, d);
  }
  out.deps = Array.from(byKey.values());
  return out;
}
