#!/usr/bin/env node
/**
 * Adapter-isolation & zero-runtime-dependency verifier for Rewind core packages.
 *
 * Enforces AGENTS.md Invariant #7:
 *  - Zero vendor/framework tokens in `packages/core-*` and `packages/evidence-engine`.
 *  - Zero runtime `dependencies` in `packages/core-model/package.json`.
 *  - Zero `@rewind/adapter-*` dependencies in `packages/core-*` and `packages/evidence-engine` `package.json`.
 *  - Zero `node:*` / bare Node builtin or `@rewind/adapter-*` imports in `packages/core-*\/src/` and `packages/evidence-engine/src/`.
 */

import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import process from 'node:process';

const ROOT_DIR = process.cwd();
const PACKAGES_DIR = path.join(ROOT_DIR, 'packages');

const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
]);
const SKIPPED_DIRS = new Set(['dist', 'node_modules', '.git']);

const FORBIDDEN_TOKENS = [
  'nextjs',
  'next.js',
  'tauri',
  'tempo',
  'loki',
  'dynatrace',
  'splunk',
  'datadog',
  'grafana',
  'express',
  'playwright',
  'firebase',
  'firestore',
  'resend',
  'vercel',
  'vite',
  'react',
  'vue',
  'angular',
  'svelte',
  'apollo',
  'jaeger',
  'gin',
  'chi',
  'echo',
  'fiber',
  'gorilla',
  'grpc',
  'gorm',
  'sqlx',
  'pgx',
  'openfeature',
  'unleash',
  'launchdarkly',
  'honeycomb',
  'newrelic',
  'signoz',
  'sentry',
  'zipkin',
  'otlp',
];

const FORBIDDEN_TOKEN_SET = new Set(FORBIDDEN_TOKENS);

const FORBIDDEN_PATTERN = new RegExp(
  `\\b(?:${FORBIDDEN_TOKENS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`,
  'gi',
);

function findCamelOrSnakeForbiddenTokens(line) {
  const hits = [];
  const identifiers = line.match(/[A-Za-z0-9_]+/g) ?? [];
  for (const ident of identifiers) {
    if (FORBIDDEN_TOKEN_SET.has(ident.toLowerCase())) {
      continue;
    }
    const parts = ident
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[_\s]+/);
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (FORBIDDEN_TOKEN_SET.has(lower)) {
        hits.push(`${ident} (${lower})`);
      }
    }
  }
  return hits;
}

const BARE_NODE_BUILTINS = [
  ...new Set(
    builtinModules
      .map((name) =>
        name.startsWith('node:') ? name.slice('node:'.length) : name,
      )
      .filter((name) => name.length > 0 && !name.startsWith('_')),
  ),
].sort((a, b) => b.length - a.length);

const BARE_NODE_BUILTIN_SET = new Set(BARE_NODE_BUILTINS);

/**
 * Strip `//` and `/* ... *\/` comments outside string literals while preserving
 * line breaks so regex match offsets map cleanly to 1-based line numbers.
 * @param {string} source
 * @returns {string}
 */
function stripCommentsPreservingLines(source) {
  let out = '';
  let i = 0;
  let quote = '';

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (quote !== '') {
      out += ch;
      if (ch === '\\' && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = '';
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      out += '  ';
      i += 2;
      while (i < source.length && source[i] !== '\n') {
        out += source[i] === '\r' ? '\r' : ' ';
        i += 1;
      }
      continue;
    }

    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length) {
        if (source[i] === '*' && source[i + 1] === '/') {
          out += '  ';
          i += 2;
          break;
        }
        out += source[i] === '\n' || source[i] === '\r' ? source[i] : ' ';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

const MODULE_SPECIFIER_PATTERNS = [
  /\b(?:import|export)\b(?:\s+type\b)?[^;'"`{}]*(?:\{[^}]*\}[^;'"`{}]*)?\bfrom\s*(['"`])([^'"`\r\n]+)\1/g,
  /\bimport\s+(['"`])([^'"`\r\n]+)\1/g,
  /\bimport\s*\(\s*(['"`])([^'"`]+)\1/g,
  /\brequire\s*\(\s*(['"`])([^'"`]+)\1/g,
  /\bprocess\s*\.\s*getBuiltinModule\s*\(\s*(['"`])([^'"`]+)\1/g,
];

function isNodeBuiltinSpecifier(specifier) {
  return (
    specifier.startsWith('node:') || BARE_NODE_BUILTIN_SET.has(specifier)
  );
}

function isAdapterSpecifier(specifier) {
  return specifier.startsWith('@rewind/adapter-');
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text[i] === '\n') {
      line += 1;
    }
  }
  return line;
}

/**
 * Recursively collect files with matching extensions under `dir`.
 * @param {string} dir
 * @param {Set<string>} extensions
 * @returns {string[]}
 */
function collectFiles(dir, extensions) {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (SKIPPED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(fullPath, extensions));
    } else if (entry.isFile() && extensions.has(path.extname(entry.name))) {
      results.push(fullPath);
    }
  }
  return results;
}

/** @type {string[]} */
const violations = [];
let scannedFilesCount = 0;

if (fs.existsSync(PACKAGES_DIR)) {
  const pkgEntries = fs.readdirSync(PACKAGES_DIR, { withFileTypes: true });
  pkgEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of pkgEntries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (!entry.name.startsWith('core-') && entry.name !== 'evidence-engine') {
      continue;
    }

    const targetDir = path.join(PACKAGES_DIR, entry.name);
    const files = collectFiles(targetDir, SCANNED_EXTENSIONS);

    for (const filePath of files) {
      scannedFilesCount += 1;
      const relPath = path.relative(ROOT_DIR, filePath);
      const content = fs.readFileSync(filePath, 'utf8');
      const lines = content.split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        const lineViolations = new Set();
        FORBIDDEN_PATTERN.lastIndex = 0;
        const matches = [...line.matchAll(FORBIDDEN_PATTERN)];
        for (const match of matches) {
          lineViolations.add(
            `${relPath}:${i + 1}: forbidden vendor/framework token "${match[0]}"`,
          );
        }
        for (const compoundHit of findCamelOrSnakeForbiddenTokens(line)) {
          lineViolations.add(
            `${relPath}:${i + 1}: forbidden vendor/framework identifier "${compoundHit}"`,
          );
        }
        violations.push(...lineViolations);
      }
    }
  }
}

const coreModelPkgPath = path.join(PACKAGES_DIR, 'core-model', 'package.json');
if (fs.existsSync(coreModelPkgPath)) {
  const raw = fs.readFileSync(coreModelPkgPath, 'utf8');
  const pkg = JSON.parse(raw);
  const deps = pkg?.dependencies;
  if (deps && typeof deps === 'object' && Object.keys(deps).length > 0) {
    const relPath = path.relative(ROOT_DIR, coreModelPkgPath);
    violations.push(
      `${relPath}:1: packages/core-model must have zero runtime dependencies (found: ${Object.keys(deps).join(', ')})`,
    );
  }
}

if (fs.existsSync(PACKAGES_DIR)) {
  const pkgEntries = fs.readdirSync(PACKAGES_DIR, { withFileTypes: true });
  pkgEntries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of pkgEntries) {
    if (!entry.isDirectory()) {
      continue;
    }
    if (!entry.name.startsWith('core-') && entry.name !== 'evidence-engine') {
      continue;
    }

    const pkgJsonPath = path.join(PACKAGES_DIR, entry.name, 'package.json');
    if (fs.existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));
      const deps = pkg?.dependencies;
      if (deps && typeof deps === 'object') {
        const adapterDeps = Object.keys(deps).filter((dep) =>
          dep.startsWith('@rewind/adapter-'),
        );
        if (adapterDeps.length > 0) {
          const relPath = path.relative(ROOT_DIR, pkgJsonPath);
          violations.push(
            `${relPath}:1: packages/${entry.name} must not depend on adapter packages (found: ${adapterDeps.join(', ')})`,
          );
        }
      }
    }

    const srcDir = path.join(PACKAGES_DIR, entry.name, 'src');
    if (!fs.existsSync(srcDir)) {
      continue;
    }
    const srcFiles = collectFiles(
      srcDir,
      new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs']),
    );
    for (const filePath of srcFiles) {
      const relPath = path.relative(ROOT_DIR, filePath);
      const content = fs.readFileSync(filePath, 'utf8');
      const stripped = stripCommentsPreservingLines(content);
      const fileViolations = new Set();

      for (const pattern of MODULE_SPECIFIER_PATTERNS) {
        pattern.lastIndex = 0;
        let match = pattern.exec(stripped);
        while (match !== null) {
          const specifier = (match[2] ?? '').trim();
          const lineNum = lineNumberAt(stripped, match.index);
          if (isNodeBuiltinSpecifier(specifier)) {
            fileViolations.add(
              `${relPath}:${lineNum}: forbidden Node builtin import "${specifier}" in packages/${entry.name}/src`,
            );
          }
          if (isAdapterSpecifier(specifier)) {
            fileViolations.add(
              `${relPath}:${lineNum}: forbidden adapter import "${specifier}" in packages/${entry.name}/src`,
            );
          }
          match = pattern.exec(stripped);
        }
      }

      violations.push(...fileViolations);
    }
  }
}

if (violations.length > 0) {
  console.error(
    `Adapter isolation lint failed with ${violations.length} violation(s):`,
  );
  for (const v of violations) {
    console.error(`  ${v}`);
  }
  process.exit(1);
}

console.log(
  `Adapter isolation lint passed (${scannedFilesCount} file(s) checked).`,
);
