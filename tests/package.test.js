// What `npm publish` and the MCP Registry read. They are kept in step by hand,
// so a release that bumps one and not the other fails here instead of in
// mcp-publisher.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const pkg = require("../package.json");
const server = require("../server.json");

test("package.json and server.json describe the same release", () => {
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  const npm = server.packages.find((p) => p.registryType === "npm");
  assert.equal(npm.identifier, pkg.name);
  assert.equal(npm.version, pkg.version);
  assert.ok(server.description.length <= 100, "the Registry refuses descriptions over 100 characters");
});

test("every bin is a built file that starts with a node shebang", () => {
  for (const [name, file] of Object.entries(pkg.bin)) {
    assert.ok(pkg.files.includes(file), `${name}: ${file} is not in "files", so npm would not ship it`);
    const head = fs.readFileSync(path.join(root, file), "utf8").split("\n", 1)[0];
    assert.equal(head, "#!/usr/bin/env node", `${file} cannot run as a command`);
  }
});

test("the published package carries the license", () => {
  assert.ok(pkg.files.includes("LICENSE"));
  assert.match(fs.readFileSync(path.join(root, "LICENSE"), "utf8"), /^MIT License/);
});

test("the server reports the package version to clients", () => {
  const src = fs.readFileSync(path.join(root, "src/server.ts"), "utf8");
  const reported = src.match(/name: "book-writer-mcp",\s*version: "([^"]+)"/);
  assert.ok(reported, "src/server.ts no longer names its version where this test looks");
  assert.equal(reported[1], pkg.version);
});
