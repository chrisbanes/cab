import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { pushCredentialHelper } from "../../src/standalone/git-transport.js";

const token = "ghp_fetch_credential_0123456789abcdef";

test("the credential helper answers only for https github.com and the exact repository path", () => {
  const ask = (input: string) =>
    spawnSync("sh", ["-c", `${pushCredentialHelper.slice(1)} get`], {
      input,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        CAB_PUSH_TOKEN: token,
        CAB_PUSH_HOST: "github.com",
        CAB_PUSH_PATH: "octo/fixture.git",
      },
    }).stdout;
  const good = "protocol=https\nhost=github.com\npath=octo/fixture.git\n";
  assert.equal(ask(good), `username=x-access-token\npassword=${token}\n`);
  for (const bad of [
    good.replace("github.com", "evil.example"),
    good.replace("github.com", "github.com.evil.example"),
    good.replace("https", "http"),
    good.replace("octo/fixture.git", "octo/other.git"),
    "protocol=https\nhost=github.com\n",
    "",
  ])
    assert.equal(ask(bad), "", bad);
  assert.equal(
    spawnSync("sh", ["-c", `${pushCredentialHelper.slice(1)} store`], {
      input: good,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        CAB_PUSH_TOKEN: token,
        CAB_PUSH_HOST: "github.com",
        CAB_PUSH_PATH: "octo/fixture.git",
      },
    }).stdout,
    "",
  );
});

test("the credential helper answers only for the configured host", () => {
  const ask = (host: string, input: string) =>
    spawnSync("sh", ["-c", `${pushCredentialHelper.slice(1)} get`], {
      input,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        CAB_PUSH_TOKEN: token,
        CAB_PUSH_HOST: host,
        CAB_PUSH_PATH: "group/repo.git",
      },
    }).stdout;
  const good = "protocol=https\nhost=gitlab.example.com\npath=group/repo.git\n";
  assert.equal(
    ask("gitlab.example.com", good),
    `username=x-access-token\npassword=${token}\n`,
  );
  for (const bad of [
    good.replace("gitlab.example.com", "github.com"),
    good.replace("gitlab.example.com", "gitlab.example.com.evil.example"),
    good.replace("https", "http"),
    good.replace("group/repo.git", "group/other.git"),
  ])
    assert.equal(ask("gitlab.example.com", bad), "", bad);
  // An unset host never matches an empty `host=` line.
  assert.equal(ask("", "protocol=https\nhost=\npath=group/repo.git\n"), "");
});

test("the credential helper sends the configured username and only to the exact GitLab path", () => {
  const ask = (path: string) =>
    spawnSync("sh", ["-c", `${pushCredentialHelper.slice(1)} get`], {
      input: `protocol=https\nhost=gitlab.example.com\npath=${path}\n`,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        CAB_PUSH_TOKEN: token,
        CAB_PUSH_HOST: "gitlab.example.com",
        CAB_PUSH_PATH: "group/sub/app.git",
        CAB_PUSH_USERNAME: "oauth2",
      },
    }).stdout;
  assert.equal(
    ask("group/sub/app.git"),
    `username=oauth2\npassword=${token}\n`,
  );
  assert.equal(ask("group/sub/other.git"), "");
  assert.equal(ask("group/sub/app/extra.git"), "");
});
