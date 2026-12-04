import { describe, expect, it } from 'vitest';
import { createVerify, generateKeyPairSync } from 'crypto';
import { analyzeRepository, exactVersion, isRelevantPath, pnpmVersion, yarnVersion } from '../services/github/manifests';
import { appJwt } from '../services/github/client';
import { technologiesOf } from '../useCases/syncGithub';
import { buildMatcher, matchArticlesToStack } from '../services/techMatcher';
import { osvSupported } from '../services/vuln/osv';

const files = (o: Record<string, string>) => new Map(Object.entries(o));
const dep = (f: ReturnType<typeof analyzeRepository>, name: string) => f.deps.find((d) => d.name === name);

describe('GitHub: which files are read', () => {
  it('keeps manifests, lock files, Dockerfiles, runtimes and workflows; skips vendored and test trees', () => {
    for (const p of ['package.json', 'api/package-lock.json', 'requirements.txt', 'svc/go.mod', 'Dockerfile', 'deploy/Dockerfile.prod',
      'docker-compose.yml', 'compose.prod.yaml', '.nvmrc', 'src/App/App.csproj', 'pom.xml', '.github/workflows/ci.yml', 'Gemfile.lock']) {
      expect(isRelevantPath(p), p).toBe(true);
    }
    for (const p of ['node_modules/x/package.json', 'vendor/a/composer.json', 'tests/fixtures/package.json', 'docs/requirements.txt',
      'examples/demo/package.json', 'README.md', 'src/index.ts', '.github/dependabot.yml']) {
      expect(isRelevantPath(p), p).toBe(false);
    }
  });

  it('reads exact versions only', () => {
    expect(exactVersion('1.2.3')).toBe('1.2.3');
    expect(exactVersion('=1.2.3')).toBe('1.2.3');
    expect(exactVersion('v2.0.0-rc.1')).toBe('2.0.0-rc.1');
    expect(exactVersion('^1.2.3')).toBeNull();
    expect(exactVersion('>=1 <2')).toBeNull();
    expect(exactVersion('latest')).toBeNull();
  });
});

describe('GitHub: npm', () => {
  it('takes direct production dependencies with the version from package-lock.json', () => {
    const f = analyzeRepository(files({
      'package.json': JSON.stringify({
        dependencies: { express: '^4.18.0', '@nestjs/core': '~10.0.0', local: 'file:../local', gh: 'user/repo', ws: 'workspace:*' },
        optionalDependencies: { fsevents: '2.3.3' },
        devDependencies: { vitest: '^2.0.0' },
        engines: { node: '>=20' },
      }),
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: { 'node_modules/express': { version: '4.21.2' }, 'node_modules/@nestjs/core': { version: '10.0.5' } },
      }),
    }));
    expect(f.deps.map((d) => d.name).sort()).toEqual(['@nestjs/core', 'express', 'fsevents']);
    expect(dep(f, 'express')).toMatchObject({ ecosystem: 'npm', version: '4.21.2', manifest: 'package.json' });
    expect(dep(f, '@nestjs/core')?.version).toBe('10.0.5');
    expect(dep(f, 'fsevents')?.version).toBe('2.3.3');
    expect(f.runtimes).toEqual([{ tech: 'Node.js', version: null, file: 'package.json' }]);
  });

  it('finds the root lock of a workspace package', () => {
    const f = analyzeRepository(files({
      'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.1.0', react: '^19' } }),
      'package-lock.json': JSON.stringify({ packages: { 'apps/web/node_modules/next': { version: '15.1.7' }, 'node_modules/react': { version: '19.0.0' } } }),
    }));
    expect(dep(f, 'next')?.version).toBe('15.1.7');
    expect(dep(f, 'react')?.version).toBe('19.0.0');
  });

  it('reads pnpm and yarn locks', () => {
    const pnpm = [
      "lockfileVersion: '9.0'",
      'importers:',
      '  .:',
      '    dependencies:',
      '      express:',
      '        specifier: ^4.18.0',
      '        version: 4.21.2',
      "      '@scope/pkg':",
      '        specifier: 1.x',
      '        version: 1.4.0(react@19.0.0)',
      '  packages/other:',
      '    dependencies:',
      '      express:',
      '        specifier: ^4.0.0',
      '        version: 4.17.1',
    ].join('\n');
    expect(pnpmVersion(pnpm, '.', 'express')).toBe('4.21.2');
    expect(pnpmVersion(pnpm, '.', '@scope/pkg')).toBe('1.4.0');
    expect(pnpmVersion(pnpm, 'packages/other', 'express')).toBe('4.17.1');
    expect(pnpmVersion(pnpm, '.', 'missing')).toBeNull();

    const yarn1 = [
      '# yarn lockfile v1',
      '',
      'express@^4.17.0, express@^4.18.0:',
      '  version "4.21.2"',
      '  resolved "https://registry.yarnpkg.com/express/-/express-4.21.2.tgz"',
      '',
      '"@babel/core@^7.0.0":',
      '  version "7.26.0"',
    ].join('\n');
    expect(yarnVersion(yarn1, 'express', '^4.18.0')).toBe('4.21.2');
    expect(yarnVersion(yarn1, '@babel/core', '^7.0.0')).toBe('7.26.0');
    const berry = '"lodash@npm:^4.17.21":\n  version: 4.17.21\n  resolution: "lodash@npm:4.17.21"\n';
    expect(yarnVersion(berry, 'lodash', '^4.17.21')).toBe('4.17.21');
  });
});

describe('GitHub: other ecosystems', () => {
  it('Python: requirements pins, pyproject (PEP 621 and Poetry) with poetry.lock; dev requirement files skipped', () => {
    const f = analyzeRepository(files({
      'requirements.txt': 'Django[argon2]==5.0.1 ; python_version > "3.10"\nrequests>=2.31\n# comment\n-r base.txt\ngit+https://x/y.git\n',
      'requirements-dev.txt': 'pytest==8.0.0\n',
      'svc/pyproject.toml': '[project]\nname = "svc"\ndependencies = [\n  "fastapi>=0.110",\n  "Pydantic_Core==2.16.3",\n]\n\n[tool.poetry.dependencies]\npython = "^3.12"\nuvicorn = { version = "0.29.0", extras = ["standard"] }\n',
      'svc/poetry.lock': '[[package]]\nname = "fastapi"\nversion = "0.110.2"\n\n[[package]]\nname = "uvicorn"\nversion = "0.29.0"\n',
    }));
    expect(dep(f, 'django')).toMatchObject({ ecosystem: 'PyPI', version: '5.0.1' });
    expect(dep(f, 'requests')?.version).toBeNull();
    expect(dep(f, 'pytest')).toBeUndefined();
    expect(dep(f, 'fastapi')?.version).toBe('0.110.2');
    expect(dep(f, 'pydantic-core')?.version).toBe('2.16.3');
    expect(dep(f, 'uvicorn')?.version).toBe('0.29.0');
    expect(dep(f, 'python')).toBeUndefined();
  });

  it('Go: direct requires only, plus the toolchain', () => {
    const f = analyzeRepository(files({
      'go.mod': 'module example.com/app\n\ngo 1.22\n\ntoolchain go1.22.5\n\nrequire github.com/gin-gonic/gin v1.10.0\n\nrequire (\n\tgolang.org/x/crypto v0.31.0\n\tgithub.com/bytedance/sonic v1.11.6 // indirect\n\tgithub.com/old/lib v2.0.0+incompatible\n)\n',
    }));
    expect(f.deps.map((d) => `${d.name}@${d.version}`).sort()).toEqual([
      'github.com/gin-gonic/gin@1.10.0', 'github.com/old/lib@2.0.0', 'golang.org/x/crypto@0.31.0',
    ]);
    expect(f.runtimes).toEqual([{ tech: 'Go', version: '1.22.5', file: 'go.mod' }]);
  });

  it('Composer, Cargo and Bundler with their locks', () => {
    const f = analyzeRepository(files({
      'composer.json': JSON.stringify({ require: { php: '^8.2', 'ext-json': '*', 'laravel/framework': '^11.0', 'Guzzlehttp/Guzzle': '7.9.2' } }),
      'composer.lock': JSON.stringify({ packages: [{ name: 'laravel/framework', version: 'v11.31.0' }] }),
      'Cargo.toml': '[package]\nname = "x"\n\n[dependencies]\nserde = "1.0"\ntokio = { version = "1.38", features = ["full"] }\nlocal = { path = "../local" }\n\n[dev-dependencies]\ncriterion = "0.5"\n\n[dependencies.reqwest]\nversion = "0.12"\n',
      'Cargo.lock': '[[package]]\nname = "serde"\nversion = "1.0.210"\n\n[[package]]\nname = "tokio"\nversion = "1.38.1"\n',
      'Gemfile': "source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\n",
      'Gemfile.lock': 'GEM\n  remote: https://rubygems.org/\n  specs:\n    rails (7.1.3.4)\n      actionpack (= 7.1.3.4)\n    actionpack (7.1.3.4)\n    nokogiri (1.16.7-x86_64-linux)\n\nPLATFORMS\n  x86_64-linux\n\nDEPENDENCIES\n  nokogiri\n  rails (~> 7.1)\n\nBUNDLED WITH\n   2.5.11\n',
    }));
    expect(dep(f, 'laravel/framework')).toMatchObject({ ecosystem: 'Packagist', version: '11.31.0' });
    expect(dep(f, 'guzzlehttp/guzzle')?.version).toBe('7.9.2');
    expect(dep(f, 'php')).toBeUndefined();
    expect(dep(f, 'serde')).toMatchObject({ ecosystem: 'crates.io', version: '1.0.210' });
    expect(dep(f, 'tokio')?.version).toBe('1.38.1');
    expect(dep(f, 'reqwest')?.version).toBeNull();
    expect(dep(f, 'local')).toBeUndefined();
    expect(dep(f, 'criterion')).toBeUndefined();
    expect(dep(f, 'rails')).toMatchObject({ ecosystem: 'RubyGems', version: '7.1.3.4' });
    expect(dep(f, 'nokogiri')?.version).toBe('1.16.7');
    expect(dep(f, 'actionpack')).toBeUndefined();
  });

  it('Maven (properties resolved, test scope and dependencyManagement skipped) and NuGet', () => {
    const f = analyzeRepository(files({
      'pom.xml': `<project><version>1.0.0</version>
        <properties><spring.version>6.1.14</spring.version></properties>
        <dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>managed</artifactId><version>9</version></dependency></dependencies></dependencyManagement>
        <dependencies>
          <dependency><groupId>org.springframework</groupId><artifactId>spring-core</artifactId><version>\${spring.version}</version></dependency>
          <dependency><groupId>org.apache.logging.log4j</groupId><artifactId>log4j-core</artifactId><version>2.14.1</version></dependency>
          <dependency><groupId>junit</groupId><artifactId>junit</artifactId><version>4.13.2</version><scope>test</scope></dependency>
          <dependency><groupId>com.x</groupId><artifactId>parent-managed</artifactId></dependency>
        </dependencies></project>`,
      'src/Api/Api.csproj': '<Project><ItemGroup><PackageReference Include="Newtonsoft.Json" Version="13.0.1" /><PackageReference Include="Serilog"><Version>3.1.1</Version></PackageReference><PackageReference Include="Central" /></ItemGroup></Project>',
      'Directory.Packages.props': '<Project><ItemGroup><PackageVersion Include="Central" Version="2.0.0" /></ItemGroup></Project>',
    }));
    expect(dep(f, 'org.springframework:spring-core')).toMatchObject({ ecosystem: 'Maven', version: '6.1.14' });
    expect(dep(f, 'org.apache.logging.log4j:log4j-core')?.version).toBe('2.14.1');
    expect(dep(f, 'junit:junit')).toBeUndefined();
    expect(dep(f, 'x:managed')).toBeUndefined();
    expect(dep(f, 'com.x:parent-managed')?.version).toBeNull();
    expect(dep(f, 'Newtonsoft.Json')).toMatchObject({ ecosystem: 'NuGet', version: '13.0.1' });
    expect(dep(f, 'Serilog')?.version).toBe('3.1.1');
    expect(dep(f, 'Central')?.version).toBe('2.0.0');
  });

  it('Dockerfiles (ARG defaults, build stages), compose images, runtime files and workflow actions', () => {
    const f = analyzeRepository(files({
      'Dockerfile': 'ARG NODE=24.11.1\nFROM node:${NODE}-alpine AS build\nRUN npm ci\nFROM build AS test\nFROM --platform=linux/amd64 nginx:1.27.3\nCOPY --from=build /app /usr/share/nginx/html\n',
      'docker-compose.yml': 'services:\n  db:\n    image: postgres:16.4\n  cache:\n    image: "redis:${REDIS_TAG}"\n',
      '.nvmrc': 'v24.11.1\n',
      '.python-version': '3.12.4\n',
      '.github/workflows/ci.yml': 'jobs:\n  b:\n    steps:\n      - uses: actions/checkout@v4\n      - uses: tj-actions/changed-files@v45.0.1\n      - uses: ./local-action\n      - uses: docker://alpine:3\n      - uses: github/codeql-action/init@v3.27.0\n',
    }));
    expect(f.images.map((i) => i.ref).sort()).toEqual(['nginx:1.27.3', 'node:24.11.1-alpine', 'postgres:16.4']);
    expect(f.runtimes).toEqual(expect.arrayContaining([
      { tech: 'Node.js', version: '24.11.1', file: '.nvmrc' },
      { tech: 'Python', version: '3.12.4', file: '.python-version' },
    ]));
    expect(dep(f, 'actions/checkout')).toMatchObject({ ecosystem: 'GitHub Actions', version: null });
    expect(dep(f, 'tj-actions/changed-files')?.version).toBe('45.0.1');
    expect(dep(f, 'github/codeql-action')?.version).toBe('3.27.0');

    const techs = technologiesOf(f);
    const t = (name: string) => techs.find((x) => x.tech === name);
    expect(t('Node.js')).toMatchObject({ version: '24.11.1', library: false, category: 'Runtime' });
    expect(t('nginx')?.version).toBe('1.27.3');
    expect(t('PostgreSQL')?.version).toBe('16.4');
    expect(t('Python')?.version).toBe('3.12.4');
    expect(t('tj-actions/changed-files (GitHub Actions)')).toMatchObject({ category: 'Library (GitHub Actions)', package: 'GitHub Actions|tj-actions/changed-files|45.0.1' });
    expect(t('actions/checkout (GitHub Actions)')?.package).toBeNull();
  });

  it('survives a broken manifest', () => {
    const f = analyzeRepository(files({ 'package.json': '{ not json', 'requirements.txt': 'flask==3.0.3\n' }));
    expect(f.deps.map((d) => d.name)).toEqual(['flask']);
  });
});

describe('GitHub: verdicts and news matching for libraries', () => {
  it('sends language ecosystems to OSV', () => {
    expect(osvSupported('npm|express|4.21.2')).toBe(true);
    expect(osvSupported('PyPI|django|5.0.1')).toBe(true);
    expect(osvSupported('GitHub Actions|tj-actions/changed-files|45.0.1')).toBe(true);
    expect(osvSupported('Debian:13|openssh|1:10.0p1-7')).toBe(true);
    expect(osvSupported('rpm|openssh|9.6p1-1.el9')).toBe(false);
    expect(osvSupported('npm')).toBe(false);
  });

  it('only matches a library when the article talks about packages', () => {
    const stack = [{ id: 1, technology: 'express (npm)', category: 'Library (npm)', vendor: 'npm' }];
    const a = (title: string, summary = '') => ({ id: title, title, summary, category: 'VULNERABILITY' });
    const hits = matchArticlesToStack([
      a('American Express discloses data breach'),
      a('Critical flaw in the express npm package allows request smuggling'),
      a('Open redirect in Express.js web framework', 'The popular Node.js library fixed CVE-2026-1234.'),
    ], stack).map((m) => m.article.id);
    expect(hits).toEqual(expect.arrayContaining(['Critical flaw in the express npm package allows request smuggling', 'Open redirect in Express.js web framework']));
    expect(hits).not.toContain('American Express discloses data breach');

    const go = buildMatcher({ technology: 'github.com/gin-gonic/gin', category: 'Library (Go)' });
    expect(go.patterns.some((p) => p.test('a bug in github.com/gin-gonic/gin'))).toBe(true);
    const maven = buildMatcher({ technology: 'org.apache.logging.log4j:log4j-core', category: 'Library (Maven)' });
    expect(maven.patterns.some((p) => p.test('log4j-core 2.14 rce'))).toBe(true);
    /* A plain stack row keeps matching on its own. */
    expect(buildMatcher({ technology: 'Express' }).requires).toBeUndefined();
  });
});

describe('GitHub App authentication', () => {
  it('signs a short RS256 JWT with the app id as issuer', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const jwt = appJwt('123456', pem, 1_800_000_000);
    const [h, p, s] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(JSON.parse(Buffer.from(p, 'base64url').toString())).toEqual({ iat: 1_800_000_000 - 60, exp: 1_800_000_000 + 540, iss: '123456' });
    const v = createVerify('RSA-SHA256');
    v.update(`${h}.${p}`);
    expect(v.verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });
});
