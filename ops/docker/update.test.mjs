import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const UPDATE = fileURLToPath(new URL("./update.ps1", import.meta.url));
const POWERSHELL = "powershell.exe";
const PS51 = process.platform === "win32"
  && spawnSync(POWERSHELL, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8", windowsHide: true }).stdout?.trim() === "5";
const WINDOWS_ONLY = PS51 ? false : "Requires Windows PowerShell 5.1";
const PUBLIC_IMAGE = "ghcr.io/example/revy:latest";
const BACKUP = "compose exec -T revy revy backup";
const UP = "compose up -d --wait --wait-timeout 600";

const MOCK_DOCKER = "@echo off\nnode \"%~dp0mock-docker.cjs\" %*\nexit /b %errorlevel%\n";
const MOCK = [
  'const { appendFileSync } = require("node:fs");',
  'const args = process.argv.slice(2);',
  'const command = args.join(" ");',
  'appendFileSync(process.env.ANOTADO, command + "\\r\\n");',
  'if (process.env.FALHA && command === process.env.FALHA) process.exit(1);',
  'if (command === "compose ps -q revy") console.log("c1");',
  'else if (command === "inspect -f {{.Image}} c1") console.log("sha256:velha");',
  'else if (command === "compose config --images preparar") console.log(process.env.IMAGEM);',
  'else if (command === "image inspect -f {{.Id}} " + process.env.IMAGEM) console.log("sha256:" + process.env.BAIXADA);',
  'else if (command === "inspect -f {{.State.Health.Status}} c1") console.log("healthy");',
].join("\n");

function scenario(t, { image = PUBLIC_IMAGE, downloaded = "nova", failure = "" } = {}) {
  const base = mkdtempSync(join(tmpdir(), "revy-update-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 9, retryDelay: 50 }));
  const source = join(base, "source"), engine = join(base, "engine with spaces"), bin = join(base, "bin");
  const callsFile = join(base, "docker-calls.log");
  const env = {
    ...process.env,
    PATH: [bin, process.env.PATH].filter(Boolean).join(delimiter),
    HOME: base,
    GIT_CONFIG_NOSYSTEM: "1",
    ANOTADO: callsFile,
    IMAGEM: image,
    BAIXADA: downloaded,
    FALHA: failure,
  };
  const git = (cwd, ...args) => {
    const result = spawnSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd, env, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
  };
  mkdirSync(join(source, "ops", "docker"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "docker.cmd"), MOCK_DOCKER);
  writeFileSync(join(bin, "mock-docker.cjs"), MOCK);
  copyFileSync(UPDATE, join(source, "ops", "docker", "update.ps1"));
  writeFileSync(join(source, "compose.yml"), "version one\n");
  git(source, "init", "-q", "-b", "main");
  git(source, "add", ".");
  git(source, "commit", "-qm", "one");
  git(base, "clone", "-q", source, engine);
  writeFileSync(join(engine, ".env"), "REVY_IDIOMA=en\n");
  writeFileSync(join(source, "compose.yml"), "version two\n");
  git(source, "commit", "-qam", "two");
  return {
    run() {
      const result = spawnSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(engine, "ops", "docker", "update.ps1")], {
        cwd: base, env, encoding: "utf8", windowsHide: true,
      });
      const calls = existsSync(callsFile) ? readFileSync(callsFile, "utf8").trim().split(/\r?\n/).filter(Boolean) : [];
      const changing = calls.filter((call) => !/^(?:inspect|image inspect|compose (?:ps|config))/.test(call));
      return { status: result.status, output: result.stdout + result.stderr, calls: changing };
    },
  };
}

test("Windows PowerShell updater: unchanged image skips backup and cleanup", { skip: WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { downloaded: "velha" }).run();
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.calls, ["compose pull -q", UP]);
  assert.match(result.output, /already on the latest version/);
});

test("Windows PowerShell updater: backup failure prevents the update", { skip: WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { failure: BACKUP }).run();
  assert.equal(result.status, 1, result.output);
  assert.deepEqual(result.calls, ["compose pull -q", BACKUP]);
  assert.match(result.output, /backup failed/);
});

test("Windows PowerShell updater: build failure keeps the running version", { skip: WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { image: "revy:local", failure: "compose build -q" }).run();
  assert.equal(result.status, 1, result.output);
  assert.deepEqual(result.calls, ["compose build -q"]);
  assert.match(result.output, /new image did not build/);
});

test("Windows PowerShell updater: startup failure reports logs and keeps the old image", { skip: WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { failure: UP }).run();
  assert.equal(result.status, 1, result.output);
  assert.deepEqual(result.calls, ["compose pull -q", BACKUP, UP]);
  assert.match(result.output, /docker compose logs revy/);
});
