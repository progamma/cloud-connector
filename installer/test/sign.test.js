/*
 * Instant Developer Cloud
 * Copyright Pro Gamma Spa 2000-2026
 * All rights reserved
 */

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Sign = require("../build/sign");


function fixture(t)
{
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-sign-test-"));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  let file = path.join(dir, "installer.exe");
  fs.writeFileSync(file, "unsigned");
  let sign = new Sign([file, "--release", "26.6"]);
  let release = {tag_name: "26.6", assets: []};
  let calls = [];
  sign.say = () => {};
  sign.sign = () => {
    calls.push("sign");
    fs.writeFileSync(file, "signed");
  };
  sign.check = () => {
    calls.push("check");
    assert.equal(fs.readFileSync(file, "utf8"), "signed");
  };
  sign.gh = (...args) => {
    if (args[0] === "api") {
      assert.deepEqual(args, ["api", "repos/{owner}/{repo}/releases/tags/26.6"]);
      calls.push("read");
      return JSON.stringify(release);
    }
    let named = args[3];
    assert.deepEqual(args, ["release", "upload", "26.6", named]);
    assert.equal(path.basename(named), "cc-installer-win-x64.exe");
    assert.equal(fs.readFileSync(named, "utf8"), "signed");
    calls.push("upload");
    let digest = "sha256:" + crypto.createHash("sha256").update(fs.readFileSync(named)).digest("hex");
    release.assets.push({name: Sign.releaseName, state: "uploaded", digest});
  };
  return {sign, release, calls};
}


test("release tags use X.Y", () => {
  for (let tag of [[], ["v26.6.0"], ["26.6.0"], ["--clobber"]])
    assert.throws(() => new Sign(["--release", ...tag]), /--release 26\.6/);
  assert.equal(new Sign(["--release", "26.6"]).options.release, "26.6");
  assert.equal(new Sign([]).options.release, undefined);
});


test("publish once, verify the upload and resume without signing again", t => {
  let {sign, calls} = fixture(t);
  let other = path.join(path.dirname(sign.file), Sign.releaseName);
  fs.writeFileSync(other, "keep");
  sign.publish("26.6");
  sign.publish("26.6");
  assert.deepEqual(calls, ["read", "sign", "upload", "read", "read", "check"]);
  assert.equal(fs.readFileSync(other, "utf8"), "keep");
});


test("refuse conflicts and incomplete uploads before signing", t => {
  let {sign, release, calls} = fixture(t);
  for (let asset of [{state: "uploaded", digest: "sha256:other"}, {state: "uploaded"}, {state: "starter"}]) {
    release.assets = [{name: Sign.releaseName, ...asset}];
    assert.throws(() => sign.publish("26.6"), /Conflicting/);
  }
  assert.deepEqual(calls, ["read", "read", "read"]);
  assert.equal(fs.readFileSync(sign.file, "utf8"), "unsigned");
});


test("refuse drafts, prereleases and mismatched tags", t => {
  let {sign, release, calls} = fixture(t);
  for (let change of [{draft: true}, {prerelease: true}, {tag_name: "26.5"}]) {
    Object.assign(release, {draft: false, prerelease: false}, change);
    assert.throws(() => sign.publish("26.6"), /stable release/);
  }
  assert.deepEqual(calls, ["read", "read", "read"]);
});


test("detect a missing or different file after upload and clean up on failure", t => {
  let {sign} = fixture(t);
  for (let failure of ["Missing", "Conflicting", "Upload failed"]) {
    let named;
    sign.gh = (...args) => {
      if (args[0] === "api") {
        let assets = named && failure === "Conflicting" ? [{name: Sign.releaseName, digest: "other", state: "uploaded"}] : [];
        return JSON.stringify({tag_name: "26.6", assets});
      }
      named = args[3];
      if (failure === "Upload failed")
        throw new Error(failure);
    };
    assert.throws(() => sign.publish("26.6"), new RegExp(failure));
    assert(!fs.existsSync(named));
    assert(fs.existsSync(sign.file));
  }
});
