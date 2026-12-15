/** Exercise complete tool paths with offline fixtures. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import puppeteer from "puppeteer-core";
import { fakeUi, harness, nodeBinary, temporary, withEnv } from "./test-support.ts";

await test("CLI tools return output and report process errors/cancellation", async () => temporary(async (directory) => {
	const bin = join(directory, "lightpanda");
	writeFileSync(join(directory, "trusted.js"), "");
	await withEnv({ PI_LIGHTPANDA_BIN: bin }, async () => {
		const pi = harness(directory);
		try {
			nodeBinary(bin, "console.log('fixture output')");
			assert.match(await pi.call("run", { script: "trusted.js" }), /fixture output/);
			assert.match(await pi.call("fetch", { url: "https://fixture.test/" }), /fixture output/);
			nodeBinary(bin, "console.error('fixture failure'); process.exit(7)");
			for (const [name, params] of [["run", { script: "trusted.js" }], ["fetch", { url: "https://fixture.test/" }]] as const) {
				const failure = await pi.tools.get(`lightpanda_${name}`)!.execute("error", params);
				assert.equal(failure.isError, true);
				assert.match(failure.content[0].text!, /fixture failure/);
			}
			const signal = AbortSignal.abort();
			assert.equal((await pi.tools.get("lightpanda_fetch")!.execute("cancel", { url: "https://fixture.test/" }, signal)).isError, true);
			const cancelled = await pi.tools.get("lightpanda_run")!.execute("cancel", { script: "trusted.js" }, signal);
			assert.equal(cancelled.isError, true);
			assert.match(cancelled.content[0].text!, /aborted/i);
		} finally { await pi.shutdown(); }
	});
}));

await test("run selects a canonical .js entry inside the Pi workspace", async (t) => temporary(async (directory) => {
	const bin = join(directory, "lightpanda");
	const workspace = join(directory, "workspace");
	const cwd = join(directory, "session");
	const sibling = join(directory, "workspace-sibling");
	mkdirSync(workspace);
	mkdirSync(sibling);
	symlinkSync(workspace, cwd);
	const spaced = join(workspace, "my script.js");
	const dotted = join(workspace, "report..final.js");
	const outside = join(directory, "outside.js");
	const prefixed = join(sibling, "outside.js");
	const textFile = join(workspace, "script.txt");
	for (const file of [spaced, dotted, outside, prefixed, textFile]) writeFileSync(file, "");
	mkdirSync(join(workspace, "directory.js"));
	symlinkSync(spaced, join(workspace, "inside.js"));
	symlinkSync(outside, join(workspace, "outside.js"));
	symlinkSync(textFile, join(workspace, "wrong-extension.js"));

	await withEnv({ PI_LIGHTPANDA_BIN: bin }, async () => {
		const pi = harness(cwd);
		const originalCwd = process.cwd();
		assert.notEqual(realpathSync(cwd), realpathSync(originalCwd));
		try {
			nodeBinary(bin, "console.log(JSON.stringify(process.argv.slice(2)))");
			for (const [script, target] of [
				["my script.js", spaced], ["report..final.js", dotted],
				[spaced, spaced], ["inside.js", spaced],
			]) {
				await t.test(`accepts ${script}`, async () => {
					assert.deepEqual(JSON.parse(await pi.call("run", { script })), ["run", realpathSync(target)]);
				});
			}

			const invoked = join(directory, "invoked");
			nodeBinary(bin, `require("node:fs").writeFileSync(${JSON.stringify(invoked)}, "")`);
			for (const [script, reason] of [
				[outside, /outside.*workspace/i], ["../outside.js", /outside.*workspace/i],
				[prefixed, /outside.*workspace/i], ["outside.js", /outside.*workspace/i],
				["missing.js", /cannot resolve.*missing\.js/i], ["directory.js", /regular file/i],
				["script.txt", /non-\.js/i], ["wrong-extension.js", /non-\.js/i],
			] as const) {
				await t.test(`rejects ${script}`, async () => {
					rmSync(invoked, { force: true });
					const result = await pi.tools.get("lightpanda_run")!.execute("invalid", { script });
					assert.equal(existsSync(invoked), false, "invalid input must not invoke Lightpanda");
					assert.equal(result.isError, true);
					assert.match(result.content[0].text!, reason);
				});
			}
			assert.equal(process.cwd(), originalCwd);
		} finally { await pi.shutdown(); }
	});
}));

await test("browser tools cover all actions, stale refs, failures and isolated instance cleanup", async (t) => {
	const calls: string[] = [];
	let contexts = 0;
	let closed = 0;
	const field = { focus: () => {}, value: "prefilled", dispatchEvent: (event: Event) => calls.push(event.type) };
	t.mock.method(globalThis, "fetch", async () => Response.json({ Browser: "external fixture" }));
	t.mock.method(puppeteer, "connect", async () => ({
		createBrowserContext: async () => {
			contexts++;
			let gone = false;
			let nextTarget = "#cancel";
			const page = {
				isClosed: () => gone,
				setDefaultTimeout: () => {},
				goto: async () => {}, waitForFunction: async () => {},
				title: async () => "Fixture", url: () => "https://fixture.test/",
				evaluate: async (expression: unknown) => {
					if (typeof expression === "function") {
						const selector = nextTarget;
						nextTarget = "#confirm";
						return { refs: [{ selector, tag: "button", text: selector === "#cancel" ? "Cancel" : "Confirm" }], text: "Fixture body" };
					}
					if (expression === "closed") throw new Error("Target closed");
					return expression === "object" ? { value: 42 } : "observed value";
				},
				$$eval: async () => 1,
				$eval: async (_selector: string, fn: (el: unknown, value: string) => void, value: string) => fn(field, value),
				click: async (selector: string) => { calls.push(`click ${selector}`); }, hover: async () => { calls.push("hover"); },
				type: async (_selector: string, value: string) => {
					calls.push(`type:${value}`);
					if (value === "fail") throw new Error("fixture action failure");
				},
				select: async (_selector: string, value: string) => { calls.push(`select:${value}`); },
				focus: async () => { calls.push("focus"); }, keyboard: { press: async (key: string) => { calls.push(`press:${key}`); } },
			};
			return { newPage: async () => page, close: async () => { gone = true; closed++; } };
		},
		disconnect: async () => {},
	}));
	const first = harness();
	const second = harness();
	const act = first.tools.get("lightpanda_act")!;
	const rejectMissingValues = async (target: string) => {
		for (const action of ["fill", "type", "select"]) {
			const result = await act.execute("missing-value", { action, target });
			assert.equal(result.isError, true, `${action} must reject a missing value`);
			assert.match(result.content[0].text!, new RegExp(`${action}.*string.*value`));
		}
		assert.equal(field.value, "prefilled");
		assert.deepEqual(calls, [], "rejected actions must not touch the field or dispatch events");
	};
	try {
		await rejectMissingValues("#field");
		assert.equal(contexts, 0, "missing values must be rejected before opening a page");
		await first.call("navigate", { url: "https://fixture.test/" });
		await second.call("navigate", { url: "https://fixture.test/" });
		assert.equal(contexts, 2, "each extension owns a separate context/page");
		const snapshot = await first.call("snapshot");
		assert.match(snapshot, /Fixture body/);
		const oldRef = snapshot.match(/^\[(e\d+)\] button "Cancel"/m)?.[1];
		const newRef = (await first.call("snapshot")).match(/^\[(e\d+)\] button "Confirm"/m)?.[1];
		assert.ok(oldRef && newRef);
		const stale = await act.execute("stale snapshot", { action: "click", target: oldRef });
		assert.deepEqual([stale.isError, calls], [true, []], "a ref from the replaced snapshot must fail without clicking");
		await first.call("act", { action: "click", target: newRef });
		assert.deepEqual(calls.splice(0), ["click #confirm"]);
		assert.equal((await act.execute("stale after action", { action: "click", target: newRef })).isError, true);
		const latestRef = async () => {
			const ref = (await first.call("snapshot")).match(/^\[(e\d+)\] button "Confirm"/m)?.[1];
			assert.ok(ref);
			return ref;
		};
		const fillRef = await latestRef();
		await rejectMissingValues(fillRef);
		await first.call("act", { action: "fill", target: fillRef, value: "" });
		assert.equal(field.value, "");
		assert.deepEqual(calls.splice(0), ["input", "change"]);

		for (const action of ["type", "fill", "select"]) await first.call("act", { action, target: "#field", value: "value" });
		assert.equal(field.value, "value");
		await first.call("act", { action: "select", target: "#field", value: "" });
		for (const action of ["hover", "press"]) await first.call("act", { action, target: "#field" });
		assert.deepEqual(calls.splice(0), ["type:value", "input", "change", "select:value", "select:", "hover", "focus", "press:Enter"]);

		const failureRef = await latestRef();
		const failure = await act.execute("failure", { action: "type", target: failureRef, value: "fail" });
		assert.equal(failure.isError, true);
		assert.match(failure.content[0].text!, /fixture action failure/);
		assert.equal((await act.execute("stale-after-failure", { action: "click", target: failureRef })).isError, true);
		assert.deepEqual(calls, ["type:fail"]);
		assert.equal(await first.call("eval", { expression: "object" }), '{"value":42}');
		assert.equal((await first.tools.get("lightpanda_eval")!.execute("long", { expression: "x".repeat(4001) })).isError, true);
		assert.equal((await first.tools.get("lightpanda_act")!.execute("empty", { action: "click", target: " " })).isError, true);
		assert.equal((await first.tools.get("lightpanda_eval")!.execute("closed", { expression: "closed" })).isError, true);
		assert.equal(closed, 1, "disconnected targets release only their own context");
		await first.shutdown();
		assert.equal(await second.call("eval", { expression: "value" }), "observed value");
		assert.equal(contexts, 2, "the surviving instance reuses its own page");
	} finally { await first.shutdown(); await second.shutdown(); }
	assert.equal(closed, 2);
});

await test("status and start distinguish an incompatible HTTP service from external CDP", async (t) => temporary(async (directory) => {
	const bin = join(directory, "lightpanda");
	const marker = join(directory, "serve-invoked");
	nodeBinary(bin, `if (process.argv[2] === 'serve') require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started');
else console.log('fixture-version');`);
	const cases = [
		{ name: "plain text", status: 200, body: "not CDP" },
		{ name: "missing Browser", status: 200, body: '{}' },
		{ name: "blank Browser", status: 200, body: '{"Browser":"  "}' },
		{ name: "non-string Browser", status: 200, body: '{"Browser":42}' },
		{ name: "404", status: 404, body: '{"Browser":"fixture/1.0"}' },
		{ name: "redirect", status: 302, body: "", location: "/redirected" },
		{ name: "valid metadata", status: 200, body: '{"Browser":"fixture/1.0"}', compatible: true },
	];
	let response = cases[0];
	let redirected = 0;
	const server = createServer((req, res) => {
		if (req.url === "/redirected") {
			redirected++;
			res.writeHead(200, { "content-type": "application/json" }).end('{"Browser":"fixture/1.0"}');
			return;
		}
		assert.equal(req.url, "/json/version");
		if (response.location) res.setHeader("location", response.location);
		res.writeHead(response.status, { "content-type": response.name === "plain text" ? "text/plain" : "application/json" });
		res.end(response.body);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address !== "string");
	const endpoint = `127.0.0.1:${address.port}`;
	try {
		await withEnv({ PI_LIGHTPANDA_BIN: bin, PI_LIGHTPANDA_HOST: "127.0.0.1", PI_LIGHTPANDA_PORT: String(address.port) }, async () => {
			for (const fixture of cases) await t.test(fixture.name, async () => {
				response = fixture;
				rmSync(marker, { force: true });
				const pi = harness();
				const ui = fakeUi();
				const command = (args: string) => pi.commands.get("lightpanda")!.handler(args, { hasUI: false, ui: ui.ui });
				try {
					const status = await pi.call("status");
					await command("start");
					const start = ui.notifications.at(-1)!;
					assert.ok(status.includes(`server: ${endpoint}`));
					assert.ok(start.message.includes(endpoint));
					if (fixture.compatible) {
						assert.match(status, /up \(fixture\/1\.0\) \(external\)/);
						assert.match(start.message, /already running/);
						assert.equal(start.type, "info");
					} else {
						assert.doesNotMatch(status, / — up\b/);
						assert.match(status, /not a compatible CDP endpoint/);
						assert.match(start.message, /not a compatible CDP endpoint.*check the configured port/);
						assert.equal(start.type, "error");
					}
					await command("stop");
					assert.match(ui.notifications.at(-1)!.message, /no managed server to stop/);
				} finally { await pi.shutdown(); }
				assert.equal(existsSync(marker), false, "start must not invoke serve");
				const after = await fetch(`http://${endpoint}/json/version`, { redirect: "manual" });
				assert.equal(after.status, fixture.status);
				assert.equal(await after.text(), fixture.body, "stop and shutdown left the service alone");
				assert.equal(redirected, 0, "loopback discovery never follows a redirect");
			});
		});
	} finally {
		const closed = once(server, "close");
		server.close();
		await closed;
	}
}));

await test("commands/status handle misconfiguration, headless setup/update, and unknown subcommands", async (t) => temporary(async (directory) => {
	t.mock.method(globalThis, "fetch", async () => Response.json({ Browser: "external fixture" }));
	const bin = join(directory, "lightpanda");
	nodeBinary(bin, "console.log('fixture-version')");
	await withEnv({ PI_LIGHTPANDA_BIN: bin }, async () => {
		const pi = harness();
		const ui = fakeUi();
		try {
			assert.match(await pi.call("status"), /fixture-version[\s\S]*external/);
			for (const args of ["", "start", "stop", "setup", "update", "unknown"]) {
				await pi.commands.get("lightpanda")!.handler(args, { hasUI: false, ui: ui.ui });
			}
			assert.ok(ui.notifications.some(({ message }) => message.includes("interactive")));
			assert.ok(ui.notifications.some(({ message }) => message.includes("unknown subcommand")));
		} finally { await pi.shutdown(); }
	});
	t.mock.method(console, "error", () => {});
	await withEnv({ PI_LIGHTPANDA_HOST: "remote.example" }, async () => {
		const invalid = harness();
		assert.equal(invalid.tools.size, 0);
		await invalid.command("status");
	});
}));
