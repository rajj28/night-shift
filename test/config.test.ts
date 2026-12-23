import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, readSecret } from "../src/config.ts";

const dirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-config-"));
  dirs.push(dir);
  return dir;
}

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
});

function writeConfig(dir: string, value: unknown): string {
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function validConfig(): Record<string, unknown> {
  return {
    target: { owner: "rajj28", repo: "express", branch: "master" },
    github: { apiUrl: "https://api.github.com" },
    sonar: { hostUrl: "https://sonarcloud.io", organization: "org", projectKey: "key" },
    commands: { test: "npm test", lint: "npm run lint" },
    rules: { allow: ["javascript:S1481"], include: ["src/lib/"], exclude: ["src/test/"] },
    limits: { retries: 2, maxChangedLines: 200, itemTimeoutMs: 1000, nightHours: 8 },
    tirion: {
      modelProfile: "sarvam",
      profiles: {
        sarvam: {
          provider: "sarvam",
          model: "deepseekv4.1-flash-1214",
          pricing: { currency: "INR", inputPerMillion: 14, cachedInputPerMillion: 0.25, outputPerMillion: 55 }
        }
      }
    },
    paths: { stateDir: "state", runsDir: "runs", worktreesDir: ".worktrees", targetDir: "../moment-fork" }
  };
}

describe("loadConfig", () => {
  it("loads the repository config for rajj28/moment", () => {
    const config = loadConfig(join(process.cwd(), "night-shift.config.json"));
    expect(config.target).toEqual({
      owner: "rajj28",
      repo: "moment",
      branch: "develop",
      upstream: "moment/moment"
    });
    expect(config.sonar.projectKey).toBe("rajj28_moment");
    expect(config.sonar.scan).toBe("crew");
    expect(config.commands).toEqual({
      test: "bash -c 'npx nyc --reporter=lcovonly --report-dir=\"$NIGHT_SHIFT_COVERAGE_DIR\" --temp-dir=\"$NIGHT_SHIFT_COVERAGE_DIR/tmp\" --check-coverage=false npm test'",
      lint: "npm run lint"
    });
    expect(config.limits.retries).toBe(2);
    expect(config.rules.allow).toEqual([
      "javascript:S7773",
      "javascript:S6861",
      "javascript:S7767",
      "javascript:S3923",
      "javascript:S5850",
      "javascript:S2259",
      "javascript:S8786"
    ]);
    expect(config.rules.include).toEqual(["src/lib/", "src/locale/"]);
    expect(config.rules.exclude).toEqual(["src/test/"]);
    expect(config.rules.notes?.["javascript:S7767"]).toContain("Math.trunc");
    expect(config.rules.notes?.["javascript:S6861"]).toContain("exported setters");
    expect(config.proof).toEqual({
      rules: ["javascript:S2259", "javascript:S3923", "javascript:S5850", "javascript:S8786"],
      required: ["javascript:S8786"],
      file: "src/test/moment/night-shift-{id}.js",
      command:
        "node -e \"const f=process.argv[1];const p=f.slice(9,-3);const r=require('child_process').spawnSync(process.execPath,['scripts/test.js','--only='+p],{stdio:'inherit'});process.exit(r.status===null?1:r.status)\" {file}",
      hint: expect.stringContaining("QUnit"),
      timeoutMs: 120000
    });
    expect(config.paths.targetDir).toBe("../moment-fork");
    expect(config.triage).toBeUndefined();
    expect(config.tirion.modelProfile).toBe("sarvam");
    expect(config.tirion.configSet).toBe("night-shift-coder");
    expect(config.tirion.maxModelRequests).toBe(60);
    expect(config.tirion.profiles.sarvam).toEqual({
      provider: "sarvam",
      model: "deepseekv4.1-flash-1214",
      pricing: { currency: "INR", inputPerMillion: 14, cachedInputPerMillion: 0.25, outputPerMillion: 55 }
    });
  });

  it("defaults paths.linkNodeModules to false and accepts a boolean", () => {
    const dir = tempDir();
    expect(loadConfig(writeConfig(dir, validConfig())).paths.linkNodeModules).toBe(false);

    const enabled = validConfig();
    (enabled.paths as Record<string, unknown>).linkNodeModules = true;
    expect(loadConfig(writeConfig(dir, enabled)).paths.linkNodeModules).toBe(true);

    const bad = validConfig();
    (bad.paths as Record<string, unknown>).linkNodeModules = "yes";
    expect(() => loadConfig(writeConfig(dir, bad))).toThrow(/paths\.linkNodeModules/);
  });

  it("rejects unquoted shell operators in commands and proof.command", () => {
    const dir = tempDir();
    const cases: [string, (config: Record<string, unknown>) => void][] = [
      ["commands.test", (config) => {
        (config.commands as Record<string, unknown>).test = "npm test && npm run lint";
      }],
      ["commands.lint", (config) => {
        (config.commands as Record<string, unknown>).lint = "npm run lint || true";
      }],
      ["commands.test", (config) => {
        (config.commands as Record<string, unknown>).test = "npm test; npm run lint";
      }],
      ["commands.lint", (config) => {
        (config.commands as Record<string, unknown>).lint = "npm run lint | tee log";
      }]
    ];
    for (const [path, mutate] of cases) {
      const config = validConfig();
      mutate(config);
      expect(() => loadConfig(writeConfig(dir, config))).toThrow(
        new RegExp(`${path.replace(".", "\\.")}.*bash -c`)
      );
    }
    const proof = validConfig();
    proof.proof = {
      rules: ["javascript:S1481"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file} && echo done",
      hint: "Use node:test."
    };
    expect(() => loadConfig(writeConfig(dir, proof))).toThrow(/proof\.command.*bash -c/);
  });

  it("accepts a bash -c command with quoted shell operators", () => {
    const dir = tempDir();
    const config = validConfig();
    (config.commands as Record<string, unknown>).test =
      "bash -c 'npm run test:unit-only && npm run test:sqlite'";
    (config.commands as Record<string, unknown>).lint = 'bash -c "npm run lint || true"';
    config.proof = {
      rules: ["javascript:S1481"],
      file: "test/proof/{id}.test.js",
      command: "bash -c 'node --test {file}; echo done'",
      hint: "Use node:test."
    };
    const loaded = loadConfig(writeConfig(dir, config));
    expect(loaded.commands.test).toBe("bash -c 'npm run test:unit-only && npm run test:sqlite'");
    expect(loaded.commands.lint).toBe('bash -c "npm run lint || true"');
    expect(loaded.proof?.command).toBe("bash -c 'node --test {file}; echo done'");
  });

  it("defaults sonar.sources and sonar.exclusions and accepts custom values", () => {
    const dir = tempDir();
    const defaults = loadConfig(writeConfig(dir, validConfig()));
    expect(defaults.sonar.sources).toBe("src");
    expect(defaults.sonar.exclusions).toBe("src/test/**");

    const custom = validConfig();
    (custom.sonar as Record<string, unknown>).sources = "lib";
    (custom.sonar as Record<string, unknown>).exclusions = "test/**";
    const loaded = loadConfig(writeConfig(dir, custom));
    expect(loaded.sonar.sources).toBe("lib");
    expect(loaded.sonar.exclusions).toBe("test/**");

    const bad = validConfig();
    (bad.sonar as Record<string, unknown>).sources = "";
    expect(() => loadConfig(writeConfig(dir, bad))).toThrow(/sonar.sources/);
  });

  it("loads the knex, nodemailer and mathjs target configs", () => {
    const knex = loadConfig(join(process.cwd(), "night-shift.knex.json"));
    expect(knex.target).toEqual({
      owner: "rajj28",
      repo: "knex",
      branch: "master",
      upstream: "knex/knex"
    });
    expect(knex.sonar.projectKey).toBe("rajj28_knex");
    expect(knex.sonar.sources).toBe("lib");
    expect(knex.sonar.exclusions).toBe("test/**");
    expect(knex.commands).toEqual({
      test: "bash -c 'npx nyc --reporter=lcovonly --report-dir=\"$NIGHT_SHIFT_COVERAGE_DIR\" --temp-dir=\"$NIGHT_SHIFT_COVERAGE_DIR/tmp\" --check-coverage=false bash -c \"npm run test:unit-only && npm run test:sqlite\"'",
      lint: "npm run lint"
    });
    expect(knex.rules.allow).toEqual([
      "javascript:S7773",
      "javascript:S7737",
      "javascript:S8786",
      "javascript:S930",
      "javascript:S3403",
      "javascript:S7767",
      "javascript:S2871"
    ]);
    expect(knex.rules.include).toEqual(["lib/"]);
    expect(knex.rules.exclude).toEqual(["test/"]);
    expect(knex.rules.notes?.["javascript:S7773"]).toContain("Number.isNaN");
    expect(knex.rules.notes?.["javascript:S7767"]).toContain("Math.trunc");
    expect(knex.rules.notes?.["javascript:S2871"]).toContain("sort()");
    expect(knex.rules.notes?.["javascript:S7781"]).toBeUndefined();
    expect(knex.rules.notes?.["javascript:S7755"]).toBeUndefined();
    expect(knex.rules.notes?.["javascript:S7718"]).toBeUndefined();
    for (const rule of Object.keys(knex.rules.notes ?? {})) {
      expect(knex.rules.allow).toContain(rule);
    }
    expect(knex.proof).toEqual({
      rules: ["night-shift:reported-bug", "javascript:S8786", "javascript:S930", "javascript:S3403", "javascript:S2871"],
      required: ["javascript:S8786"],
      file: "test/unit/night-shift/{id}.js",
      command: "npx mocha --exit -t 60000 {file}",
      hint: expect.stringContaining("Mocha"),
      timeoutMs: 120000
    });
    expect(knex.proof?.hint).toContain("toSQL()");
    for (const rule of knex.proof?.rules ?? []) {
      if (rule === "night-shift:reported-bug") continue;
      expect(knex.rules.allow).toContain(rule);
    }
    expect(knex.reports?.map((report) => report.number)).toEqual([
      6124, 5307, 5175, 6354, 6134, 5775
    ]);
    expect(knex.reports?.[0]).toEqual({
      number: 6124,
      project: "knex",
      title: "delete with a join quotes onVal values as column names",
      file: "lib/dialects/postgres/query/pg-querycompiler.js",
      symptom: expect.stringContaining("onVal")
    });
    expect(knex.paths.stateDir).toBe("state/knex");
    expect(knex.paths.targetDir).toBe("../knex-fork");
    expect(knex.triage).toBeUndefined();

    const nodemailer = loadConfig(join(process.cwd(), "night-shift.nodemailer.json"));
    expect(nodemailer.target).toEqual({
      owner: "rajj28",
      repo: "nodemailer",
      branch: "master",
      upstream: "nodemailer/nodemailer"
    });
    expect(nodemailer.sonar.projectKey).toBe("rajj28_nodemailer");
    expect(nodemailer.sonar.sources).toBe("src");
    expect(nodemailer.sonar.exclusions).toBe("test/**");
    expect(nodemailer.commands).toEqual({
      test: "bash -c 'npx c8 --reporter=lcovonly --reports-dir=\"$NIGHT_SHIFT_COVERAGE_DIR\" --temp-directory=\"$NIGHT_SHIFT_COVERAGE_DIR/tmp\" npm test'",
      lint: "npm run lint"
    });
    expect(nodemailer.rules.allow).toEqual([
      "typescript:S7773",
      "typescript:S8786",
      "typescript:S2310",
      "typescript:S6324",
      "typescript:S6861"
    ]);
    expect(nodemailer.rules.include).toEqual(["src/"]);
    expect(nodemailer.rules.exclude).toEqual(["test/"]);
    expect(nodemailer.rules.notes?.["typescript:S7773"]).toContain("Number.isNaN");
    expect(nodemailer.rules.notes?.["typescript:S6861"]).toContain("exported setters");
    expect(nodemailer.rules.notes?.["javascript:S7758"]).toBeUndefined();
    expect(nodemailer.rules.notes?.["javascript:S7763"]).toBeUndefined();
    for (const rule of Object.keys(nodemailer.rules.notes ?? {})) {
      expect(nodemailer.rules.allow).toContain(rule);
    }
    expect(nodemailer.proof).toEqual({
      rules: ["typescript:S8786", "typescript:S2310", "typescript:S6324"],
      required: ["typescript:S8786"],
      file: "test/night-shift/{id}-test.ts",
      command: "bash -c 'node scripts/build.js --generate-only && node --import tsx --test {file}'",
      hint: expect.stringContaining("node:test"),
      timeoutMs: 120000
    });
    for (const rule of nodemailer.proof?.rules ?? []) {
      expect(nodemailer.rules.allow).toContain(rule);
    }
    expect(nodemailer.rules.allow.some((rule) => rule.startsWith("javascript:"))).toBe(false);
    expect(nodemailer.paths.stateDir).toBe("state/nodemailer");
    expect(nodemailer.paths.targetDir).toBe("../nodemailer-fork");
    expect(nodemailer.triage).toBeUndefined();
    expect(nodemailer.paths.linkNodeModules).toBe(true);
    expect(knex.paths.linkNodeModules).toBe(true);

    const mathjs = loadConfig(join(process.cwd(), "night-shift.mathjs.json"));
    expect(mathjs.target).toEqual({
      owner: "rajj28",
      repo: "mathjs",
      branch: "develop",
      upstream: "josdejong/mathjs"
    });
    expect(mathjs.sonar.projectKey).toBe("rajj28_mathjs");
    expect(mathjs.sonar.sources).toBe("src");
    expect(mathjs.sonar.exclusions).toBe("test/**");
    expect(mathjs.commands).toEqual({
      test: "bash -c 'npx c8 --reporter=lcovonly --reports-dir=\"$NIGHT_SHIFT_COVERAGE_DIR\" --temp-directory=\"$NIGHT_SHIFT_COVERAGE_DIR/tmp\" npm run test:src'",
      lint: "npx eslint --no-eslintrc -c .eslintrc.cjs --resolve-plugins-relative-to . --max-warnings 0 src/ test/ types/"
    });
    expect(mathjs.commands.lint).toContain("--no-eslintrc");
    expect(mathjs.rules.allow).toEqual([
      "javascript:S5850",
      "javascript:S8786"
    ]);
    expect(mathjs.rules.include).toEqual(["src/"]);
    expect(mathjs.rules.exclude).toEqual(["test/"]);
    for (const rule of Object.keys(mathjs.rules.notes ?? {})) {
      expect(mathjs.rules.allow).toContain(rule);
    }
    expect(mathjs.proof).toEqual({
      rules: ["night-shift:reported-bug", "javascript:S5850", "javascript:S8786"],
      required: ["javascript:S8786"],
      file: "test/unit-tests/night-shift/{id}.test.js",
      command: "npx mocha --exit -t 60000 {file}",
      hint: expect.stringContaining("Mocha"),
      timeoutMs: 120000
    });
    for (const rule of mathjs.proof?.rules ?? []) {
      if (rule === "night-shift:reported-bug") continue;
      expect(mathjs.rules.allow).toContain(rule);
    }
    expect(mathjs.reports?.map((report) => report.number)).toEqual([
      2518, 2967, 3839, 3726, 3813, 3787,
      3883, 3729, 3754, 3862, 3849, 3890, 1724, 3820, 3766
    ]);
    expect(mathjs.reports?.[0]).toEqual({
      number: 2518,
      project: "mathjs",
      title: "temperatures in different units never compare as equal",
      file: "src/function/relational/compareUnits.js",
      symptom: expect.stringContaining("math.equal")
    });
    expect(mathjs.triage).toEqual({
      repo: "josdejong/mathjs",
      label: "bug",
      max: 60
    });
    expect(mathjs.investigator).toEqual({
      baseUrl: "https://api.sarvam.ai/v2",
      maxModelCalls: 6,
      timeoutMs: 60000
    });
    expect(mathjs.paths.stateDir).toBe("state/mathjs");
    expect(mathjs.paths.targetDir).toBe("../mathjs-fork");
    expect(mathjs.paths.linkNodeModules).toBe(true);
  });

  it("accepts every night-shift config in the repository root", () => {
    const files = readdirSync(process.cwd())
      .filter((name) => /^night-shift.*\.json$/.test(name))
      .sort();
    expect(files).toContain("night-shift.config.json");
    expect(files).toContain("night-shift.knex.json");
    expect(files).toContain("night-shift.nodemailer.json");
    expect(files).toContain("night-shift.mathjs.json");
    for (const name of files) {
      const loaded = loadConfig(join(process.cwd(), name));
      expect(loaded.tirion.configSet).toBe("night-shift-coder");
      expect(loaded.tirion.maxModelRequests).toBe(60);
    }
    const nodemailer = loadConfig(join(process.cwd(), "night-shift.nodemailer.json"));
    expect(nodemailer.proof?.command).toContain("--generate-only");
    expect(nodemailer.paths.linkNodeModules).toBe(true);
    const knex = loadConfig(join(process.cwd(), "night-shift.knex.json"));
    expect(knex.paths.linkNodeModules).toBe(true);
    const mathjs = loadConfig(join(process.cwd(), "night-shift.mathjs.json"));
    expect(mathjs.paths.linkNodeModules).toBe(true);
  });

  it("defaults sonar.scan to automatic and rejects unknown modes", () => {
    const dir = tempDir();
    const config = validConfig();
    expect(loadConfig(writeConfig(dir, config)).sonar.scan).toBe("automatic");

    const bad = validConfig();
    (bad.sonar as Record<string, unknown>).scan = "sometimes";
    expect(() => loadConfig(writeConfig(dir, bad))).toThrow(/sonar.scan/);
  });

  it("rejects a missing required section", () => {
    const dir = tempDir();
    const config = validConfig();
    delete config.target;
    expect(() => loadConfig(writeConfig(dir, config))).toThrow(/target must be an object/);
  });

  it("rejects an unknown model profile", () => {
    const dir = tempDir();
    const config = validConfig();
    (config.tirion as Record<string, unknown>).modelProfile = "missing";
    expect(() => loadConfig(writeConfig(dir, config))).toThrow(/not defined in tirion.profiles/);
  });

  it("accepts tirion.configSet and tirion.maxModelRequests and rejects invalid values", () => {
    const dir = tempDir();
    const base = loadConfig(writeConfig(dir, validConfig()));
    expect(base.tirion.configSet).toBeUndefined();
    expect(base.tirion.maxModelRequests).toBeUndefined();

    const withFields = validConfig();
    (withFields.tirion as Record<string, unknown>).configSet = "night-shift-coder";
    (withFields.tirion as Record<string, unknown>).maxModelRequests = 60;
    const loaded = loadConfig(writeConfig(dir, withFields));
    expect(loaded.tirion.configSet).toBe("night-shift-coder");
    expect(loaded.tirion.maxModelRequests).toBe(60);

    for (const value of ["", "has space", "bad/slash", "bad.dot", 42, null]) {
      const config = validConfig();
      (config.tirion as Record<string, unknown>).configSet = value;
      expect(() => loadConfig(writeConfig(dir, config))).toThrow(/tirion\.configSet/);
    }
    for (const value of [0, -1, 1.5, "60", null]) {
      const config = validConfig();
      (config.tirion as Record<string, unknown>).maxModelRequests = value;
      expect(() => loadConfig(writeConfig(dir, config))).toThrow(/tirion\.maxModelRequests/);
    }
  });

  it("rejects invalid limits and rule entries", () => {
    const dir = tempDir();
    const config = validConfig();
    (config.limits as Record<string, unknown>).maxChangedLines = 0;
    expect(() => loadConfig(writeConfig(dir, config))).toThrow(/limits.maxChangedLines/);

    const badRules = validConfig();
    (badRules.rules as Record<string, unknown>).allow = [42];
    expect(() => loadConfig(writeConfig(dir, badRules))).toThrow(/rules.allow/);
  });

  it("parses rules.held and rejects an unknown rule", () => {
    const dir = tempDir();
    const withHeld = validConfig();
    (withHeld.rules as Record<string, unknown>).held = [
      { rule: "javascript:S1481", file: "src/lib/a.js", reason: "held for human review" }
    ];
    const loaded = loadConfig(writeConfig(dir, withHeld));
    expect(loaded.rules.held).toEqual([
      { rule: "javascript:S1481", file: "src/lib/a.js", reason: "held for human review" }
    ]);

    const unknown = validConfig();
    (unknown.rules as Record<string, unknown>).held = [
      { rule: "javascript:S9999", file: "src/lib/a.js", reason: "held for human review" }
    ];
    expect(() => loadConfig(writeConfig(dir, unknown))).toThrow(
      /rules\.held entry "javascript:S9999" must be in rules\.allow/
    );

    const emptyReason = validConfig();
    (emptyReason.rules as Record<string, unknown>).held = [
      { rule: "javascript:S1481", file: "src/lib/a.js", reason: "" }
    ];
    expect(() => loadConfig(writeConfig(dir, emptyReason))).toThrow(/rules\.held\[0\]\.reason/);
  });

  it("holds the configured findings in the knex and nodemailer configs", () => {
    const knex = loadConfig(join(process.cwd(), "night-shift.knex.json"));
    expect(knex.rules.held).toEqual([
      {
        rule: "javascript:S8786",
        file: "lib/dialects/postgres/index.js",
        reason: "held for human review"
      }
    ]);
    const nodemailer = loadConfig(join(process.cwd(), "night-shift.nodemailer.json"));
    expect(nodemailer.rules.held).toEqual([
      {
        rule: "typescript:S8786",
        file: "src/smtp-connection/index.ts",
        reason: "held for human review"
      }
    ]);
    const moment = loadConfig(join(process.cwd(), "night-shift.config.json"));
    expect(moment.rules.held).toBeUndefined();
  });

  it("rejects missing include, exclude, targetDir and invalid notes", () => {
    const dir = tempDir();
    const missingInclude = validConfig();
    delete (missingInclude.rules as Record<string, unknown>).include;
    expect(() => loadConfig(writeConfig(dir, missingInclude))).toThrow(/rules.include/);

    const missingExclude = validConfig();
    delete (missingExclude.rules as Record<string, unknown>).exclude;
    expect(() => loadConfig(writeConfig(dir, missingExclude))).toThrow(/rules.exclude/);

    const missingTargetDir = validConfig();
    delete (missingTargetDir.paths as Record<string, unknown>).targetDir;
    expect(() => loadConfig(writeConfig(dir, missingTargetDir))).toThrow(/paths.targetDir/);

    const badNotes = validConfig();
    (badNotes.rules as Record<string, unknown>).notes = { "javascript:S7767": 42 };
    expect(() => loadConfig(writeConfig(dir, badNotes))).toThrow(/rules.notes.javascript:S7767/);
  });

  it("accepts a valid proof block and rejects invalid proof blocks", () => {
    const dir = tempDir();
    const withProof = validConfig();
    withProof.proof = {
      rules: ["javascript:S1481"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test and assert."
    };
    const loaded = loadConfig(writeConfig(dir, withProof));
    expect(loaded.proof).toEqual({
      ...(withProof.proof as Record<string, unknown>),
      timeoutMs: 120000
    });

    const customTimeout = validConfig();
    customTimeout.proof = {
      rules: ["javascript:S1481"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test and assert.",
      timeoutMs: 5000
    };
    expect(loadConfig(writeConfig(dir, customTimeout)).proof?.timeoutMs).toBe(5000);

    const badTimeout = validConfig();
    badTimeout.proof = {
      rules: ["javascript:S1481"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test and assert.",
      timeoutMs: 0
    };
    expect(() => loadConfig(writeConfig(dir, badTimeout))).toThrow(/proof.timeoutMs/);

    const notAllowed = validConfig();
    notAllowed.proof = {
      rules: ["javascript:S9999"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    expect(() => loadConfig(writeConfig(dir, notAllowed))).toThrow(/proof.rules/);

    const absolute = validConfig();
    absolute.proof = {
      rules: ["javascript:S1481"],
      file: "/tmp/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    expect(() => loadConfig(writeConfig(dir, absolute))).toThrow(/proof.file/);

    const parent = validConfig();
    parent.proof = {
      rules: ["javascript:S1481"],
      file: "../{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    expect(() => loadConfig(writeConfig(dir, parent))).toThrow(/proof.file/);

    const noId = validConfig();
    noId.proof = {
      rules: ["javascript:S1481"],
      file: "test/proof/fixed.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    expect(() => loadConfig(writeConfig(dir, noId))).toThrow(/proof.file/);

    const noFile = validConfig();
    noFile.proof = {
      rules: ["javascript:S1481"],
      file: "test/proof/{id}.test.js",
      command: "node --test",
      hint: "Use node:test."
    };
    expect(() => loadConfig(writeConfig(dir, noFile))).toThrow(/proof.command/);

    const noHint = validConfig();
    noHint.proof = {
      rules: ["javascript:S1481"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}"
    };
    expect(() => loadConfig(writeConfig(dir, noHint))).toThrow(/proof.hint/);

    const requiredNotInRules = validConfig();
    requiredNotInRules.proof = {
      rules: ["javascript:S1481"],
      required: ["javascript:S9999"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    expect(() => loadConfig(writeConfig(dir, requiredNotInRules))).toThrow(/proof\.required/);

    const requiredNotArray = validConfig();
    requiredNotArray.proof = {
      rules: ["javascript:S1481"],
      required: "javascript:S1481",
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    expect(() => loadConfig(writeConfig(dir, requiredNotArray))).toThrow(/proof\.required/);
  });

  it("parses reports and rejects invalid report settings", () => {
    const dir = tempDir();
    const report = {
      number: 3829,
      project: "mathjs",
      title: "isPrime calls some large composite numbers prime",
      file: "src/lib/a.js",
      symptom: "math.isPrime returns true for a composite."
    };
    const proof = {
      rules: ["night-shift:reported-bug", "javascript:S1481"],
      file: "test/proof/{id}.test.js",
      command: "node --test {file}",
      hint: "Use node:test."
    };
    const withReport = (mutate: (config: Record<string, unknown>) => void): Record<string, unknown> => {
      const config = validConfig();
      config.proof = { ...proof, rules: [...proof.rules] };
      config.reports = [{ ...report }];
      mutate(config);
      return config;
    };

    const loaded = loadConfig(writeConfig(dir, withReport(() => undefined)));
    expect(loaded.reports).toEqual([report]);

    const badNumber = [0, -1, 1.5, "3829"];
    for (const number of badNumber) {
      const config = withReport((entry) => {
        (entry.reports as Record<string, unknown>[])[0]!.number = number;
      });
      expect(() => loadConfig(writeConfig(dir, config))).toThrow(/reports\[0\]\.number/);
    }

    const duplicate = withReport((entry) => {
      entry.reports = [{ ...report }, { ...report }];
    });
    expect(() => loadConfig(writeConfig(dir, duplicate))).toThrow(/reports\[1\]\.number must be unique/);

    for (const field of ["project", "title", "file", "symptom"]) {
      const config = withReport((entry) => {
        (entry.reports as Record<string, unknown>[])[0]![field] = "  ";
      });
      expect(() => loadConfig(writeConfig(dir, config))).toThrow(
        new RegExp(`reports\\[0\\]\\.${field}`)
      );
    }

    for (const file of ["/tmp/a.js", "../a.js", "src/test/a.js", "other/a.js"]) {
      const config = withReport((entry) => {
        (entry.reports as Record<string, unknown>[])[0]!.file = file;
      });
      expect(() => loadConfig(writeConfig(dir, config))).toThrow(/reports\[0\]\.file/);
    }

    const noProof = withReport((entry) => {
      delete entry.proof;
    });
    expect(() => loadConfig(writeConfig(dir, noProof))).toThrow(/reports require proof/);

    const proofWithoutRule = withReport((entry) => {
      (entry.proof as Record<string, unknown>).rules = ["javascript:S1481"];
    });
    expect(() => loadConfig(writeConfig(dir, proofWithoutRule))).toThrow(
      /proof\.rules must include "night-shift:reported-bug"/
    );

    const notArray = withReport((entry) => {
      entry.reports = { number: 3829 };
    });
    expect(() => loadConfig(writeConfig(dir, notArray))).toThrow(/reports must be an array/);
  });

  it("parses triage and rejects invalid triage settings", () => {
    const dir = tempDir();
    const withTriage = (mutate: (config: Record<string, unknown>) => void): Record<string, unknown> => {
      const config = validConfig();
      config.triage = { repo: "josdejong/mathjs", label: "bug", max: 60 };
      mutate(config);
      return config;
    };

    const loaded = loadConfig(writeConfig(dir, withTriage(() => undefined)));
    expect(loaded.triage).toEqual({ repo: "josdejong/mathjs", label: "bug", max: 60 });
    expect(loadConfig(writeConfig(dir, validConfig())).triage).toBeUndefined();

    for (const max of [1, 100]) {
      const config = withTriage((entry) => {
        (entry.triage as Record<string, unknown>).max = max;
      });
      expect(loadConfig(writeConfig(dir, config)).triage?.max).toBe(max);
    }
    for (const max of [0, -1, 101, 1.5, "60"]) {
      const config = withTriage((entry) => {
        (entry.triage as Record<string, unknown>).max = max;
      });
      expect(() => loadConfig(writeConfig(dir, config))).toThrow(/triage\.max/);
    }
    for (const repo of ["", "mathjs", "a/b/c", "a /b", "a/ b"]) {
      const config = withTriage((entry) => {
        (entry.triage as Record<string, unknown>).repo = repo;
      });
      expect(() => loadConfig(writeConfig(dir, config))).toThrow(/triage\.repo/);
    }
    const noLabel = withTriage((entry) => {
      (entry.triage as Record<string, unknown>).label = " ";
    });
    expect(() => loadConfig(writeConfig(dir, noLabel))).toThrow(/triage\.label/);
    const notObject = withTriage((entry) => {
      entry.triage = "mathjs";
    });
    expect(() => loadConfig(writeConfig(dir, notObject))).toThrow(/triage must be an object/);
  });

  it("loads the optional investigator section with defaults", () => {
    const dir = tempDir();
    const config = validConfig();
    config.investigator = { baseUrl: "https://api.example.com" };
    const loaded = loadConfig(writeConfig(dir, config));
    expect(loaded.investigator).toEqual({
      baseUrl: "https://api.example.com",
      maxModelCalls: 6,
      timeoutMs: 60000
    });
  });

  it("accepts custom investigator limits", () => {
    const dir = tempDir();
    const config = validConfig();
    config.investigator = { baseUrl: "https://api.example.com", maxModelCalls: 2, timeoutMs: 1 };
    const loaded = loadConfig(writeConfig(dir, config));
    expect(loaded.investigator).toEqual({
      baseUrl: "https://api.example.com",
      maxModelCalls: 2,
      timeoutMs: 1
    });
  });

  it("leaves investigator absent when the section is missing", () => {
    const dir = tempDir();
    const loaded = loadConfig(writeConfig(dir, validConfig()));
    expect(loaded.investigator).toBeUndefined();
  });

  it("rejects invalid investigator settings", () => {
    const dir = tempDir();
    const http = validConfig();
    http.investigator = { baseUrl: "http://api.example.com" };
    expect(() => loadConfig(writeConfig(dir, http))).toThrow(/investigator.baseUrl/);

    const tooMany = validConfig();
    tooMany.investigator = { baseUrl: "https://api.example.com", maxModelCalls: 7 };
    expect(() => loadConfig(writeConfig(dir, tooMany))).toThrow(/investigator.maxModelCalls/);

    const tooFew = validConfig();
    tooFew.investigator = { baseUrl: "https://api.example.com", maxModelCalls: 1 };
    expect(() => loadConfig(writeConfig(dir, tooFew))).toThrow(/investigator.maxModelCalls/);

    const fractional = validConfig();
    fractional.investigator = { baseUrl: "https://api.example.com", maxModelCalls: 2.5 };
    expect(() => loadConfig(writeConfig(dir, fractional))).toThrow(/investigator.maxModelCalls/);

    const tooLong = validConfig();
    tooLong.investigator = { baseUrl: "https://api.example.com", timeoutMs: 60001 };
    expect(() => loadConfig(writeConfig(dir, tooLong))).toThrow(/investigator.timeoutMs/);

    const tooShort = validConfig();
    tooShort.investigator = { baseUrl: "https://api.example.com", timeoutMs: 0 };
    expect(() => loadConfig(writeConfig(dir, tooShort))).toThrow(/investigator.timeoutMs/);

    const missingBase = validConfig();
    missingBase.investigator = { maxModelCalls: 3 };
    expect(() => loadConfig(writeConfig(dir, missingBase))).toThrow(/investigator.baseUrl/);
  });

  it("reports invalid JSON with the file path", () => {
    const dir = tempDir();
    const path = join(dir, "broken.json");
    writeFileSync(path, "{ not json");
    expect(() => loadConfig(path)).toThrow(/Cannot read config/);
  });
});

describe("readSecret", () => {
  it("reads and trims the secret from the file named by the env var", () => {
    const dir = tempDir();
    const secretPath = join(dir, "token");
    writeFileSync(secretPath, "  s3cret-value\n");
    setEnv("NIGHT_SHIFT_TEST_TOKEN_FILE", secretPath);
    expect(readSecret("NIGHT_SHIFT_TEST_TOKEN_FILE")).toBe("s3cret-value");
  });

  it("throws when the env var is missing", () => {
    setEnv("NIGHT_SHIFT_TEST_MISSING_FILE", undefined);
    expect(() => readSecret("NIGHT_SHIFT_TEST_MISSING_FILE")).toThrow(/Missing environment variable/);
  });

  it("throws when the secret file is missing or empty", () => {
    const dir = tempDir();
    setEnv("NIGHT_SHIFT_TEST_TOKEN_FILE", join(dir, "absent"));
    expect(() => readSecret("NIGHT_SHIFT_TEST_TOKEN_FILE")).toThrow(/Cannot read secret file/);

    const emptyPath = join(dir, "empty");
    writeFileSync(emptyPath, " \n");
    setEnv("NIGHT_SHIFT_TEST_TOKEN_FILE", emptyPath);
    expect(() => readSecret("NIGHT_SHIFT_TEST_TOKEN_FILE")).toThrow(/is empty/);
  });
});
