#!/usr/bin/env node
// mdx-validate
//
// Validates a directory of MDX files against the contracts your code actually
// depends on, the ones style linters never check:
//   - frontmatter parses as YAML
//   - the body compiles as MDX
//   - no HTML comments in the body (MDX rejects them)
//   - internal links point at content that exists
//   - frontmatter shapes match what your downstream code destructures
//
// Exit code is 0 when clean, 1 when any file fails, 2 on a config or crash error.

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import matter from "gray-matter";
import { compile } from "@mdx-js/mdx";

// gray-matter ships a JavaScript frontmatter engine that runs `---js` blocks
// through eval. This tool parses files it does not control (translator output,
// pull requests), so executing them would be remote code execution. Disable the
// JS engines: a `---js` file is reported as a frontmatter error, never run.
const MATTER_OPTS = {
  engines: {
    javascript: () => {
      throw new Error("JavaScript frontmatter (---js) is not allowed");
    },
    js: () => {
      throw new Error("JavaScript frontmatter (---js) is not allowed");
    },
  },
};

function loadConfig(configPath) {
  const p = configPath || "mdx-validate.config.json";
  if (!fs.existsSync(p)) {
    console.error(`No config at ${p}. Pass --config <path>, or create mdx-validate.config.json.`);
    console.error(`Start from examples/mdx-validate.config.example.json.`);
    process.exit(2);
  }
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    console.error(`Config at ${p} is not valid JSON: ${e.message}`);
    process.exit(2);
  }
}

// File discovery without a glob dependency: walk a directory, keep matching extensions.
function walk(dir, extensions, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      walk(full, extensions, out);
    }
    else if (extensions.some((ext) => e.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function checkRequiredFrontmatter(file, data, required) {
  const errs = [];
  for (const key of required || []) {
    const v = data[key];
    if (v === undefined || v === null || v === "") {
      errs.push({ rule: "MISSING-FIELD", file, message: `required frontmatter field "${key}" is missing or empty` });
    }
  }
  return errs;
}

function stripFencedCodeBlocks(body) {
  return body.replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, " "));
}

function checkHtmlComments(file, body) {
  // A frequent breakage: an author or translator leaves an HTML comment in the
  // body. MDX does not allow <!-- -->; the page throws at render time.
  if (/<!--[\s\S]*?-->/.test(stripFencedCodeBlocks(body))) {
    return [{ rule: "HTML-COMMENT", file, message: "body contains an HTML comment <!-- ... -->; MDX rejects it (use {/* ... */} or remove)" }];
  }
  return [];
}

// The headline check. Each contract says: a frontmatter field must be an array
// of objects with a fixed set of keys, because some downstream consumer (a
// JSON-LD generator, a render component) destructures exactly those keys. When
// the shape is wrong, JSON.stringify drops the unknown keys silently, so the
// page ships with an empty FAQ block or an invalid rich result and never throws.
function checkShapeContracts(file, data, contracts) {
  const errs = [];
  for (const c of contracts || []) {
    if (c.when && data[c.when.field] !== c.when.equals) continue;
    const value = data[c.field];
    if (value === undefined || value === null) {
      if (c.when || c.requiredWhen) {
        errs.push({ rule: "SHAPE-MISSING", file, message: `"${c.field}" is required here but missing (expected an array of { ${c.itemShape.join(", ")} })` });
      }
      continue;
    }
    if (!Array.isArray(value)) {
      errs.push({ rule: "SHAPE", file, message: `"${c.field}" must be an array of { ${c.itemShape.join(", ")} }` });
      continue;
    }
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (!item || typeof item !== "object") {
        errs.push({ rule: "SHAPE", file, message: `${c.field}[${i}] is not an object (expected { ${c.itemShape.join(", ")} })` });
        break;
      }
      const missing = c.itemShape.filter((k) => item[k] === undefined || item[k] === null || item[k] === "");
      if (missing.length) {
        const has = Object.keys(item).join(", ") || "nothing";
        errs.push({ rule: "SHAPE", file, message: `${c.field}[${i}] is missing ${missing.join(", ")} (it has: ${has}); your code reads { ${c.itemShape.join(", ")} } and will silently drop this entry` });
        break;
      }
    }
  }
  return errs;
}

function checkInternalLinks(file, body, validSlugs, cfg) {
  if (!cfg) return [];
  const errs = [];
  const re = new RegExp(cfg.pattern, "g");
  const seen = new Set();
  let m;
  while ((m = re.exec(body)) !== null) {
    const slug = m[1];
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    if (!validSlugs.has(slug)) {
      errs.push({ rule: "BROKEN-LINK", file, message: `links to "${m[0]}" but no content resolves to slug "${slug}"` });
    }
  }
  return errs;
}

async function checkMdxCompiles(file, body) {
  try {
    await compile(body);
    return [];
  } catch (e) {
    return [{ rule: "MDX-COMPILE", file, message: (e.message || String(e)).split("\n")[0] }];
  }
}

async function main() {
  const args = process.argv.slice(2);
  const ci = args.indexOf("--config");
  const cfg = loadConfig(ci >= 0 ? args[ci + 1] : undefined);

  const exts = cfg.extensions && cfg.extensions.length ? cfg.extensions : [".mdx"];
  const contentDir = cfg.contentDir || "content";
  const files = walk(contentDir, exts);

  let validSlugs = new Set();
  if (cfg.internalLink) {
    const targetDir = cfg.internalLink.resolveTargetsFrom || contentDir;
    const targetExts = cfg.internalLink.targetExtensions || exts;
    for (const f of walk(targetDir, targetExts)) {
      validSlugs.add(path.basename(f).replace(/\.[^.]+$/, ""));
    }
    for (const s of cfg.internalLink.extraValidSlugs || []) validSlugs.add(s);
  }

  const allErrors = [];
  for (const file of files) {
    const raw = fs.readFileSync(file, "utf8");
    let parsed;
    try {
      parsed = matter(raw, MATTER_OPTS);
    } catch (e) {
      allErrors.push({ rule: "FRONTMATTER", file, message: (e.message || String(e)).split("\n")[0] });
      continue;
    }
    const data = parsed.data || {};
    const body = parsed.content || "";

    allErrors.push(...checkRequiredFrontmatter(file, data, cfg.requiredFrontmatter));
    allErrors.push(...checkHtmlComments(file, body));
    allErrors.push(...checkShapeContracts(file, data, cfg.shapeContracts));
    allErrors.push(...checkInternalLinks(file, body, validSlugs, cfg.internalLink));
    allErrors.push(...(await checkMdxCompiles(file, body)));
  }

  if (allErrors.length === 0) {
    console.log(`mdx-validate: OK. ${files.length} file(s) checked, 0 errors.`);
    process.exit(0);
  }

  const byFile = new Map();
  for (const e of allErrors) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  console.error(`mdx-validate: FAIL. ${allErrors.length} error(s) across ${byFile.size} of ${files.length} file(s).\n`);
  for (const [file, errs] of byFile) {
    console.error(file);
    for (const e of errs) console.error(`  [${e.rule}] ${e.message}`);
    console.error("");
  }
  process.exit(1);
}

main().catch((e) => {
  console.error("mdx-validate crashed:", e);
  process.exit(2);
});
