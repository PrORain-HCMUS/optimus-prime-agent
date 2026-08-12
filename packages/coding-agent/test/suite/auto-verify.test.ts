/**
 * Auto-verify: after a code-editing turn, run a real verification command
 * and gate turn completion on it (see UPGRADE_SPECS.md #1).
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getUserTexts, type Harness } from "./harness.js";

function initGitRepo(dir: string): void {
	execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
	writeFileSync(join(dir, "file.txt"), "before\n");
	execFileSync("git", ["add", "file.txt"], { cwd: dir });
	execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--no-gpg-sign", "-m", "initial"], {
		cwd: dir,
		stdio: "ignore",
	});
}

const PASS_COMMAND = `"${process.execPath}" -e "process.exit(0)"`;
const FAIL_COMMAND = `"${process.execPath}" -e "console.error('check failed'); process.exit(1)"`;

describe("auto-verify", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) {
			harnesses.pop()?.cleanup();
		}
	});

	it("defaults to off: never runs a verification command", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		initGitRepo(harness.tempDir);
		writeFileSync(join(harness.tempDir, "file.txt"), "after\n");
		harness.setResponses([fauxAssistantMessage("Done.")]);

		await harness.session.prompt("make the change");

		expect(getUserTexts(harness)).toEqual(["make the change"]);
	});

	it("skips a turn that made no working-tree change (pure Q&A)", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		initGitRepo(harness.tempDir);
		harness.settingsManager.setAutoVerifyCommands([PASS_COMMAND]);
		harness.settingsManager.setAutoVerify(true);
		harness.setResponses([fauxAssistantMessage("The answer is 4.")]);

		await harness.session.prompt("what is 2+2?");

		expect(getUserTexts(harness)).toEqual(["what is 2+2?"]);
	});

	it("runs the configured command after a working-tree change and lets a passing check through silently", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		initGitRepo(harness.tempDir);
		harness.settingsManager.setAutoVerifyCommands([PASS_COMMAND]);
		harness.settingsManager.setAutoVerify(true);
		// Establish the lazy baseline with a no-op turn first.
		harness.setResponses([fauxAssistantMessage("Ready.")]);
		await harness.session.prompt("hello");

		writeFileSync(join(harness.tempDir, "file.txt"), "edited\n");
		harness.setResponses([fauxAssistantMessage("Done.")]);
		await harness.session.prompt("make the change");

		expect(getUserTexts(harness)).toEqual(["hello", "make the change"]);
	});

	it("feeds a failing verification command's output back for a repair attempt", async () => {
		const harness = await createHarness();
		harnesses.push(harness);
		initGitRepo(harness.tempDir);
		harness.settingsManager.setAutoVerifyCommands([FAIL_COMMAND]);
		harness.settingsManager.setAutoVerify(true);
		harness.setResponses([fauxAssistantMessage("Ready.")]);
		await harness.session.prompt("hello");

		writeFileSync(join(harness.tempDir, "file.txt"), "broken\n");
		harness.setResponses([fauxAssistantMessage("Done."), fauxAssistantMessage("I will fix the failing check.")]);
		await harness.session.prompt("make the change");

		const users = getUserTexts(harness);
		expect(users[0]).toBe("hello");
		expect(users[1]).toBe("make the change");
		expect(users[2]).toContain("Autonomous quality gate failed");
		expect(users[2]).toContain("check failed");
	});

	it("does not double-gate when full autonomous mode already has its own gates", async () => {
		const harness = await createHarness({
			autonomous: { enabled: true, maxContinuations: 1, gates: { commands: [PASS_COMMAND] } },
		});
		harnesses.push(harness);
		initGitRepo(harness.tempDir);
		harness.settingsManager.setAutoVerifyCommands([FAIL_COMMAND]);
		harness.settingsManager.setAutoVerify(true);
		writeFileSync(join(harness.tempDir, "file.txt"), "edited\n");
		harness.setResponses([fauxAssistantMessage("Done.")]);

		await harness.session.prompt("make the change");

		// Autonomous mode's own (passing) gate is authoritative; auto-verify's
		// failing command must not also inject a competing continuation.
		expect(getUserTexts(harness)).toEqual(["make the change"]);
	});
});
