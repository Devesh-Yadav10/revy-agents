// The script person puts in their machine's cron: real git, with fake `docker` noting what was asked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { raizDoMotor } from "../common/roots.mjs";

const PUBLICADA = "ghcr.io/alguem/revy:latest";
const DOCKER = `#!/bin/sh
echo "$*" >> "$ANOTADO"
case "$*" in
  "compose build -q") echo "$REVY_COMMIT" > "$ANOTADO.commit" ;;
  "compose ps -q revy") [ -z "$PARADA" ] && echo c1 ;;
  "compose config --images preparar") echo "$IMAGEM" ;;
  "inspect -f {{.Image}} c1") echo sha256:velha ;;
  "inspect -f {{.State.Health.Status}} c1") echo "$SAUDE" ;;
  "image inspect -f {{.Id}} $IMAGEM") echo "sha256:$BAIXADA" ;;
  *) case "$*" in *"$FALHA"*) [ -n "$FALHA" ] && exit 1 ;; esac ;;
esac
exit 0
`;

function cenario(t, { imagem = PUBLICADA, baixada = "nova", parada = "", falha = "", saude = "healthy", idioma = "pt" } = {}) {
  const base = mkdtempSync(join(tmpdir(), "atualizar-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 9, retryDelay: 50 }));
  const origem = join(base, "origem"), motor = join(base, "motor da pessoa"), bin = join(base, "bin"), anotado = join(base, "anotado");
  const env = { PATH: `${bin}:${process.env.PATH}`, HOME: base, GIT_CONFIG_NOSYSTEM: "1", ANOTADO: anotado, IMAGEM: imagem, BAIXADA: baixada, PARADA: parada, FALHA: falha, SAUDE: saude };
  const git = (cwd, ...args) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, env, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); };
  mkdirSync(join(origem, "ops", "docker"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), DOCKER);
  chmodSync(join(bin, "docker"), 0o755);
  copyFileSync(join(raizDoMotor(), "ops", "docker", "update.sh"), join(origem, "ops", "docker", "update.sh"));
  writeFileSync(join(origem, "compose.yml"), "versao 1\n");
  git(origem, "init", "-q", "-b", "main"); git(origem, "add", "."); git(origem, "commit", "-qm", "um");
  git(base, "clone", "-q", origem, motor);
  if (idioma) writeFileSync(join(motor, ".env"), `REVY_IDIOMA=${idioma}\n`);
  writeFileSync(join(origem, "compose.yml"), "versao 2\n");
  git(origem, "commit", "-qam", "dois");
  return {
    motor,
    built: () => readFileSync(`${anotado}.commit`, "utf8").trim(),
    published: () => spawnSync("git", ["log", "-1", "--format=%H %cI"], { cwd: origem, env, encoding: "utf8" }).stdout.trim(),
    compose: () => readFileSync(join(motor, "compose.yml"), "utf8").trim(),
    rodar() {
      const r = spawnSync("sh", [join(motor, "ops", "docker", "update.sh")], { cwd: base, env, encoding: "utf8" });
      const pedidos = existsSync(anotado) ? readFileSync(anotado, "utf8").trim().split("\n") : [];
      // Only what changes something, in order.
      return { status: r.status, saida: r.stdout + r.stderr, mudou: pedidos.filter((p) => !/^(inspect|image inspect|compose (ps|config))/.test(p)) };
    },
  };
}

test("without REVY_IDIOMA in .env script speaks English", (t) => {
  assert.match(cenario(t, { idioma: null }).rodar().saida, /Revy Agents updated/);
  assert.match(cenario(t, { idioma: null, parada: "1" }).rodar().saida, /Revy Agents is stopped; nothing was changed/);
});

const SOBE = "compose up -d --wait --wait-timeout 600", BACKUP = "compose exec -T revy revy backup";

test("new version: brings code and image, keeps a backup, starts and only then deletes old image", (t) => {
  const c = cenario(t), r = c.rodar();
  assert.equal(r.status, 0, r.saida);
  assert.equal(c.compose(), "versao 2");
  assert.deepEqual(r.mudou, ["compose pull -q", BACKUP, SOBE, "image rm sha256:velha"]);
  assert.match(r.saida, /atualizado/);
});

test("without new image: applies compose.yml, without backup", (t) => {
  const r = cenario(t, { baixada: "velha" }).rodar();
  assert.equal(r.status, 0, r.saida);
  assert.deepEqual(r.mudou, ["compose pull -q", SOBE]);
});

test("locally built image: rebuilds instead of pulling", (t) => {
  const r = cenario(t, { imagem: "revy:local" }).rodar();
  assert.equal(r.status, 0, r.saida);
  assert.deepEqual(r.mudou, ["compose build -q", BACKUP, SOBE, "image rm sha256:velha"]);
});

test("build receives the commit it just brought, with its date", (t) => {
  const c = cenario(t, { imagem: "revy:local" }); c.rodar();
  assert.match(c.built(), /^[0-9a-f]{40} \d{4}-/); assert.equal(c.built(), c.published());
});

test("build goes without attestation: with it image would have another identity each round, and Revy would restart needlessly", () => {
  const texto = readFileSync(join(raizDoMotor(), "ops", "docker", "update.sh"), "utf8");
  const [antes] = texto.split("docker compose build");
  assert.match(antes, /^export BUILDX_NO_DEFAULT_ATTESTATIONS=1$/m);
});

test("Revy stopped by its master stays stopped", (t) => {
  const c = cenario(t, { parada: "1" }), r = c.rodar();
  assert.equal(r.status, 0, r.saida);
  assert.deepEqual(r.mudou, []);
  assert.equal(c.compose(), "versao 1");
  assert.match(r.saida, /parado/);
});

test("without backup does not update", (t) => {
  const r = cenario(t, { falha: "revy backup" }).rodar();
  assert.notEqual(r.status, 0);
  assert.ok(!r.mudou.includes(SOBE), r.mudou.join("\n"));
  assert.match(r.saida, /backup/);
});

// Else broken version would block own fix, or cover good same-day backup with its state.
test("running Revy is broken: installs new version without backing up over last good", (t) => {
  const r = cenario(t, { saude: "unhealthy", falha: "revy backup" }).rodar();
  assert.equal(r.status, 0, r.saida);
  assert.deepEqual(r.mudou, ["compose pull -q", SOBE, "image rm sha256:velha"]);
  assert.match(r.saida, /sem backup novo/);
});

test("failing download does not touch running Revy", (t) => {
  const r = cenario(t, { falha: "compose pull" }).rodar();
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.mudou, ["compose pull -q"]);
});

test("hand-changed engine file: stops and says, without losing change", (t) => {
  const c = cenario(t);
  writeFileSync(join(c.motor, "compose.yml"), "a minha versão\n");
  const r = c.rodar();
  assert.notEqual(r.status, 0);
  assert.deepEqual(r.mudou, []);
  assert.equal(c.compose(), "a minha versão");
  assert.match(r.saida, /git status/);
});

test("new version did not stay up: warns with error and keeps old image", (t) => {
  const r = cenario(t, { falha: "compose up" }).rodar();
  assert.notEqual(r.status, 0);
  assert.ok(!r.mudou.some((p) => p.startsWith("image rm")));
  assert.match(r.saida, /docker compose logs/);
});

const UPDATE = fileURLToPath(new URL("./update.ps1", import.meta.url));
const POWERSHELL = "powershell.exe";
const PS51 = process.platform === "win32"
  && spawnSync(POWERSHELL, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8", windowsHide: true }).stdout?.trim() === "5";
const PS_WINDOWS_ONLY = PS51 ? false : "Requires Windows PowerShell 5.1";
const PS_PUBLIC_IMAGE = "ghcr.io/example/revy:latest";
const PS_BACKUP = "compose exec -T revy revy backup";
const PS_UP = "compose up -d --wait --wait-timeout 600";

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

function scenario(t, { image = PS_PUBLIC_IMAGE, downloaded = "nova", failure = "" } = {}) {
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

test("Windows PowerShell updater: unchanged image skips backup and cleanup", { skip: PS_WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { downloaded: "velha" }).run();
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.calls, ["compose pull -q", PS_UP]);
  assert.match(result.output, /already on the latest version/);
});

test("Windows PowerShell updater: backup failure prevents the update", { skip: PS_WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { failure: PS_BACKUP }).run();
  assert.equal(result.status, 1, result.output);
  assert.deepEqual(result.calls, ["compose pull -q", PS_BACKUP]);
  assert.match(result.output, /backup failed/);
});

test("Windows PowerShell updater: build failure keeps the running version", { skip: PS_WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { image: "revy:local", failure: "compose build -q" }).run();
  assert.equal(result.status, 1, result.output);
  assert.deepEqual(result.calls, ["compose build -q"]);
  assert.match(result.output, /new image did not build/);
});

test("Windows PowerShell updater: startup failure reports logs and keeps the old image", { skip: PS_WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { failure: PS_UP }).run();
  assert.equal(result.status, 1, result.output);
  assert.deepEqual(result.calls, ["compose pull -q", PS_BACKUP, PS_UP]);
  assert.match(result.output, /docker compose logs revy/);
});

test("Windows PowerShell updater: image cleanup failure does not invalidate a successful update", { skip: PS_WINDOWS_ONLY }, (t) => {
  const result = scenario(t, { failure: "image rm sha256:velha" }).run();
  assert.equal(result.status, 0, result.output);
  assert.deepEqual(result.calls, ["compose pull -q", PS_BACKUP, PS_UP, "image rm sha256:velha"]);
  assert.match(result.output, /Revy Agents updated/);
});
