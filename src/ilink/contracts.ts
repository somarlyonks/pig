import type { IlinkInboundMessage } from "./messages.ts";

export type IlinkAccountStatus = "unconfigured" | "active" | "expired";

/** Who may start a model turn: everyone, an explicit list, or only the login owner. */
export type IlinkAllowedUsers = "*" | readonly string[] | null;

export interface IlinkMediaObject {
	body: ArrayBuffer | ReadableStream<Uint8Array>;
	contentType: string;
	size?: number;
}

export interface IlinkMediaStore {
	put(key: string, data: ArrayBuffer, contentType: string): Promise<void>;
	get(key: string): Promise<IlinkMediaObject | null>;
}

export interface IlinkUpdateBatch {
	/** The cursor the relay polled with. */
	cursor: string;
	/** The cursor iLink returned with these messages. */
	nextCursor: string;
	messages: IlinkInboundMessage[];
}

export interface IlinkAdmissionResult {
	admitted: number;
	duplicates: number;
	ignored: number;
	cursorAccepted: boolean;
	cursor: string;
}

export interface IlinkCredentialsInput {
	botToken: string;
	baseUrl: string;
	botId: string | null;
	ownerUserId: string | null;
}

export interface IlinkOutboxActivity {
	activeTurns: number;
	/** Earliest retry wake timestamp when all active turns are sleeping, or null if work is runnable/idle. */
	nextWakeAt: number | null;
}

export interface IlinkRelayState extends IlinkOutboxActivity {
	status: IlinkAccountStatus;
	cursor: string;
	transport: "inbound" | "outbound";
	mediaEnabled: boolean;
	allowedUsers: IlinkAllowedUsers;
	credentials: IlinkCredentialsInput | null;
}

export function isAllowedPeer(
	peerId: string,
	allowed: IlinkAllowedUsers,
	ownerUserId: string | null,
): boolean {
	if (allowed === "*") return true;
	if (allowed !== null && allowed.length > 0) return allowed.includes(peerId);
	return ownerUserId !== null && ownerUserId === peerId;
}
