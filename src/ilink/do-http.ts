import { errorMessage } from "../error-text.ts";
import { json, parsePageLimit } from "../http-api.ts";
import type { IlinkRuntime } from "./runtime.ts";
import type { OutboxBridge } from "./sender.ts";
import {
	ILINK_OPERATION_METHODS,
	isIlinkOperation,
	parseCredentials,
	parseJsonObject,
	parseOutboxAck,
	parseStatus,
	parseUpdateBatch,
	type IlinkOperation,
} from "./wire.ts";

interface IlinkDoContext {
	request: Request;
	url: URL;
	runtime: IlinkRuntime;
}

type IlinkDoHandler = (context: IlinkDoContext) => Promise<Response>;

async function waitForOutboxItem(
	outbox: OutboxBridge,
	runtime: IlinkRuntime,
	waitMs: number,
): Promise<Response> {
	const deadline = Date.now() + waitMs;
	for (;;) {
		const item = outbox.poll();
		if (item) return json({ item, ...(await runtime.outboxActivity()) });
		const activity = await runtime.outboxActivity();
		const nowMs = Date.now();
		const remaining = deadline - nowMs;
		if (
			activity.activeTurns === 0 ||
			(activity.nextWakeAt !== null && activity.nextWakeAt > nowMs) ||
			remaining <= 0
		) {
			return json({ item: null, ...activity });
		}
		await outbox.waitForItem(remaining);
	}
}

async function handleState({ runtime }: IlinkDoContext): Promise<Response> {
	return json(await runtime.relayState());
}

async function handleCredentials({ request, runtime }: IlinkDoContext): Promise<Response> {
	const parsed = parseCredentials(await request.text());
	if (!parsed.ok) return json({ error: parsed.error }, 400);
	return json({ ok: true, account: await runtime.setCredentials(parsed.value) });
}

async function handleUpdates({ request, runtime }: IlinkDoContext): Promise<Response> {
	const parsed = parseUpdateBatch(await request.text());
	if (!parsed.ok) return json({ error: parsed.error }, 400);
	const admission = await runtime.admitUpdates(parsed.value);
	const activity = await runtime.outboxActivity();
	return json({ ok: true, ...admission, ...activity });
}

async function handleStatus({ request, runtime }: IlinkDoContext): Promise<Response> {
	const parsed = parseStatus(await request.text());
	if (!parsed.ok) return json({ error: parsed.error }, 400);
	return json({
		ok: true,
		account: await runtime.setStatus(parsed.value.status, parsed.value.reason),
	});
}

async function handleOutboxPoll({ request, runtime }: IlinkDoContext): Promise<Response> {
	const outbox = runtime.outbox;
	if (!outbox) {
		return json({ error: "this iLink account uses inbound relay push" }, 404);
	}
	const body = parseJsonObject(await request.text());
	const waitMs = Math.min(Math.max(Number(body?.waitMs ?? 20_000), 0), 25_000);
	return waitForOutboxItem(outbox, runtime, waitMs);
}

async function handleOutboxAck({ request, runtime }: IlinkDoContext): Promise<Response> {
	const outbox = runtime.outbox;
	if (!outbox) {
		return json({ error: "this iLink account uses inbound relay push" }, 404);
	}
	const parsed = parseOutboxAck(await request.text());
	if (!parsed.ok) return json({ error: parsed.error }, 400);
	const settled = outbox.ack(parsed.value.id, parsed.value.error, parsed.value.retryable);
	const activity = await runtime.outboxActivity();
	return json(settled ? { ok: true, ...activity } : { ok: true, ignored: true, ...activity });
}

async function handleTurns({ url, runtime }: IlinkDoContext): Promise<Response> {
	const limit = parsePageLimit(url.searchParams.get("limit"));
	const [account, activeTurns, turns] = await Promise.all([
		runtime.account(),
		runtime.activeTurns(),
		runtime.listTurns(limit),
	]);
	return json({ account, activeTurns, turns });
}

const ILINK_DO_HANDLERS: Record<IlinkOperation, IlinkDoHandler> = {
	state: handleState,
	credentials: handleCredentials,
	updates: handleUpdates,
	status: handleStatus,
	"outbox/poll": handleOutboxPoll,
	"outbox/ack": handleOutboxAck,
	turns: handleTurns,
};

/** The account Durable Object's internal API; requests reach it already verified. */
export async function handleIlinkDoRequest(request: Request, runtime: IlinkRuntime): Promise<Response> {
	const url = new URL(request.url);
	const operation = url.pathname.slice(1);
	if (!isIlinkOperation(operation) || request.method !== ILINK_OPERATION_METHODS[operation]) {
		return json({ error: "not found" }, 404);
	}
	try {
		return await ILINK_DO_HANDLERS[operation]({ request, url, runtime });
	} catch (error) {
		return json({ error: errorMessage(error) }, 500);
	}
}
