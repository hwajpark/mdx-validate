#!/usr/bin/env node
// mdx-validate
//
// Validates a directory of MDX files against the contracts your code actually
// depends on, the ones style linters never check:
//   - frontmatter parses as YAML
//   - the body compiles as MDX
//   - no HTML comments in the body (MDX rejects them)
//   - internal links point at content that exists, in the body and in
//     frontmatter slug fields like relatedGuides
//   - referenced assets (images, downloads) exist on disk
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

const STARTER_CONFIG = `{
  "$comment": "Starter config written by mdx-validate --init. Point contentDir at your MDX, then declare the frontmatter shapes your code destructures.",
  "contentDir": "content",
  "extensions": [".mdx"],
  "requiredFrontmatter": ["title", "description"],
  "shapeContracts": [
    { "field": "faq", "itemShape": ["q", "a"] }
  ],
  "internalLink": {
    "pattern": "(?<![a-z0-9-])/(?:[a-z]{2,3}/)?guides/([a-z0-9-]+)(?![a-z0-9-])",
    "resolveTargetsFrom": "content",
    "targetExtensions": [".mdx"],
    "extraValidSlugs": [],
    "frontmatterFields": []
  }
}
`;

function runInit() {
  const target = "mdx-validate.config.json";
  if (fs.existsSync(target)) {
    console.error(`${target} already exists; not overwriting. Delete it first if you want a fresh one.`);
    process.exit(2);
  }
  fs.writeFileSync(target, STARTER_CONFIG);
  console.log(`Wrote ${target}. Edit contentDir and the contracts to match your site, then run: npx mdx-validate`);
  process.exit(0);
}

function loadConfig(configPath) {
  const p = configPath || "mdx-validate.config.json";
  if (!fs.existsSync(p)) {
    console.error(`No config at ${p}.`);
    console.error(`Run "npx mdx-validate --init" to write a starter config, or pass --config <path>.`);
    console.error(`A commented example ships at node_modules/mdx-validate/examples/mdx-validate.config.example.json.`);
    process.exit(2);
  }
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (e) {
    console.error(`Config at ${p} is not valid JSON: ${e.message}`);
    process.exit(2);
  }
}

// Count capture groups by matching the empty string: the exec result has one
// entry per group plus the full match.
function countCaptureGroups(pattern) {
  return new RegExp(pattern + "|").exec("").length - 1;
}

// Validate the config shape up front so a typo produces one friendly message
// instead of a TypeError stack halfway through the run.
function validateConfig(cfg) {
  const errs = [];
  const isStr = (v) => typeof v === "string" && v.length > 0;
  const isStrArray = (v) => Array.isArray(v) && v.every(isStr);

  if (cfg === null || typeof cfg !== "object" || Array.isArray(cfg)) {
    errs.push(`config must be a JSON object`);
  } else {
    if (cfg.contentDir !== undefined && !isStr(cfg.contentDir)) {
      errs.push(`"contentDir" must be a non-empty string`);
    }
    if (cfg.extensions !== undefined && !isStrArray(cfg.extensions)) {
      errs.push(`"extensions" must be an array of strings like [".mdx"]`);
    }
    if (cfg.requiredFrontmatter !== undefined && !isStrArray(cfg.requiredFrontmatter)) {
      errs.push(`"requiredFrontmatter" must be an array of field names`);
    }

    if (cfg.shapeContracts !== undefined) {
      if (!Array.isArray(cfg.shapeContracts)) {
        errs.push(`"shapeContracts" must be an array`);
      } else {
        cfg.shapeContracts.forEach((c, i) => {
          const at = `shapeContracts[${i}]`;
          if (!c || typeof c !== "object" || Array.isArray(c)) {
            errs.push(`${at} must be an object like { "field": "faq", "itemShape": ["q", "a"] }`);
            return;
          }
          if ("requiredWhen" in c) {
            errs.push(`${at}: "requiredWhen" was removed in 0.2.0; use "when": { "field": ..., "equals": ... } for conditional contracts`);
          }
          if (!isStr(c.field)) errs.push(`${at}.field must be a non-empty string`);
          if (!isStrArray(c.itemShape) || c.itemShape.length === 0) {
            errs.push(`${at}.itemShape must be a non-empty array of key names`);
          }
          if (c.when !== undefined && (!c.when || typeof c.when !== "object" || !isStr(c.when.field) || c.when.equals === undefined)) {
            errs.push(`${at}.when must be { "field": "...", "equals": <value> }`);
          }
          if (c.minItems !== undefined && (!Number.isInteger(c.minItems) || c.minItems < 0)) {
            errs.push(`${at}.minItems must be a non-negative integer`);
          }
          for (const k of Object.keys(c)) {
            if (!["field", "itemShape", "when", "minItems", "$comment"].includes(k) && k !== "requiredWhen") {
              errs.push(`${at}: unknown key "${k}" (allowed: field, itemShape, when, minItems)`);
            }
          }
        });
      }
    }

    if (cfg.internalLink !== undefined) {
      const il = cfg.internalLink;
      if (!il || typeof il !== "object" || Array.isArray(il)) {
        errs.push(`"internalLink" must be an object`);
      } else {
        if (!isStr(il.pattern)) {
          errs.push(`internalLink.pattern must be a non-empty string (a regex with one capture group for the slug)`);
        } else {
          try {
            if (countCaptureGroups(il.pattern) < 1) {
              errs.push(`internalLink.pattern needs one capture group for the slug, e.g. "/guides/([a-z0-9-]+)"`);
            }
          } catch (e) {
            errs.push(`internalLink.pattern is not a valid regex: ${e.message}`);
          }
        }
        if (il.resolveTargetsFrom !== undefined && !isStr(il.resolveTargetsFrom)) {
          errs.push(`internalLink.resolveTargetsFrom must be a non-empty string`);
        }
        if (il.targetExtensions !== undefined && !isStrArray(il.targetExtensions)) {
          errs.push(`internalLink.targetExtensions must be an array of strings`);
        }
        if (il.extraValidSlugs !== undefined && !isStrArray(il.extraValidSlugs)) {
          errs.push(`internalLink.extraValidSlugs must be an array of slug strings`);
        }
        if (il.frontmatterFields !== undefined && !isStrArray(il.frontmatterFields)) {
          errs.push(`internalLink.frontmatterFields must be an array of frontmatter field names (e.g. ["relatedGuides"])`);
        }
      }
    }

    if (cfg.assets !== undefined) {
      const a = cfg.assets;
      if (!a || typeof a !== "object" || Array.isArray(a)) {
        errs.push(`"assets" must be an object like { "pattern": "(/images/[^)\\"\\\\s]+)", "resolveFrom": "public" }`);
      } else {
        if (!isStr(a.pattern)) {
          errs.push(`assets.pattern must be a non-empty string (a regex with one capture group for the asset path)`);
        } else {
          try {
            if (countCaptureGroups(a.pattern) < 1) {
              errs.push(`assets.pattern needs one capture group for the asset path`);
            }
          } catch (e) {
            errs.push(`assets.pattern is not a valid regex: ${e.message}`);
          }
        }
        if (!isStr(a.resolveFrom)) {
          errs.push(`assets.resolveFrom must be the folder asset paths resolve against (e.g. "public")`);
        }
      }
    }
  }

  if (errs.length) {
    console.error(`mdx-validate: config is invalid:`);
    for (const e of errs) console.error(`  - ${e}`);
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
    if (e.isDirectory()) walk(full, extensions, out);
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

function checkHtmlComments(file, body) {
  // A frequent breakage: an author or translator leaves an HTML comment in the
  // body. MDX does not allow <!-- -->; the page throws at render time.
  if (/<!--[\s\S]*?-->/.test(body)) {
    return [{ rule: "HTML-COMMENT", file, message: "body contains an HTML comment <!-- ... -->; MDX rejects it (use {/* ... */} or remove)" }];
  }
  return [];
}

// The headline check. Each contract says: a frontmatter field must be an array
// of objects with a fixed set of keys, because some downstream consumer (a
// JSON-LD generator, a render component) destructures exactly those keys. When
// the shape is wrong, JSON.stringify drops the unknown keys silently, so the
// page ships with an empty FAQ block or an invalid rich result and never throws.
//
// A contract with "when" is conditional: once the condition matches, the field
// is required and must carry at least one item (an empty array downgrades a
// rich result exactly like a missing field). Override with "minItems".
function checkShapeContracts(file, data, contracts) {
  const errs = [];
  for (const c of contracts || []) {
    const conditional = !!c.when;
    if (conditional && data[c.when.field] !== c.when.equals) continue;
    const minItems = c.minItems !== undefined ? c.minItems : conditional ? 1 : 0;
    const value = data[c.field];
    if (value === undefined || value === null) {
      if (conditional && minItems > 0) {
        errs.push({ rule: "SHAPE-MISSING", file, message: `"${c.field}" is required here but missing (expected an array of { ${c.itemShape.join(", ")} })` });
      }
      continue;
    }
    if (!Array.isArray(value)) {
      errs.push({ rule: "SHAPE", file, message: `"${c.field}" must be an array of { ${c.itemShape.join(", ")} }` });
      continue;
    }
    if (value.length < minItems) {
      errs.push({ rule: "SHAPE-EMPTY", file, message: `"${c.field}" has ${value.length} item(s) but at least ${minItems} of { ${c.itemShape.join(", ")} } required here; an empty list ships the same blank section as a missing field` });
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

// Links do not only live in the body. Frontmatter fields like relatedGuides
// feed "related reading" widgets by slug, and a stale slug there ships a dead
// card without ever rendering a visible link. Validate them against the same
// slug set as body links.
function checkFrontmatterRefs(file, data, validSlugs, cfg) {
  if (!cfg || !Array.isArray(cfg.frontmatterFields) || cfg.frontmatterFields.length === 0) return [];
  const errs = [];
  for (const field of cfg.frontmatterFields) {
    const v = data[field];
    if (v === undefined || v === null) continue;
    const list = Array.isArray(v) ? v : [v];
    const broken = [];
    for (const s of list) {
      if (typeof s !== "string") {
        errs.push({ rule: "BROKEN-REF", file, message: `frontmatter "${field}" must contain slug strings, got ${JSON.stringify(s)}` });
        continue;
      }
      if (!validSlugs.has(s)) broken.push(s);
    }
    if (broken.length) {
      errs.push({ rule: "BROKEN-REF", file, message: `frontmatter "${field}" references slug(s) with no matching content: ${broken.join(", ")}` });
    }
  }
  return errs;
}

// An image reference is a wire too: the page compiles fine and ships a broken
// image if the file was never created. Opt in with an "assets" config block;
// each captured path is resolved against resolveFrom and must exist on disk.
function checkAssets(file, body, cfg) {
  if (!cfg) return [];
  const errs = [];
  const re = new RegExp(cfg.pattern, "g");
  const seen = new Set();
  let m;
  while ((m = re.exec(body)) !== null) {
    const ref = m[1];
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const resolved = path.join(cfg.resolveFrom, ref);
    if (!fs.existsSync(resolved)) {
      errs.push({ rule: "MISSING-ASSET", file, message: `references "${ref}" but no file exists at ${resolved}` });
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
  if (args.includes("--init")) runInit();
  const ci = args.indexOf("--config");
  let configPath;
  if (ci >= 0) {
    configPath = args[ci + 1];
    if (!configPath || configPath.startsWith("--")) {
      console.error(`--config requires a path, e.g. --config mdx-validate.config.json`);
      process.exit(2);
    }
  }
  const cfg = loadConfig(configPath);
  validateConfig(cfg);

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
    allErrors.push(...checkFrontmatterRefs(file, data, validSlugs, cfg.internalLink));
    allErrors.push(...checkAssets(file, body, cfg.assets));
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
