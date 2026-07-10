// Snapshot-style tests: run the CLI over fixture content and assert exit codes
// and rule codes per file. Runs with the built-in test runner: node --test test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BIN = path.join(ROOT, "index.js");

function run(args, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: "utf8", ...opts });
}

// Parse the CLI's stderr report into { <basename>: [ruleCodes...] }.
function rulesByFile(stderr) {
  const map = {};
  let current = null;
  for (const line of stderr.split("\n")) {
    const ruleMatch = /^ {2}\[([A-Z-]+)\]/.exec(line);
    if (ruleMatch && current) {
      map[current].push(ruleMatch[1]);
    } else if (line.trim() && !line.startsWith("mdx-validate:") && !line.startsWith(" ")) {
      current = path.basename(line.trim());
      map[current] = map[current] || [];
    }
  }
  return map;
}

function tmpProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mdxv-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

test("demo config: exact rule codes per file", () => {
  const r = run(["--config", "examples/mdx-validate.config.example.json"]);
  assert.equal(r.status, 1, `expected exit 1, got ${r.status}\n${r.stderr}`);
  assert.match(r.stderr, /FAIL\. 8 error\(s\) across 7 of 8 file\(s\)\./);

  const got = rulesByFile(r.stderr);
  assert.deepEqual(got, {
    "broken-faq.mdx": ["SHAPE"],
    "broken-related.mdx": ["BROKEN-REF"],
    "dead-link.mdx": ["BROKEN-LINK"],
    "howto-empty-steps.mdx": ["SHAPE-EMPTY"],
    "howto-no-steps.mdx": ["SHAPE-MISSING"],
    "html-comment.mdx": ["HTML-COMMENT", "MDX-COMPILE"],
    "missing-image.mdx": ["MISSING-ASSET"],
  });

  // The clean file must not appear at all.
  assert.ok(!r.stderr.includes("good-guide.mdx"), "good-guide.mdx should pass");
  // Image paths must never trip the link check.
  assert.ok(!(got["missing-image.mdx"] || []).includes("BROKEN-LINK"), "image path was mistaken for an internal link");
});

test("boundary-guarded pattern: image paths and locale prefixes", () => {
  const dir = tmpProject({
    "content/target.mdx": "---\ntitle: t\ndescription: d\n---\nTarget.\n",
    "content/links.mdx": [
      "---",
      "title: t",
      "description: d",
      "---",
      "Locale link works: [vi](/vi/guides/target).",
      "Dead locale link fails: [vi](/vi/guides/gone).",
      "Image path is not a link: ![x](/images/guides/target.jpg).",
      "",
    ].join("\n"),
  });
  const config = {
    contentDir: path.join(dir, "content"),
    internalLink: {
      pattern: "(?<![a-z0-9-])/(?:[a-z]{2,3}/)?guides/([a-z0-9-]+)(?![a-z0-9-])",
      resolveTargetsFrom: path.join(dir, "content"),
    },
  };
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify(config));
  const r = run(["--config", path.join(dir, "cfg.json")]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /BROKEN-LINK.*"gone"/);
  assert.ok(!r.stderr.includes('"target"'), "valid locale-prefixed link or image path was flagged");
});

test("empty array fails a conditional contract; minItems: 0 opts out", () => {
  const dir = tmpProject({
    "content/empty.mdx": "---\ntitle: t\ndescription: d\nschema: HowTo\nsteps: []\n---\nBody.\n",
    "content/optional-empty.mdx": "---\ntitle: t\ndescription: d\nfaq: []\n---\nBody.\n",
  });
  const base = {
    contentDir: path.join(dir, "content"),
    shapeContracts: [
      { field: "steps", itemShape: ["name", "text"], when: { field: "schema", equals: "HowTo" } },
      { field: "faq", itemShape: ["q", "a"] },
    ],
  };
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify(base));
  let r = run(["--config", path.join(dir, "cfg.json")]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SHAPE-EMPTY.*"steps"/);
  assert.ok(!r.stderr.includes("optional-empty.mdx"), "empty array on a non-conditional contract should pass");

  base.shapeContracts[0].minItems = 0;
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify(base));
  r = run(["--config", path.join(dir, "cfg.json")]);
  assert.equal(r.status, 0, r.stderr);
});

test("frontmatterFields: string and array values checked, own rule code", () => {
  const dir = tmpProject({
    "content/target.mdx": "---\ntitle: t\ndescription: d\n---\nBody.\n",
    "content/refs.mdx": "---\ntitle: t\ndescription: d\nrelatedGuides:\n  - target\n  - vanished\nrelatedGuide: also-vanished\n---\nBody.\n",
  });
  const config = {
    contentDir: path.join(dir, "content"),
    internalLink: {
      pattern: "/guides/([a-z0-9-]+)",
      resolveTargetsFrom: path.join(dir, "content"),
      frontmatterFields: ["relatedGuides", "relatedGuide"],
    },
  };
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify(config));
  const r = run(["--config", path.join(dir, "cfg.json")]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /BROKEN-REF.*"relatedGuides".*vanished/);
  assert.match(r.stderr, /BROKEN-REF.*"relatedGuide".*also-vanished/);
  assert.ok(!r.stderr.includes("target.mdx"), "file with only valid refs should pass");
});

test("assets: missing file flagged, existing file passes", () => {
  const dir = tmpProject({
    "content/imgs.mdx": "---\ntitle: t\ndescription: d\n---\n![ok](/images/ok.png)\n![gone](/images/gone.png)\n",
    "public/images/ok.png": "not-really-a-png",
  });
  const config = {
    contentDir: path.join(dir, "content"),
    assets: { pattern: "(/images/[A-Za-z0-9/._-]+)", resolveFrom: path.join(dir, "public") },
  };
  fs.writeFileSync(path.join(dir, "cfg.json"), JSON.stringify(config));
  const r = run(["--config", path.join(dir, "cfg.json")]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /MISSING-ASSET.*\/images\/gone\.png/);
  assert.ok(!r.stderr.includes("/images/ok.png"), "existing asset was flagged");
});

test("config validation: malformed contract exits 2 with a friendly message", () => {
  const dir = tmpProject({
    "content/a.mdx": "---\ntitle: t\nfaq:\n  - q: x\n    a: y\n---\nBody.\n",
  });
  fs.writeFileSync(
    path.join(dir, "cfg.json"),
    JSON.stringify({ contentDir: path.join(dir, "content"), shapeContracts: [{ field: "faq" }] })
  );
  const r = run(["--config", path.join(dir, "cfg.json")]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /config is invalid/);
  assert.match(r.stderr, /itemShape/);
  assert.ok(!r.stderr.includes("TypeError"), "should not surface a raw stack trace");
});

test("config validation: requiredWhen is rejected with a migration message", () => {
  const dir = tmpProject({ "content/a.mdx": "---\ntitle: t\n---\nBody.\n" });
  fs.writeFileSync(
    path.join(dir, "cfg.json"),
    JSON.stringify({
      contentDir: path.join(dir, "content"),
      shapeContracts: [{ field: "faq", itemShape: ["q", "a"], requiredWhen: true }],
    })
  );
  const r = run(["--config", path.join(dir, "cfg.json")]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /"requiredWhen" was removed/);
});

test("dangling --config exits 2 instead of silently falling back", () => {
  const r = run(["--config"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--config requires a path/);
});

test("--init writes a starter config and refuses to overwrite", () => {
  const dir = tmpProject({});
  let r = run(["--init"], { cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  const written = path.join(dir, "mdx-validate.config.json");
  assert.ok(fs.existsSync(written));
  const cfg = JSON.parse(fs.readFileSync(written, "utf8"));
  assert.equal(cfg.contentDir, "content");

  r = run(["--init"], { cwd: dir });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /already exists/);
});

test("clean content exits 0", () => {
  const dir = tmpProject({
    "content/fine.mdx": "---\ntitle: t\ndescription: d\n---\nAll good here.\n",
  });
  fs.writeFileSync(
    path.join(dir, "cfg.json"),
    JSON.stringify({ contentDir: path.join(dir, "content"), requiredFrontmatter: ["title", "description"] })
  );
  const r = run(["--config", path.join(dir, "cfg.json")]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /OK\. 1 file\(s\) checked, 0 errors\./);
});
