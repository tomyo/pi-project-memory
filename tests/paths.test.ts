import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import {
	assertContainedMarkdown,
	containsVcsMetadataSegment,
	initializeProjectPaths,
	isContainedPath,
	isMarkdownPath,
	normalizePathInput,
	resolveProjectPaths,
	sanitizeProjectKey,
} from "../src/paths.ts";
import { compareAndSwapLastDreamAt, readState } from "../src/store.ts";
import { createTempDirectory, removeTempDirectory, shellPath, skipOnWindows } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
let isolatedAgentDir: string;

before(async () => {
	isolatedAgentDir = await mkdtemp(join(tmpdir(), "pi-memory-path-tests-agent-"));
	process.env.PI_CODING_AGENT_DIR = isolatedAgentDir;
});

after(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	await removeTempDirectory(isolatedAgentDir);
});

test("VCS metadata detection uses exact path segments", () => {
	for (const path of [".git/config", "nested/.hg/store", "a/.SVN/entries", ".bzr/x", ".jj/x", ".sl/x"])
		assert.equal(containsVcsMetadataSegment(path), true, path);
	for (const path of [".github/workflows/test.yml", "git-notes.md", "target.svn.md", "nested/git/file"])
		assert.equal(containsVcsMetadataSegment(path), false, path);
});

test("autoMemoryDirectory accepts safe paths and falls back for invalid overrides", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-paths-");
	const override = join(root, "custom-memory");
	const paths = await resolveProjectPaths(root, override);
	assert.ok(paths.namespaceDir?.startsWith(join(isolatedAgentDir, "project-memory", "projects")));
	assert.equal(paths.memoryDir, override);
	for (const invalid of [
		"relative-memory",
		"/",
		"\0bad",
		"~/",
		"~/.",
		"~/..",
		"~/../escape",
		join(root, ".git", "memory"),
	]) {
		const fallback = await resolveProjectPaths(root, invalid);
		assert.notEqual(fallback.memoryDir, invalid);
		assert.match(fallback.memoryDir, /project-memory.*projects.*memory/);
	}
});

test("local storage defaults to .pi and takes precedence over absolute overrides", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-local-default-");
	const projectRoot = await realpath(root);
	const paths = await resolveProjectPaths(root, join(root, "override"), true);
	assert.equal(paths.memoryDir, join(projectRoot, ".pi", "memory"));
	assert.deepEqual(await resolveProjectPaths(root, paths.memoryDir), paths);
	await initializeProjectPaths(paths);
	await assert.rejects(stat(join(projectRoot, ".pi", "memory-state")), { code: "ENOENT" });
	assert.equal(paths.stateFile, join(paths.baseDir, "state.json"));
	assert.deepEqual(await resolveProjectPaths(root, null, true, ".pi"), paths);
});

test("custom local containers select both roots without migrating existing memory or state", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-local-custom-");
	const defaults = await resolveProjectPaths(root, null, true);
	await initializeProjectPaths(defaults);
	await writeFile(join(defaults.memoryDir, "fact.md"), "old memory\n");
	await writeFile(defaults.stateFile, '{"schemaVersion":1,"lastDreamAt":123}\n');
	const custom = await resolveProjectPaths(root, join(root, "ignored-override"), true, ".em");
	assert.equal(custom.projectRoot, defaults.projectRoot);
	assert.equal(custom.projectKey, defaults.projectKey);
	assert.equal(custom.memoryDir, join(defaults.projectRoot, ".em", "memory"));
	assert.deepEqual(await resolveProjectPaths(root, custom.memoryDir), custom);
	assert.equal(custom.stateFile, join(custom.baseDir, "state.json"));
	assert.notEqual(custom.locksDir, defaults.locksDir);
	assert.notEqual(custom.dreamStateFile, defaults.dreamStateFile);
	assert.ok(custom.locksDir.startsWith(join(isolatedAgentDir, "project-memory", "memory-roots")));
	await assert.rejects(stat(custom.baseDir), { code: "ENOENT" });
	await assert.rejects(stat(custom.memoryDir), { code: "ENOENT" });
	await initializeProjectPaths(custom);
	assert.deepEqual(await resolveProjectPaths(root, null, true, ".em"), custom);
	await assert.rejects(readFile(join(custom.memoryDir, "fact.md")), { code: "ENOENT" });
	await assert.rejects(readFile(custom.stateFile), { code: "ENOENT" });
	assert.equal(await readFile(join(defaults.memoryDir, "fact.md"), "utf8"), "old memory\n");
	assert.equal(await readFile(defaults.stateFile, "utf8"), '{"schemaVersion":1,"lastDreamAt":123}\n');
	assert.deepEqual(await resolveProjectPaths(root, null, true), defaults);
});

test("a moved checkout retains Markdown but starts fresh Dream state despite a legacy marker", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-local-move-");
	const original = join(root, "original");
	const relocated = join(root, "relocated");
	await mkdir(original);
	const paths = await resolveProjectPaths(original, null, true, ".em");
	await initializeProjectPaths(paths);
	await writeFile(join(paths.memoryDir, "fact.md"), "portable memory\n");
	assert.equal(await compareAndSwapLastDreamAt(paths, 0, 123), true);
	const legacy = join(paths.projectRoot, ".em", "memory-state");
	await mkdir(legacy, { recursive: true });
	await writeFile(join(legacy, ".project-root"), `${paths.projectRoot}\n`);
	await rename(original, relocated);

	const moved = await resolveProjectPaths(relocated, null, true, ".em");
	await initializeProjectPaths(moved);
	assert.equal(await readFile(join(moved.memoryDir, "fact.md"), "utf8"), "portable memory\n");
	assert.equal(
		await readFile(join(moved.projectRoot, ".em", "memory-state", ".project-root"), "utf8"),
		`${paths.projectRoot}\n`,
	);
	assert.equal((await readState(moved)).lastDreamAt, 0);
	assert.notEqual(moved.dreamStateFile, paths.dreamStateFile);
	assert.notEqual(moved.locksDir, paths.locksDir);
});

test("exported path API independently validates the local container", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-local-validation-");
	const defaults = await resolveProjectPaths(root, null, true);
	const reserved = [
		"CON",
		"PRN",
		"AUX",
		"NUL",
		"CONIN$",
		"CONOUT$",
		"CLOCK$",
		...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
		...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
	];
	const invalid: unknown[] = [
		undefined,
		null,
		false,
		42,
		{},
		[],
		"",
		".",
		"..",
		"../escape",
		"..\\escape",
		"a/../../b",
		"/absolute",
		"C:\\memory",
		"C:memory",
		"\\\\server\\share",
		"~/memory",
		"a/b",
		"a\\b",
		".git",
		".GIT",
		".hg",
		".svn",
		".bzr",
		".jj",
		".sl",
		"memory.",
		"memory ",
		" memory",
		"a\0b",
		"a\nb",
		"a\tb",
		"memory\n",
		"memory\r",
		"a:b",
		"a*b",
		"a?b",
		"a|b",
		'a"b',
		"a<b",
		"a>b",
		"a".repeat(256),
		"COM\u00b9",
		"LPT\u00b2",
		"\uFF0Egit",
		...reserved.flatMap((name) => [name, `${name.toLowerCase()}.txt`]),
	];
	for (const name of invalid)
		assert.deepEqual(await resolveProjectPaths(root, null, true, name as string), defaults, String(name));
	for (const name of [".em", "memory", "project-memory", "memory_v2", "Memory.2"]) {
		const paths = await resolveProjectPaths(root, null, true, name);
		assert.equal(paths.memoryDir, join(defaults.projectRoot, name, "memory"));
		assert.deepEqual(await resolveProjectPaths(root, paths.memoryDir), paths);
	}
});

test("container configuration has no effect outside local storage mode", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-nonlocal-container-");
	for (const override of [null, join(root, "custom-memory")]) {
		const defaults = await resolveProjectPaths(root, override);
		assert.deepEqual(await resolveProjectPaths(root, override, false, ".em"), defaults);
		assert.deepEqual(await resolveProjectPaths(root, override, false, "../escape"), defaults);
	}
});

test("default and explicitly equivalent memory roots share coordination paths", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-default-coordination-");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	});
	const project = join(root, "project");
	await mkdir(project);
	const defaults = await resolveProjectPaths(project);
	const explicitBeforeCreation = await resolveProjectPaths(project, defaults.memoryDir);
	await initializeProjectPaths(defaults);
	const explicitAfterCreation = await resolveProjectPaths(project, defaults.memoryDir);
	const alias = join(root, "memory-alias");
	await symlink(defaults.memoryDir, alias, process.platform === "win32" ? "junction" : "dir");
	const equivalent = [explicitBeforeCreation, explicitAfterCreation];
	if (process.platform === "win32") {
		await assert.rejects(resolveProjectPaths(project, alias), /Memory root must not be a symlink or junction/);
	} else equivalent.push(await resolveProjectPaths(project, alias));
	for (const paths of equivalent) {
		assert.equal(paths.locksDir, defaults.locksDir);
		assert.equal(paths.dreamStateFile, defaults.dreamStateFile);
	}
});

test("custom roots isolate state and share locks by canonical memory namespace", async (t) => {
	if (skipOnWindows(t, "unprivileged directory symlinks fall back to file links, so realpath fails")) return;
	const root = await createTempDirectory(t, "pi-memory-custom-root-");
	const [projectOne, projectTwo] = [join(root, "one"), join(root, "two")];
	await Promise.all([mkdir(projectOne), mkdir(projectTwo)]);
	const shared = join(root, "shared-memory");
	const first = await resolveProjectPaths(projectOne, shared);
	const second = await resolveProjectPaths(projectTwo, shared);
	assert.equal(first.memoryDir, shared);
	assert.equal(first.locksDir, second.locksDir);
	assert.notEqual(first.stateFile, second.stateFile);
	const isolated = await resolveProjectPaths(projectTwo, join(root, "other-memory"));
	assert.notEqual(first.locksDir, isolated.locksDir);
	assert.notEqual(first.stateFile, isolated.stateFile);

	const alias = join(root, "shared-alias");
	await symlink(shared, alias);
	await mkdir(shared);
	const throughAlias = await resolveProjectPaths(projectTwo, alias);
	assert.equal(first.locksDir, throughAlias.locksDir);
	assert.equal(throughAlias.memoryDir, alias);
});

test("namespace reservation rejects a pre-existing symlink before writing a marker", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-namespace-symlink-");
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	const target = join(root, "target");
	await Promise.all([
		mkdir(project),
		mkdir(target),
		mkdir(join(agentDir, "project-memory", "projects"), { recursive: true }),
	]);
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	});
	const projectRoot = await realpath(project);
	await symlink(target, join(agentDir, "project-memory", "projects", sanitizeProjectKey(projectRoot)));
	await assert.rejects(resolveProjectPaths(project), /namespace must be a real directory/);
	await assert.rejects(
		readFile(join(target, ".project-root")),
		(error: NodeJS.ErrnoException) => error.code === "ENOENT",
	);
});

test("concurrent namespace reservations converge", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-namespace-concurrent-");
	const agentDir = join(root, "agent");
	const project = join(root, "project");
	await mkdir(project);
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	});
	const resolved = await Promise.all(Array.from({ length: 32 }, () => resolveProjectPaths(project)));
	assert.equal(new Set(resolved.map((paths) => paths.baseDir)).size, 1);
	const marker = join(resolved[0]!.namespaceDir!, ".project-root");
	assert.equal((await readFile(marker, "utf8")).trim(), await realpath(project));
});

test("default namespaces do not collide when sanitized project keys do", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-key-collision-");
	const [dash, underscore] = [join(root, "a-b"), join(root, "a_b")];
	await Promise.all([mkdir(dash), mkdir(underscore)]);
	const [left, right] = await Promise.all([resolveProjectPaths(dash), resolveProjectPaths(underscore)]);
	await Promise.all([initializeProjectPaths(left), initializeProjectPaths(right)]);
	assert.equal(left.projectKey, right.projectKey);
	assert.notEqual(left.baseDir, right.baseDir);
	assert.notEqual(left.memoryDir, right.memoryDir);

	const shared = join(root, "shared-memory");
	const [customLeft, customRight] = await Promise.all([
		resolveProjectPaths(dash, shared),
		resolveProjectPaths(underscore, shared),
	]);
	await Promise.all([initializeProjectPaths(customLeft), initializeProjectPaths(customRight)]);
	assert.equal(customLeft.locksDir, customRight.locksDir);
	assert.notEqual(customLeft.stateFile, customRight.stateFile);
	assert.equal(customLeft.dreamStateFile, customRight.dreamStateFile);
});

test("linked worktrees use the common checkout as the Claude-compatible root", async (t) => {
	if (skipOnWindows(t, "the fake git executable is a POSIX shebang script run through /bin/sh")) return;
	const root = await createTempDirectory(t, "pi-memory-worktree-");
	const main = join(root, "main");
	const linked = join(root, "linked");
	await mkdir(main);
	await execFileAsync("git", ["-C", main, "init"]);
	await execFileAsync("git", ["-C", main, "config", "user.email", "memory@example.invalid"]);
	await execFileAsync("git", ["-C", main, "config", "user.name", "Memory Test"]);
	await execFileAsync("git", ["-C", main, "commit", "--allow-empty", "-m", "initial"]);
	await execFileAsync("git", ["-C", main, "worktree", "add", linked, "-b", "linked-test"]);
	const fakeBin = join(root, "fake-bin");
	const fakeGit = join(fakeBin, "git");
	const marker = join(root, "fake-git-ran");
	const realGit = (await execFileAsync(shellPath, ["-c", "command -v git"])).stdout.trim();
	await mkdir(fakeBin);
	await writeFile(
		fakeGit,
		`#!${shellPath}\necho ran > ${JSON.stringify(marker)}\nexec ${JSON.stringify(realGit)} "$@"\n`,
	);
	await chmod(fakeGit, 0o700);
	const previousPath = process.env.PATH;
	process.env.PATH = fakeBin;
	let mainPaths: Awaited<ReturnType<typeof resolveProjectPaths>>;
	let linkedPaths: Awaited<ReturnType<typeof resolveProjectPaths>>;
	try {
		mainPaths = await resolveProjectPaths(main);
		linkedPaths = await resolveProjectPaths(linked);
	} finally {
		if (previousPath === undefined) delete process.env.PATH;
		else process.env.PATH = previousPath;
	}
	assert.equal(await readFile(marker, "utf8"), "ran\n");
	assert.equal(linkedPaths.projectRoot, mainPaths.projectRoot);
	assert.equal(linkedPaths.baseDir, mainPaths.baseDir);
	for (const container of [undefined, ".em"]) {
		const mainLocal = await resolveProjectPaths(main, null, true, container);
		const linkedLocal = await resolveProjectPaths(linked, join(root, "ignored"), true, container);
		assert.deepEqual(linkedLocal, mainLocal);
		assert.equal(mainLocal.memoryDir, join(await realpath(main), container ?? ".pi", "memory"));
		assert.deepEqual(await resolveProjectPaths(main, mainLocal.memoryDir), mainLocal);
	}
});

test("project path initialization keeps existing permissions and accepts a symlink memory root", async (t) => {
	if (skipOnWindows(t, "Windows does not preserve POSIX mode bits such as 0o777")) return;
	const root = await createTempDirectory(t, "pi-memory-symlink-root-");
	const target = join(root, "target");
	const memoryDir = join(root, "memory");
	const locksDir = join(root, "locks");
	await mkdir(target);
	await mkdir(locksDir, { mode: 0o777 });
	await chmod(locksDir, 0o777);
	const secureMemory = join(root, "secure-memory");
	await mkdir(secureMemory, { mode: 0o777 });
	await chmod(secureMemory, 0o777);
	await initializeProjectPaths({
		projectRoot: root,
		projectKey: "secure",
		baseDir: root,
		memoryDir: secureMemory,
		stateFile: join(root, "secure-state.json"),
		locksDir,
	});
	assert.equal((await stat(secureMemory)).mode & 0o777, 0o777);
	assert.equal((await stat(locksDir)).mode & 0o777, 0o777);
	await rm(locksDir, { recursive: true });
	await symlink(target, memoryDir);
	await initializeProjectPaths({
		projectRoot: root,
		projectKey: "test",
		baseDir: root,
		memoryDir,
		stateFile: join(root, "state.json"),
		locksDir,
	});
	await writeFile(join(memoryDir, "fact.md"), "linked memory");
	assert.equal(await readFile(join(target, "fact.md"), "utf8"), "linked memory");
});

test("normalizePathInput maps every accepted Windows form to one canonical drive path", () => {
	const root = "C:\\pi-windows-path-fixture\\memory";
	const cases: [string, string][] = [
		["C:\\pi-windows-path-fixture\\memory\\a.md", `${root}\\a.md`],
		["C:/pi-windows-path-fixture/memory/a.md", `${root}\\a.md`],
		["/c/pi-windows-path-fixture/memory/a.md", `${root}\\a.md`],
		["/d/pi-windows-path-fixture/memory/a.md", "D:\\pi-windows-path-fixture\\memory\\a.md"],
		["/mnt/c/pi-windows-path-fixture/memory/a.md", `${root}\\a.md`],
		["/cygdrive/c/pi-windows-path-fixture/memory/a.md", `${root}\\a.md`],
		["\\\\?\\C:\\pi-windows-path-fixture\\memory\\a.md", `${root}\\a.md`],
		["\\\\?\\UNC\\server\\share\\a.md", "\\\\server\\share\\a.md"],
		["%USERPROFILE%\\a.md", "D:\\project\\%USERPROFILE%\\a.md"],
		[" topic.md", "D:\\project\\ topic.md"],
	];
	for (const [input, expected] of cases)
		assert.equal(normalizePathInput("D:\\project", input, "win32"), expected, input);
	for (const input of ["~/pi-windows-path-fixture/a.md", "~\\pi-windows-path-fixture\\a.md"]) {
		const expected = win32.resolve("D:\\project", homedir(), "pi-windows-path-fixture", "a.md");
		assert.equal(normalizePathInput("D:\\project", input, "win32"), expected, input);
	}
	assert.equal(normalizePathInput("D:\\project", "~", "win32"), normalizePathInput("D:\\project", homedir(), "win32"));
});

test("normalizePathInput maps the Git Bash /tmp mount to the user temporary directory", () => {
	const root = "C:\\Users\\test\\AppData\\Local\\Temp";
	const previous = process.env.TMP;
	process.env.TMP = root;
	try {
		for (const path of ["/tmp/memory/a.md", "/./tmp/memory/a.md", "/other/../tmp/memory/a.md"]) {
			assert.equal(normalizePathInput("D:\\project", path, "win32"), `${root}\\memory\\a.md`, path);
		}
		assert.equal(normalizePathInput("D:\\project", "/tmp", "win32"), root);
		assert.equal(normalizePathInput("D:\\project", "/tmp/../c/project/a.md", "win32"), "C:\\project\\a.md");
	} finally {
		if (previous === undefined) delete process.env.TMP;
		else process.env.TMP = previous;
	}
});

test("normalizePathInput rejects drive-relative and stream operands", () => {
	for (const [input, message] of [
		["C:pi-windows-path-fixture\\a.md", /drive-relative/i],
		["C:", /drive-relative/i],
		["C:\\mem\\notes.md:stream.md", /data streams/i],
		["C:\\mem\\a.md::$DATA", /data streams/i],
	] as const)
		assert.throws(() => normalizePathInput("C:\\project", input, "win32"), message, input);
});

test("normalizePathInput is a no-op for canonical POSIX paths", () => {
	for (const path of ["/tmp/memory/a.md", "/tmp/memory", "/"])
		assert.equal(normalizePathInput("/tmp/memory", path, "linux"), path);
	assert.equal(normalizePathInput("/tmp/memory", "topics/a.md", "linux"), "/tmp/memory/topics/a.md");
	assert.equal(normalizePathInput("/tmp/memory", "a.md", "linux"), "/tmp/memory/a.md");
});

test("isContainedPath case-folds Windows paths and rejects sibling prefixes", () => {
	assert.equal(isContainedPath("C:\\memory", "c:\\MEMORY\\topics\\a.md", "win32"), true);
	assert.equal(isContainedPath("C:\\memory", "C:/memory/topics/a.md", "win32"), true);
	assert.equal(isContainedPath("C:\\memory", "C:\\memory", "win32"), true);
	assert.equal(isContainedPath("C:\\memory", "C:\\memory-evil\\a.md", "win32"), false);
	assert.equal(isContainedPath("C:\\memory", "D:\\memory\\a.md", "win32"), false);
	assert.equal(isContainedPath("/memory", "/memory/topics/a.md", "linux"), true);
	assert.equal(isContainedPath("/memory", "/memory-evil/a.md", "linux"), false);
	// The comparison stays lexical; write and delete callers resolve links with
	// realpath before consulting it, while reads may follow links like Claude.
	assert.equal(isContainedPath("C:\\memory", "C:\\memory\\link\\secret.md", "win32"), true);
});

test("assertContainedMarkdown preserves platform casing rules and rejects ADS", () => {
	assert.equal(assertContainedMarkdown(process.cwd(), "topic.md"), join(process.cwd(), "topic.md"));
	assert.throws(() => assertContainedMarkdown(join(process.cwd(), "memory"), "topic.md"), /escapes/);
	assert.equal(assertContainedMarkdown("C:\\memory", "C:\\memory\\FOO.MD", "win32"), "C:\\memory\\FOO.MD");
	assert.equal(assertContainedMarkdown("/memory", "/memory/topic.md", "linux"), "/memory/topic.md");
	assert.throws(() => assertContainedMarkdown("/memory", "/memory/FOO.MD", "linux"), /lowercase \.md/);
	assert.throws(() => assertContainedMarkdown("C:\\memory", "C:\\memory\\notes.md:stream.md", "win32"), /data streams/);
	assert.throws(() => assertContainedMarkdown("C:\\memory", "C:\\memory-evil\\a.md", "win32"), /escapes/);
});

test("isMarkdownPath is case-sensitive on POSIX and case-insensitive on Windows", () => {
	assert.equal(isMarkdownPath("FOO.MD", "win32"), true);
	assert.equal(isMarkdownPath("MEMORY.MD", "win32"), true);
	assert.equal(isMarkdownPath("FOO.MD", "linux"), false);
	assert.equal(isMarkdownPath("foo.md", "linux"), true);
	assert.equal(isMarkdownPath("foo.md.txt"), false);
});

test("Windows rejects a default memory root junction before canonicalizing it", async (t) => {
	if (process.platform !== "win32") return t.skip("Windows junction policy");
	const root = await createTempDirectory(t, "pi-memory-root-junction-");
	const target = join(root, "target");
	await mkdir(target);
	const paths = await resolveProjectPaths(root);
	await symlink(target, paths.memoryDir, "junction");
	await assert.rejects(resolveProjectPaths(root), /Memory root must not be a symlink or junction/);
	await assert.rejects(initializeProjectPaths(paths), /Memory root must not be a symlink or junction/);
});

test("a project alias reuses its existing canonical namespace and memory", async (t) => {
	const root = await createTempDirectory(t, "pi-memory-alias-namespace-");
	const project = join(root, "project");
	const alias = join(root, "project-alias");
	await mkdir(project);
	await symlink(project, alias, process.platform === "win32" ? "junction" : "dir");
	const original = await resolveProjectPaths(project);
	await initializeProjectPaths(original);
	await writeFile(join(original.memoryDir, "fact.md"), "existing memory\n");
	const linked = await resolveProjectPaths(alias);
	assert.deepEqual(linked, original);
	assert.equal(await readFile(join(linked.memoryDir, "fact.md"), "utf8"), "existing memory\n");
	// Remove the junction before the recursive temp-directory teardown.
	await rm(alias, { force: true });
});
