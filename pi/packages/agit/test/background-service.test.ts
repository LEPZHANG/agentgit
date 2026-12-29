import { describe, expect, it } from "vitest";
import { backgroundServiceDefinition } from "../src/background-service.ts";

describe("background service definitions", () => {
	it("creates a launchd agent that starts at login and keeps the watcher alive", () => {
		const definition = backgroundServiceDefinition("darwin", "/tmp/A & B", "/opt/agit/cli.js", [
			"--experimental-strip-types",
		]);
		expect(definition.files).toHaveLength(1);
		expect(definition.files[0].path).toContain("Library/LaunchAgents/com.agentgit.watch.plist");
		expect(definition.files[0].content).toContain("<key>RunAtLoad</key><true/>");
		expect(definition.files[0].content).toContain("<key>KeepAlive</key><true/>");
		expect(definition.files[0].content).toContain("<string>/tmp/A &amp; B</string>");
		expect(definition.files[0].content).toContain("<string>--experimental-strip-types</string>");
		expect(definition.files[0].content).toContain("<string>watch</string>");
	});

	it("creates a persistent systemd user service with network ordering", () => {
		const definition = backgroundServiceDefinition("linux", "/tmp/100% agent", "/opt/agit/cli.js");
		const content = definition.files[0].content;
		expect(definition.files[0].path).toContain(".config/systemd/user/com.agentgit.watch.service");
		expect(content).toContain("Wants=network-online.target");
		expect(content).toContain("After=network-online.target");
		expect(content).toContain("Restart=always");
		expect(content).toContain("WantedBy=default.target");
		expect(content).toContain('"/tmp/100%% agent"');
		expect(content).toContain('"watch"');
	});

	it("rejects unsupported platforms before installing files", () => {
		expect(() => backgroundServiceDefinition("win32", "/tmp/agit", "agit")).toThrow("not supported");
	});
});
