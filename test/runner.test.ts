import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createLogger } from "../src/logger.ts";

test("retries reporting a finished call without running it again", async () => {
	const { reportCompletion } = await import("../src/runner/session.ts");
	let attempts = 0;
	const reported = await reportCompletion(async () => {
		attempts += 1;
		if (attempts < 3) throw new Error("network");
	});
	assert.equal(reported, true);
	assert.equal(attempts, 3);

	let alwaysFailing = 0;
	const failed = await reportCompletion(async () => {
		alwaysFailing += 1;
		throw new Error("network");
	}, 60);
	assert.equal(failed, false);
	assert.ok(alwaysFailing >= 1);
});

test("outbound WebSocket runner executes pushed brief calls, reports completion, and reconnects on pong timeout", async () => {
	const { runRunnerSession, runnerWebSocketUrl } = await import("../src/runner/session.ts");
	const { RunnerBriefRuntime } = await import("../src/runner/brief-runtime.ts");
	type RunnerSocket = import("../src/runner/session.ts").RunnerSocket;
	assert.equal(
		runnerWebSocketUrl("https://pig.example.com", "acme/app"),
		"wss://pig.example.com/api/runner/connect?repo=acme%2Fapp",
	);
	assert.equal(
		runnerWebSocketUrl("http://127.0.0.1:8787/", "acme/app"),
		"ws://127.0.0.1:8787/api/runner/connect?repo=acme%2Fapp",
	);

	const root = mkdtempSync(join(tmpdir(), "pig-runner-ws-"));
	const models = createModels();
	models.setProvider(fauxProvider({ models: [{ id: "faux-1" }] }).provider);
	const briefRuntime = await RunnerBriefRuntime.open({
		workspaceRoot: join(root, "workspaces"),
		token: "ws-secret",
		logger: createLogger("error"),
		storage: new MemoryStorage(),
		models,
	});

	const sockets: Array<{
		url: string;
		headers: Record<string, string>;
		sent: string[];
		closed: boolean;
		emit(type: string, event?: unknown): void;
	}> = [];
	const completions: Array<{
		url: string;
		repo: string;
		callId: string;
		result: unknown;
		error: string | null;
	}> = [];
	const stop = new AbortController();

	const session = runRunnerSession({
		pigUrl: "https://pig.example.com",
		token: "ws-secret",
		repos: ["acme/app"],
		workspaceRoot: join(root, "workspaces"),
		logger: createLogger("error"),
		signal: stop.signal,
		pingIntervalMs: 30,
		pongTimeoutMs: 40,
		briefRuntime,
		connectWebSocket: (url, headers) => {
			const listeners = new Map<string, ((event: never) => void)[]>();
			const mock = {
				url,
				headers,
				sent: [] as string[],
				closed: false,
				readyState: 1,
				send: (data: string) => {
					mock.sent.push(data);
				},
				close: (code?: number, reason?: string) => {
					mock.closed = true;
					for (const listener of listeners.get("close") ?? []) {
						listener({ code, reason } as never);
					}
				},
				addEventListener: (type: string, listener: (event: never) => void) => {
					listeners.set(type, [...(listeners.get(type) ?? []), listener]);
				},
				emit: (type: string, event?: unknown) => {
					for (const listener of listeners.get(type) ?? []) listener(event as never);
				},
			};
			sockets.push(mock);
			queueMicrotask(() => mock.emit("open"));
			return mock as unknown as RunnerSocket;
		},
		fetch: async (input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as {
				repo: string;
				callId: string;
				result: unknown;
				error: string | null;
			};
			completions.push({ url: String(input), ...body });
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		},
	});

	try {
		const wait = async (pred: () => boolean) => {
			const deadline = Date.now() + 3_000;
			while (!pred()) {
				if (Date.now() > deadline) throw new Error("timed out waiting for runner WS condition");
				await new Promise((r) => setTimeout(r, 10));
			}
		};

		await wait(() => sockets.length === 1);
		assert.equal(sockets[0]?.url, "wss://pig.example.com/api/runner/connect?repo=acme%2Fapp");
		assert.equal(sockets[0]?.headers.authorization, "Bearer ws-secret");

		// A pushed cancellation never touches the network beyond the completion report.
		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "call",
				call: {
					id: "c-1",
					operation: "cancel-brief",
					workspaceId: null,
					args: { briefId: "job-1:a1" },
				},
			}),
		});
		await wait(() => completions.length === 1);
		assert.equal(
			completions[0]?.url,
			"https://pig.example.com/api/runner/complete?repo=acme%2Fapp",
		);
		assert.equal(completions[0]?.callId, "c-1");
		assert.equal(completions[0]?.error, null);

		// An unsupported operation is reported as an error instead of silently ignored.
		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "call",
				call: { id: "c-2", operation: "create-workspace", workspaceId: null, args: {} },
			}),
		});
		await wait(() => completions.length === 2);
		assert.match(completions[1]?.error ?? "", /Unsupported runner operation/);

		// Without a "pong" response to the heartbeat "ping", the runner closes and reconnects.
		await wait(() => sockets.length >= 2);
		assert.ok(sockets[0]?.sent.includes("ping"));
		assert.equal(sockets[0]?.closed, true);
	} finally {
		stop.abort();
		await session;
		await briefRuntime.close().catch(() => undefined);
		rmSync(root, { recursive: true, force: true });
	}
});

test("serves the repository list the Worker hands out, attaching and detaching as it changes", async () => {
	const { runRunnerSession } = await import("../src/runner/session.ts");
	type RunnerSocket = import("../src/runner/session.ts").RunnerSocket;
	const sockets: Array<{ url: string; closed: boolean; emit(type: string): void }> = [];
	const lists: string[][] = [["acme/app"], ["acme/app", "acme/other"], ["acme/other"]];
	let reads = 0;
	const stop = new AbortController();

	const session = runRunnerSession({
		pigUrl: "https://pig.example.com",
		token: "ws-secret",
		workspaceRoot: join(tmpdir(), "pig-runner-repos"),
		logger: createLogger("error"),
		signal: stop.signal,
		briefRuntime: {
			runBrief: async () => ({ status: "completed", result: null, error: null }) as never,
			cancelBrief: async () => ({ cancelled: false }),
			close: async () => {},
		},
		listRepos: async () => {
			const list = lists[Math.min(reads, lists.length - 1)] ?? [];
			reads += 1;
			return { repos: list, complete: true };
		},
		reposRefreshMs: 1,
		connectWebSocket: (url) => {
			const listeners = new Map<string, ((event: never) => void)[]>();
			const mock = {
				url,
				closed: false,
				readyState: 1,
				send: () => {},
				close: () => {
					mock.closed = true;
					for (const listener of listeners.get("close") ?? []) {
						listener({ code: 1000, reason: "shutdown" } as never);
					}
				},
				addEventListener: (type: string, listener: (event: never) => void) => {
					listeners.set(type, [...(listeners.get(type) ?? []), listener]);
				},
				emit: (type: string) => {
					for (const listener of listeners.get(type) ?? []) listener({} as never);
				},
			};
			sockets.push(mock);
			queueMicrotask(() => mock.emit("open"));
			return mock as unknown as RunnerSocket;
		},
		fetch: async () => Response.json({ ok: true }),
	});

	const waitFor = async (predicate: () => boolean): Promise<void> => {
		const deadline = Date.now() + 3_000;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error("timed out waiting for the served list");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};

	await waitFor(() => sockets.length === 2 && sockets[0]?.closed === true);
	assert.deepEqual(
		sockets.map((socket) => new URL(socket.url).searchParams.get("repo")),
		["acme/app", "acme/other"],
	);
	assert.equal(
		sockets[1]?.closed,
		false,
		"the repository the Worker still lists keeps its socket",
	);

	stop.abort();
	await session;
	assert.equal(sockets[1]?.closed, true, "every socket closes when the runner stops");
});

test("keeps serving the last known list when a refresh fails, and re-attaches a repository that returns", async () => {
	const { runRunnerSession } = await import("../src/runner/session.ts");
	type RunnerSocket = import("../src/runner/session.ts").RunnerSocket;
	const sockets: Array<{ url: string; closed: boolean; emit(type: string): void }> = [];
	const gate: { respond: ((value: string[] | Error) => void) | null } = { respond: null };
	let asked = 0;
	const stop = new AbortController();
	const session = runRunnerSession({
		pigUrl: "https://pig.example.com",
		token: "ws-secret",
		workspaceRoot: join(tmpdir(), "pig-runner-refresh-"),
		logger: createLogger("error"),
		signal: stop.signal,
		briefRuntime: {
			runBrief: async () => ({ status: "completed", result: null, error: null }) as never,
			cancelBrief: async () => ({ cancelled: false }),
			close: async () => {},
		},
		listRepos: () =>
			new Promise<{ repos: string[]; complete: boolean }>((resolve, reject) => {
				asked += 1;
				gate.respond = (value) =>
					value instanceof Error
						? reject(value)
						: resolve({ repos: value, complete: true });
			}),
		reposRefreshMs: 1,
		emptyListRetryMs: 1,
		connectWebSocket: (url) => {
			const listeners = new Map<string, ((event: never) => void)[]>();
			const mock = {
				url,
				closed: false,
				readyState: 1,
				send: () => {},
				close: () => {
					mock.closed = true;
					for (const listener of listeners.get("close") ?? []) {
						listener({ code: 1000, reason: "shutdown" } as never);
					}
				},
				addEventListener: (type: string, listener: (event: never) => void) => {
					listeners.set(type, [...(listeners.get(type) ?? []), listener]);
				},
				emit: (type: string) => {
					for (const listener of listeners.get(type) ?? []) listener({} as never);
				},
			};
			sockets.push(mock);
			queueMicrotask(() => mock.emit("open"));
			return mock as unknown as RunnerSocket;
		},
		fetch: async () => Response.json({ ok: true }),
	});

	const waitFor = async (predicate: () => boolean): Promise<void> => {
		const deadline = Date.now() + 3_000;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error("timed out waiting for the refresh");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	const nextRead = async (value: string[] | Error): Promise<void> => {
		await waitFor(() => gate.respond !== null);
		const respond = gate.respond;
		gate.respond = null;
		respond?.(value);
		await waitFor(() => gate.respond !== null || stop.signal.aborted);
	};

	try {
		await nextRead(["acme/app"]);
		await waitFor(() => sockets.length === 1);

		// A failed read must keep serving what it already serves.
		await nextRead(new Error("worker hiccup"));
		assert.equal(sockets[0]?.closed, false, "a failed refresh keeps the last known set");
		assert.ok(asked >= 2, "the failed read was retried");

		// Dropped from the list: served no more.
		await nextRead([]);
		await waitFor(() => sockets[0]?.closed === true);

		// Listed again: a fresh socket, not a wait for the old loop to unwind.
		await nextRead(["acme/app"]);
		await waitFor(() => sockets.length === 2);
		assert.equal(sockets[1]?.closed, false);
	} finally {
		// Release whatever read is parked, then stop.
		const parked = gate.respond;
		gate.respond = null;
		parked?.([]);
		stop.abort();
		// Bounded: a socket the session lost track of would otherwise hang the suite.
		await Promise.race([session, new Promise((resolve) => setTimeout(resolve, 2_000))]);
	}
});

test("a brief already in flight still reports when its repository drops out of the list", async () => {
	const { runRunnerSession } = await import("../src/runner/session.ts");
	type RunnerSocket = import("../src/runner/session.ts").RunnerSocket;
	const sockets: Array<{ closed: boolean; emit(type: string, event?: unknown): void }> = [];
	const gate: { respond: ((value: string[] | Error) => void) | null } = { respond: null };
	const completions: Array<{ callId: string; error: string | null }> = [];
	const brief: { release: (() => void) | null } = { release: null };
	const stop = new AbortController();
	const session = runRunnerSession({
		pigUrl: "https://pig.example.com",
		token: "ws-secret",
		workspaceRoot: join(tmpdir(), "pig-runner-inflight-"),
		logger: createLogger("error"),
		signal: stop.signal,
		briefRuntime: {
			// A brief that only finishes once the test says so.
			runBrief: () =>
				new Promise((resolve) => {
					brief.release = () =>
						resolve({ status: "completed", result: null, error: null } as never);
				}),
			cancelBrief: async () => ({ cancelled: false }),
			close: async () => {},
		},
		listRepos: () =>
			new Promise<{ repos: string[]; complete: boolean }>((resolve, reject) => {
				gate.respond = (value) =>
					value instanceof Error
						? reject(value)
						: resolve({ repos: value, complete: true });
			}),
		reposRefreshMs: 1,
		emptyListRetryMs: 1,
		connectWebSocket: () => {
			const listeners = new Map<string, ((event: never) => void)[]>();
			const mock = {
				closed: false,
				readyState: 1,
				send: () => {},
				close: () => {
					mock.closed = true;
					for (const listener of listeners.get("close") ?? []) {
						listener({ code: 1000, reason: "shutdown" } as never);
					}
				},
				addEventListener: (type: string, listener: (event: never) => void) => {
					listeners.set(type, [...(listeners.get(type) ?? []), listener]);
				},
				emit: (type: string, event?: unknown) => {
					for (const listener of listeners.get(type) ?? []) listener(event as never);
				},
			};
			sockets.push(mock);
			queueMicrotask(() => mock.emit("open"));
			return mock as unknown as RunnerSocket;
		},
		fetch: async (_input, init) => {
			const body = JSON.parse(String(init?.body ?? "{}")) as { callId: string; error: string | null };
			completions.push({ callId: body.callId, error: body.error });
			return Response.json({ ok: true });
		},
	});

	const waitFor = async (predicate: () => boolean): Promise<void> => {
		const deadline = Date.now() + 3_000;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error("timed out");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	const nextRead = async (value: string[]): Promise<void> => {
		await waitFor(() => gate.respond !== null);
		const respond = gate.respond;
		gate.respond = null;
		respond?.(value);
		await waitFor(() => gate.respond !== null || stop.signal.aborted);
	};

	try {
		await nextRead(["acme/app"]);
		await waitFor(() => sockets.length === 1);
		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "call",
				call: { id: "call-1", operation: "run-brief", args: { brief: { briefId: "acme/app-1:a1" } } },
			}),
		});
		await waitFor(() => brief.release !== null);

		// The repository disappears while that brief is still running.
		await nextRead([]);
		await waitFor(() => sockets[0]?.closed === true);
		assert.equal(completions.length, 0, "nothing is reported before the brief settles");

		brief.release?.();
		await waitFor(() => completions.length === 1);
		assert.equal(completions[0]?.callId, "call-1");
	} finally {
		const parked = gate.respond;
		gate.respond = null;
		parked?.([]);
		stop.abort();
		// Bounded: a socket the session lost track of would otherwise hang the suite.
		await Promise.race([session, new Promise((resolve) => setTimeout(resolve, 2_000))]);
	}
});

test("a repository that returns while its old socket still settles keeps its new socket tracked", async () => {
	const { runRunnerSession } = await import("../src/runner/session.ts");
	type RunnerSocket = import("../src/runner/session.ts").RunnerSocket;
	const sockets: Array<{ closed: boolean; emit(type: string, event?: unknown): void }> = [];
	const gate: { respond: ((value: string[] | Error) => void) | null } = { respond: null };
	const brief: { release: (() => void) | null } = { release: null };
	const stop = new AbortController();
	const session = runRunnerSession({
		pigUrl: "https://pig.example.com",
		token: "ws-secret",
		workspaceRoot: join(tmpdir(), "pig-runner-return-"),
		logger: createLogger("error"),
		signal: stop.signal,
		briefRuntime: {
			// Holds the old socket loop open long after its repository was dropped.
			runBrief: () =>
				new Promise((resolve) => {
					brief.release = () =>
						resolve({ status: "completed", result: null, error: null } as never);
				}),
			cancelBrief: async () => ({ cancelled: false }),
			close: async () => {},
		},
		listRepos: () =>
			new Promise<{ repos: string[]; complete: boolean }>((resolve, reject) => {
				gate.respond = (value) =>
					value instanceof Error
						? reject(value)
						: resolve({ repos: value, complete: true });
			}),
		reposRefreshMs: 1,
		emptyListRetryMs: 1,
		connectWebSocket: () => {
			const listeners = new Map<string, ((event: never) => void)[]>();
			const mock = {
				closed: false,
				readyState: 1,
				send: () => {},
				close: () => {
					mock.closed = true;
					for (const listener of listeners.get("close") ?? []) {
						listener({ code: 1000, reason: "shutdown" } as never);
					}
				},
				addEventListener: (type: string, listener: (event: never) => void) => {
					listeners.set(type, [...(listeners.get(type) ?? []), listener]);
				},
				emit: (type: string, event?: unknown) => {
					for (const listener of listeners.get(type) ?? []) listener(event as never);
				},
			};
			sockets.push(mock);
			queueMicrotask(() => mock.emit("open"));
			return mock as unknown as RunnerSocket;
		},
		fetch: async () => Response.json({ ok: true }),
	});

	const waitFor = async (predicate: () => boolean): Promise<void> => {
		const deadline = Date.now() + 3_000;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error("timed out");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	const nextRead = async (value: string[]): Promise<void> => {
		await waitFor(() => gate.respond !== null);
		const respond = gate.respond;
		gate.respond = null;
		respond?.(value);
		await waitFor(() => gate.respond !== null || stop.signal.aborted);
	};

	try {
		await nextRead(["acme/app"]);
		await waitFor(() => sockets.length === 1);
		sockets[0]?.emit("message", {
			data: JSON.stringify({
				type: "call",
				call: { id: "call-1", operation: "run-brief", args: { brief: { briefId: "acme/app-1:a1" } } },
			}),
		});
		await waitFor(() => brief.release !== null);

		// Dropped while the brief keeps its loop alive, then listed again.
		await nextRead([]);
		await waitFor(() => sockets[0]?.closed === true);
		await nextRead(["acme/app"]);
		await waitFor(() => sockets.length === 2);
		assert.equal(sockets[1]?.closed, false);

		// The old loop retires only itself; the new socket must stay tracked.
		brief.release?.();
		await new Promise((resolve) => setTimeout(resolve, 50));

		await nextRead([]);
		await waitFor(() => sockets[1]?.closed === true);
	} finally {
		const parked = gate.respond;
		gate.respond = null;
		parked?.([]);
		stop.abort();
		// Bounded: a socket the session lost track of would otherwise hang the suite.
		await Promise.race([session, new Promise((resolve) => setTimeout(resolve, 2_000))]);
	}
});

test("a superseded socket backs off from the floor and escalates, and resets after a healthy connection", async () => {
	const { runRunnerSession } = await import("../src/runner/session.ts");
	type RunnerSocket = import("../src/runner/session.ts").RunnerSocket;

	const run = async (options: {
		supersededSettledMs: number;
		holdOpenMs: number;
		howMany: number;
	}): Promise<number[]> => {
		const delays: number[] = [];
		let sockets = 0;
		const stop = new AbortController();
		const session = runRunnerSession({
			pigUrl: "https://pig.example.com",
			token: "ws-secret",
			workspaceRoot: join(tmpdir(), "pig-runner-backoff-"),
			logger: createLogger("error"),
			signal: stop.signal,
			repos: ["acme/app"],
			briefRuntime: {
				runBrief: async () => ({ status: "completed", result: null, error: null }) as never,
				cancelBrief: async () => ({ cancelled: false }),
				close: async () => {},
			},
			supersededSettledMs: options.supersededSettledMs,
			// Every reconnect: the server takes the socket over again.
			connectWebSocket: () => {
				const listeners = new Map<string, ((event: never) => void)[]>();
				const mock = {
					closed: false,
					readyState: 1,
					send: () => {},
					close: () => {},
					addEventListener: (type: string, listener: (event: never) => void) => {
						listeners.set(type, [...(listeners.get(type) ?? []), listener]);
					},
					emit: (type: string, event?: unknown) => {
						for (const listener of listeners.get(type) ?? []) listener(event as never);
					},
				};
				sockets += 1;
				queueMicrotask(() => {
					mock.emit("open");
					setTimeout(() => mock.emit("close", { code: 1000, reason: "superseded" }), options.holdOpenMs);
				});
				return mock as unknown as RunnerSocket;
			},
			sleep: async (ms) => {
				delays.push(ms);
				if (delays.length >= options.howMany) stop.abort();
			},
			fetch: async () => Response.json({ ok: true }),
		});
		await Promise.race([session, new Promise((resolve) => setTimeout(resolve, 2_000))]);
		stop.abort();
		await Promise.race([session, new Promise((resolve) => setTimeout(resolve, 2_000))]);
		return delays;
	};

	// A takeover loop: each socket dies immediately, so the wait doubles from 15s.
	assert.deepEqual(
		await run({ supersededSettledMs: 60_000, holdOpenMs: 0, howMany: 3 }),
		[15_000, 30_000, 60_000],
	);

	// A socket that settles for longer than the window is not a takeover loop, so
	// each supersede starts again from the floor.
	assert.deepEqual(
		await run({ supersededSettledMs: 1, holdOpenMs: 20, howMany: 3 }),
		[15_000, 15_000, 15_000],
	);
});

test("a partial answer never shrinks the served set, so a later complete answer can still detach", async () => {
	const { runRunnerSession } = await import("../src/runner/session.ts");
	type RunnerSocket = import("../src/runner/session.ts").RunnerSocket;
	const sockets: Array<{ url: string; closed: boolean; emit(type: string): void }> = [];
	const gate: { respond: ((value: { repos: string[]; complete: boolean }) => void) | null } = {
		respond: null,
	};
	const stop = new AbortController();
	const session = runRunnerSession({
		pigUrl: "https://pig.example.com",
		token: "ws-secret",
		workspaceRoot: join(tmpdir(), "pig-runner-partial-"),
		logger: createLogger("error"),
		signal: stop.signal,
		briefRuntime: {
			runBrief: async () => ({ status: "completed", result: null, error: null }) as never,
			cancelBrief: async () => ({ cancelled: false }),
			close: async () => {},
		},
		listRepos: () =>
			new Promise<{ repos: string[]; complete: boolean }>((resolve) => {
				gate.respond = resolve;
			}),
		reposRefreshMs: 1,
		emptyListRetryMs: 1,
		connectWebSocket: (url) => {
			const listeners = new Map<string, ((event: never) => void)[]>();
			const mock = {
				url,
				closed: false,
				readyState: 1,
				send: () => {},
				close: () => {
					mock.closed = true;
					for (const listener of listeners.get("close") ?? []) {
						listener({ code: 1000, reason: "shutdown" } as never);
					}
				},
				addEventListener: (type: string, listener: (event: never) => void) => {
					listeners.set(type, [...(listeners.get(type) ?? []), listener]);
				},
				emit: (type: string) => {
					for (const listener of listeners.get(type) ?? []) listener({} as never);
				},
			};
			sockets.push(mock);
			queueMicrotask(() => mock.emit("open"));
			return mock as unknown as RunnerSocket;
		},
		fetch: async () => Response.json({ ok: true }),
	});

	const repoOf = (index: number) => new URL(sockets[index]?.url ?? "").searchParams.get("repo");
	const waitFor = async (predicate: () => boolean): Promise<void> => {
		const deadline = Date.now() + 3_000;
		while (!predicate()) {
			if (Date.now() > deadline) throw new Error("timed out");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	const nextRead = async (value: { repos: string[]; complete: boolean }): Promise<void> => {
		await waitFor(() => gate.respond !== null);
		const respond = gate.respond;
		gate.respond = null;
		respond?.(value);
		await waitFor(() => gate.respond !== null || stop.signal.aborted);
	};

	try {
		await nextRead({ repos: ["acme/app", "acme/gone"], complete: true });
		await waitFor(() => sockets.length === 2);

		// A partial answer may be short because one installation failed to list, so
		// nothing is detached on it.
		await nextRead({ repos: ["acme/app"], complete: false });
		await waitFor(() => gate.respond !== null);
		assert.equal(sockets[1]?.closed, false, "a partial answer must not detach");

		// But it must not forget it either: the next complete answer has to be able to
		// detach a repository that is genuinely gone.
		await nextRead({ repos: ["acme/app"], complete: true });
		await waitFor(() => sockets[1]?.closed === true);
		assert.equal(repoOf(1), "acme/gone");
	} finally {
		const parked = gate.respond;
		gate.respond = null;
		parked?.({ repos: [], complete: true });
		stop.abort();
		await Promise.race([session, new Promise((resolve) => setTimeout(resolve, 2_000))]);
	}
});
