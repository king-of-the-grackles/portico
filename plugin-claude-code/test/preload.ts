// Runs before every test file. No test may reach the real home folder: Codex's config.toml and hooks.json there, Claude
// Code's settings and Portico's computer file are someone's real setup, and a join or leave under test rewrites them.
// homedir() answers a fresh folder instead; a test that wants a home of its own still passes one in its env.
//
// Every temp folder a test makes goes under one folder for the run, and that folder is removed when the run ends.
// tmpdir() answers it, and TMPDIR names it for the programs a test starts. The removal is an afterAll here, which
// `bun test` runs once after the last test file; it does not run process.on("exit") handlers, so a test cannot rely on
// one to clean up. A run that is killed leaves its one folder behind.
import { afterAll, mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";

// The name is short on purpose. A Unix socket's path holds 103 bytes on macOS, the temp folder there is already about
// 48, and a test's socket sits under this folder: every byte here comes out of what a test has left for its own path.
const runDir = mkdtempSync(join(os.tmpdir(), "pt-"));
process.env.TMPDIR = runDir;
const tmpdir = () => runDir;

const home = join(runDir, "home");
mkdirSync(home);
const homedir = () => home;

mock.module("node:os", () => ({ ...os, homedir, tmpdir, default: { ...os, homedir, tmpdir } }));

// Nor a real keychain: every signing key a test makes is kept in a file in the test's own folder. A test of the
// keychain's commands hands in a fake runner and says so in the env it passes.
process.env.PORTICO_KEY_STORAGE = "file";

afterAll(() => {
  rmSync(runDir, { recursive: true, force: true });
});
