import type { RunnerSocket } from "../../src/runner/session.ts";

export interface MockRunnerSocket extends RunnerSocket {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly sent: string[];
	closed: boolean;
	closeCode: number | undefined;
	closeReason: string | undefined;
	readyState: number;
	emit(type: string, event?: unknown): void;
}

export interface CreateMockSocketOptions {
	autoOpen?: boolean;
	onConnect?: (socket: MockRunnerSocket) => void;
	emitCloseOnClose?: boolean;
}

export function createMockRunnerSocket(
	url: string,
	headers: Record<string, string> = {},
	options: CreateMockSocketOptions = {},
): MockRunnerSocket {
	const listeners = new Map<string, Array<(event: never) => void>>();
	const emitCloseOnClose = options.emitCloseOnClose ?? true;
	const mock: MockRunnerSocket = {
		url,
		headers,
		sent: [],
		closed: false,
		closeCode: undefined,
		closeReason: undefined,
		readyState: 1,
		send(data: string) {
			mock.sent.push(data);
		},
		close(code?: number, reason?: string) {
			mock.closed = true;
			mock.closeCode = code;
			mock.closeReason = reason;
			if (emitCloseOnClose) {
				for (const listener of listeners.get("close") ?? []) {
					listener({ code: code ?? 1000, reason: reason ?? "shutdown" } as never);
				}
			}
		},
		addEventListener(type: string, listener: (event: never) => void) {
			listeners.set(type, [...(listeners.get(type) ?? []), listener]);
		},
		emit(type: string, event?: unknown) {
			for (const listener of listeners.get(type) ?? []) {
				listener((event ?? {}) as never);
			}
		},
	};
	if (options.autoOpen ?? true) {
		queueMicrotask(() => mock.emit("open"));
	}
	options.onConnect?.(mock);
	return mock;
}

export function createMockWebSocketFactory(options: CreateMockSocketOptions = {}): {
	sockets: MockRunnerSocket[];
	connectWebSocket: (url: string, headers: Record<string, string>) => RunnerSocket;
} {
	const sockets: MockRunnerSocket[] = [];
	return {
		sockets,
		connectWebSocket: (url, headers) => {
			const socket = createMockRunnerSocket(url, headers, options);
			sockets.push(socket);
			return socket;
		},
	};
}

export async function waitFor(
	predicate: () => boolean,
	message = "timed out waiting for condition",
	timeoutMs = 3_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error(message);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
