/**
 * Client for the WeChat iLink Bot HTTP API used by the ClawBot channel.
 *
 * The protocol is not formally documented. Field names follow the official
 * `@tencent-weixin/openclaw-weixin` plugin; parsing is tolerant so a missing
 * optional field never fails a poll.
 */

export const ILINK_DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const ILINK_DEFAULT_CDN_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
export const ILINK_DEFAULT_CHANNEL_VERSION = "2.0.1";
export const ILINK_SESSION_EXPIRED_CODE = -14;

const DEFAULT_LONG_POLL_MS = 35_000;
const LONG_POLL_GRACE_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;

export const IlinkMessageType = { user: 1, bot: 2 } as const;
export const IlinkMessageState = { fresh: 0, generating: 1, finished: 2 } as const;
export const IlinkItemType = { text: 1, image: 2, voice: 3, file: 4, video: 5 } as const;

export interface IlinkRawMedia {
	encrypt_query_param?: string;
	aes_key?: string;
}

export interface IlinkRawItem {
	type?: number;
	text_item?: { text?: string };
	voice_item?: { text?: string; playtime?: number; media?: IlinkRawMedia };
	file_item?: { file_name?: string; len?: string | number; media?: IlinkRawMedia };
	image_item?: { media?: IlinkRawMedia; aeskey?: string };
	video_item?: { media?: IlinkRawMedia };
	ref_msg?: { title?: string; message_item?: IlinkRawItem };
}

export interface IlinkRawMessage {
	seq?: number;
	message_id?: number | string;
	from_user_id?: string;
	to_user_id?: string;
	client_id?: string;
	create_time_ms?: number;
	session_id?: string;
	group_id?: string;
	message_type?: number;
	message_state?: number;
	item_list?: IlinkRawItem[];
	context_token?: string;
}

export interface IlinkCredentials {
	botToken: string;
	baseUrl: string;
}

export interface IlinkQrCode {
	qrcode: string;
	qrcodeImageContent: string;
}

export type IlinkQrStatus =
	| { status: "wait" | "scaned" | "expired" }
	| {
			status: "confirmed";
			botToken: string;
			botId: string | null;
			userId: string | null;
			baseUrl: string | null;
	  };

export interface IlinkUpdates {
	messages: IlinkRawMessage[];
	cursor: string;
	longPollMs: number;
}

export interface IlinkTextMessage {
	toUserId: string;
	contextToken: string;
	text: string;
	clientId: string;
}

export class IlinkApiError extends Error {
	readonly code: number | null;
	readonly status: number;

	constructor(message: string, options: { code: number | null; status: number }) {
		super(message);
		this.name = "IlinkApiError";
		this.code = options.code;
		this.status = options.status;
	}

	get sessionExpired(): boolean {
		return this.code === ILINK_SESSION_EXPIRED_CODE;
	}
}

export interface IlinkClientOptions {
	baseUrl?: string;
	botToken?: string;
	channelVersion?: string;
	fetch?: typeof fetch;
}

function randomUinHeader(): string {
	const value = new Uint32Array(1);
	crypto.getRandomValues(value);
	return btoa(String(value[0]));
}

function isAbortError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === "AbortError" || error.name === "TimeoutError")
	);
}

function stringField(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

function errorCode(body: Record<string, unknown>): number | null {
	for (const key of ["ret", "errcode"]) {
		const value = body[key];
		if (typeof value === "number" && value !== 0) return value;
	}
	return null;
}

export class IlinkClient {
	private readonly baseUrl: string;
	private readonly botToken: string | null;
	private readonly channelVersion: string;
	private readonly fetchImpl: typeof fetch;

	constructor(options: IlinkClientOptions = {}) {
		this.baseUrl = (options.baseUrl ?? ILINK_DEFAULT_BASE_URL).replace(/\/$/, "");
		this.botToken = options.botToken ?? null;
		this.channelVersion = options.channelVersion ?? ILINK_DEFAULT_CHANNEL_VERSION;
		this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
	}

	static withCredentials(
		credentials: IlinkCredentials,
		options: Omit<IlinkClientOptions, "baseUrl" | "botToken"> = {},
	): IlinkClient {
		return new IlinkClient({
			...options,
			baseUrl: credentials.baseUrl,
			botToken: credentials.botToken,
		});
	}

	private headers(body: string | null): Record<string, string> {
		const headers: Record<string, string> = {
			"iLink-App-ClientVersion": "1",
		};
		if (body !== null) {
			headers["content-type"] = "application/json";
		}
		if (this.botToken !== null) {
			headers.AuthorizationType = "ilink_bot_token";
			headers.Authorization = `Bearer ${this.botToken}`;
			headers["X-WECHAT-UIN"] = randomUinHeader();
		}
		return headers;
	}

	private async request(
		method: "GET" | "POST",
		path: string,
		payload: Record<string, unknown> | null,
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> {
		const body =
			payload === null
				? null
				: JSON.stringify({ ...payload, base_info: { channel_version: this.channelVersion } });
		const timeout = AbortSignal.timeout(timeoutMs);
		const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
			method,
			headers: this.headers(body),
			...(body === null ? {} : { body }),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		const text = await response.text();
		let parsed: unknown = {};
		if (text.trim() !== "") {
			try {
				parsed = JSON.parse(text);
			} catch {
				throw new IlinkApiError(`iLink ${path} returned non-JSON (${response.status})`, {
					code: null,
					status: response.status,
				});
			}
		}
		const record =
			typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: {};
		const code = errorCode(record);
		if (!response.ok || code !== null) {
			const detail = stringField(record.errmsg) ?? response.statusText;
			throw new IlinkApiError(
				`iLink ${path} failed (${code ?? response.status})${detail ? `: ${detail}` : ""}`,
				{ code, status: response.status },
			);
		}
		return record;
	}

	private requireToken(): void {
		if (this.botToken === null) {
			throw new Error("iLink bot token is required for this call");
		}
	}

	async getBotQrCode(): Promise<IlinkQrCode> {
		const body = await this.request(
			"GET",
			"/ilink/bot/get_bot_qrcode?bot_type=3",
			null,
			REQUEST_TIMEOUT_MS,
		);
		const qrcode = stringField(body.qrcode);
		const image = stringField(body.qrcode_img_content);
		if (!qrcode || !image) {
			throw new IlinkApiError("iLink did not return a QR code", { code: null, status: 200 });
		}
		return { qrcode, qrcodeImageContent: image };
	}

	async getQrCodeStatus(qrcode: string, signal?: AbortSignal): Promise<IlinkQrStatus> {
		let body: Record<string, unknown>;
		try {
			body = await this.request(
				"GET",
				`/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
				null,
				DEFAULT_LONG_POLL_MS + LONG_POLL_GRACE_MS,
				signal,
			);
		} catch (error) {
			if (isAbortError(error) && !signal?.aborted) return { status: "wait" };
			throw error;
		}
		const status = stringField(body.status);
		if (status === "confirmed") {
			const botToken = stringField(body.bot_token);
			if (!botToken) {
				throw new IlinkApiError("iLink confirmed the login without a bot token", {
					code: null,
					status: 200,
				});
			}
			return {
				status,
				botToken,
				botId: stringField(body.ilink_bot_id),
				userId: stringField(body.ilink_user_id),
				baseUrl: stringField(body.baseurl),
			};
		}
		if (status === "scaned" || status === "expired") return { status };
		return { status: "wait" };
	}

	/**
	 * One long poll. A client-side timeout is an empty poll that keeps the cursor,
	 * because the server may hold the request for its full window.
	 */
	async getUpdates(cursor: string, signal?: AbortSignal, longPollMs = DEFAULT_LONG_POLL_MS): Promise<IlinkUpdates> {
		this.requireToken();
		let body: Record<string, unknown>;
		try {
			body = await this.request(
				"POST",
				"/ilink/bot/getupdates",
				{ get_updates_buf: cursor },
				longPollMs + LONG_POLL_GRACE_MS,
				signal,
			);
		} catch (error) {
			if (isAbortError(error) && !signal?.aborted) {
				return { messages: [], cursor, longPollMs };
			}
			throw error;
		}
		const messages = Array.isArray(body.msgs)
			? body.msgs.filter(
					(message): message is IlinkRawMessage =>
						typeof message === "object" && message !== null,
				)
			: [];
		const nextCursor = typeof body.get_updates_buf === "string" ? body.get_updates_buf : cursor;
		const hint = body.longpolling_timeout_ms;
		return {
			messages,
			cursor: nextCursor,
			longPollMs: typeof hint === "number" && hint > 0 ? hint : longPollMs,
		};
	}

	async sendText(message: IlinkTextMessage): Promise<void> {
		this.requireToken();
		await this.request(
			"POST",
			"/ilink/bot/sendmessage",
			{
				msg: {
					from_user_id: "",
					to_user_id: message.toUserId,
					client_id: message.clientId,
					message_type: IlinkMessageType.bot,
					message_state: IlinkMessageState.finished,
					context_token: message.contextToken,
					item_list: [{ type: IlinkItemType.text, text_item: { text: message.text } }],
				},
			},
			REQUEST_TIMEOUT_MS,
		);
	}

	async getTypingTicket(userId: string, contextToken: string): Promise<string | null> {
		this.requireToken();
		const body = await this.request(
			"POST",
			"/ilink/bot/getconfig",
			{ ilink_user_id: userId, context_token: contextToken },
			REQUEST_TIMEOUT_MS,
		);
		return stringField(body.typing_ticket);
	}

	async sendTyping(userId: string, typingTicket: string, typing: boolean): Promise<void> {
		this.requireToken();
		await this.request(
			"POST",
			"/ilink/bot/sendtyping",
			{
				ilink_user_id: userId,
				to_user_id: userId,
				typing_ticket: typingTicket,
				status: typing ? 1 : 2,
			},
			REQUEST_TIMEOUT_MS,
		);
	}
}
