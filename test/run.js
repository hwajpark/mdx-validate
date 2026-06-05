"use strict";

import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "index.js");
const EXAMPLE_CONFIG = path.join(__dirname, "..", "examples", "mdx-validate.config.example.json");

function run(args, cwd) {
  try {
    const stdout = execFileSync("node", [CLI, ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, output: stdout };
  } catch (e) {
    return { code: e.status, output: (e.stdout || "") + (e.stderr || "") };
  }
}

function writeFixture(files, configExtra = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mdx-validate-"));
  fs.mkdirSync(path.join(tmp, "content"), { recursive: true });
  const config = {
    contentDir: "content",
    extensions: [".mdx"],
    requiredFrontmatter: ["title", "description"],
    shapeContracts: [{ field: "faq", itemShape: ["q", "a"] }],
    internalLink: {
      pattern: "/guides/([a-z0-9-]+)",
      resolveTargetsFrom: "content",
      targetExtensions: [".mdx"],
      extraValidSlugs: [],
    },
    ...configExtra,
  };
  fs.writeFileSync(path.join(tmp, "mdx-validate.config.json"), JSON.stringify(config, null, 2));
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(tmp, "content", name), body);
  }
  return tmp;
}

const goodPage = `---
title: Good
description: Valid page
faq:
  - q: Question?
    a: Answer.
---

This page links to [itself](/guides/good).
`;

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("demo fixture fails with the documented broken examples", () => {
  const { code, output } = run(["--config", EXAMPLE_CONFIG], path.join(__dirname, ".."));
  assert.strictEqual(code, 1);
  assert.match(output, /broken-faq\.mdx/);
  assert.match(output, /HTML-COMMENT/);
  assert.match(output, /MDX-COMPILE/);
});

test("clean content exits 0", () => {
  const tmp = writeFixture({ "good.mdx": goodPage });
  const { code, output } = run([], tmp);
  assert.strictEqual(code, 0);
  assert.match(output, /OK/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("JavaScript frontmatter is rejected instead of executed", () => {
  const tmp = writeFixture({
    "bad.mdx": `---js
process.exit(99)
---

Body.
`,
  }, { requiredFrontmatter: [] });
  const { code, output } = run([], tmp);
  assert.strictEqual(code, 1);
  assert.match(output, /JavaScript frontmatter/);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("HTML comments inside fenced code are allowed", () => {
  const tmp = writeFixture({
    "good.mdx": `---
title: Good
description: Valid page
---

\`\`\`mdx
<!-- This is an example of invalid MDX comment syntax. -->
\`\`\`
`,
  }, { shapeContracts: [], internalLink: null });
  const { code, output } = run([], tmp);
  assert.strictEqual(code, 0, output);
  fs.rmSync(tmp, { recursive: true, force: true });
});

console.log(`\n${passed} passed`);
