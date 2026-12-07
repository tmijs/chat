import { format, parse } from '@tmi.js/irc-parser';
import type { IrcMessage, FormatMessage, ChannelString } from '@tmi.js/irc-parser';
import EventEmitter from './lib/EventEmitter';
import Identity, { type TokenValue } from './lib/Identity';
import Channel, { ChannelPlaceholder } from './lib/Channel';
import * as util from './lib/util';
import * as irc from './irc';
import type {
	Drops, GlobalUserState, Message, Moderation, RoomState, Raid, Subscription,
	SharedChatNotice, Unraid, UserState, ViewerMilestone, Whisper,
} from './twitch/events';
import type { Emote } from './types';

const ANONYMOUS_GIFTER_LOGIN = 'ananonymousgifter';

function getUser(tags: irc.PRIVMSG.Tags | irc.USERNOTICE.Tags) {
	const { badges } = tags;
	return {
		id: tags.userId,
		color: tags.color,
		display: tags.displayName,
		badges,
		badgeInfo: tags.badgeInfo,
		isBot: badges.has('bot-badge'),
		isBroadcaster: badges.has('broadcaster') || tags.roomId === tags.userId,
		// The "mod" tag is understood to be deprecated, though not marked that way in documentation.
		isMod: badges.has('moderator') || badges.has('lead_moderator') || tags.mod,
		isLeadMod: badges.has('lead_moderator'),
		isSubscriber: tags.subscriber || badges.has('subscriber') || badges.has('founder'),
		isFounder: badges.has('founder'),
		isVip: ('vip' in tags && tags.vip === true) || badges.has('vip'),
		type: tags.userType,
	};
}

export interface ClientOptions {
	token: TokenValue;
	channels: string[];
	/** Interval between client-originated IRC PING commands. Defaults to 15 seconds. */
	pingIntervalMs: number;
	/** Time to wait for PONG before reconnecting. Defaults to 10 seconds. */
	pingTimeoutMs: number;
	socketOpenTimeoutMs: number;
	tokenTimeoutMs: number;
	authenticationTimeoutMs: number;
	joinTimeoutMs: number;
	reconnectBaseDelayMs: number;
	reconnectMultiplier: number;
	reconnectMaxDelayMs: number;
	reconnectStableResetMs: number;
	random: () => number;
	commandTimeoutDefaultMs: number;
	commandTimeoutMinMs: number;
	commandTimeoutMaxMs: number;
	commandTimeoutMarginMs: number;
	/**
	 * Set the minimum delay between sending join method calls for channels queued with the Client options or after
	 * reconnecting. Defaults to `500` milliseconds.
	 */
	joinDelayMs: number;
}

export type ConnectionEvents = {
	connect: { generation: number; state: ConnectionState; connectedAt: number; };
	close: { reason: string; code: number; wasCloseCalled: boolean; wasClean?: boolean; generation: number; state: ConnectionState; lastInboundAt?: number; };
	socketError: Event;
	reconnecting: { attempts: number; waitTime: number; reason: string; generation: number; state: ConnectionState; scheduledAt: number; };
	pong: { generation: number; latencyMs: number; receivedAt: number; };
	stateChange: { previous: ConnectionState; current: ConnectionState; generation: number; };
};

export type ConnectionState = 'disconnected' | 'connecting' | 'authenticating' | 'connected' | 'joining' | 'ready' | 'reconnecting' | 'closing';

export interface ConnectionStatus {
	readonly generation: number;
	readonly state: ConnectionState;
	readonly stateChangedAt: number;
	readonly connectedAt?: number;
	readonly lastInboundAt?: number;
	readonly lastPingSentAt?: number;
	readonly lastPongReceivedAt?: number;
	readonly latencyMs?: number;
	readonly reconnectAttempts: number;
}

export class ConnectionClosedError extends Error {
	constructor(public readonly code: number, public readonly reason: string, public readonly generation: number) {
		super(`Connection closed${reason ? `: ${reason}` : ''} (code ${code})`);
		this.name = 'ConnectionClosedError';
	}
}

export class AuthenticationError extends Error {
	constructor(message: string, public readonly transient: boolean, options?: ErrorOptions) {
		super(message, options);
		this.name = 'AuthenticationError';
	}
}

export class CommandTimeoutError extends Error {
	constructor(
		public readonly command: string,
		public readonly channel: string | undefined,
		public readonly generation: number,
		public readonly timeoutMs: number,
	) {
		super(`Did not receive command in time (Command: ${command}, Waited: ${timeoutMs}ms)`);
		this.name = 'CommandTimeoutError';
	}
}

export class ProtocolError extends Error {
	readonly line: string;
	constructor(message: string, line: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'ProtocolError';
		this.line = line.slice(0, 200);
	}
}

export type OtherEvents = {
	ircMessage: [ ircMessage: IrcMessage ];
	error: [ error: Error ];
};

namespace MessageDropped {
	export interface Event {
		channel: Channel;
		reason:
			| 'msg_channel_suspended'
			| 'msg_banned_phone_number_alias'
			| 'msg_duplicate'
			| 'msg_timedout'
			| 'msg_warned'
			| 'unrecognized_cmd';
		systemMessage: string;
		tags: irc.NOTICE.Tags;
	}
}

export type ChatEvents = {
	message: Message.Event;
	messageDropped: MessageDropped.Event;
	whisper: Whisper.Event;
	globalUserState: GlobalUserState.Event;
	userState: UserState.Event;
	roomState: RoomState.Event;
	moderation: Moderation.Event;
	raid: Raid.Event;
	unraid: Unraid.Event;
	sub: Subscription.Event;
	badgeUpgrade: Message.EventBadgeUpgrade;
	drops: Drops.Event;
	viewerMilestone: ViewerMilestone.Event;
	sharedChatNotice: SharedChatNotice.Event;
	join: { channel: Channel; };
	part: { channel: Channel; };
};

export type ClientEvents = ConnectionEvents & OtherEvents & ChatEvents;

interface Keepalive {
	maxWaitTimeoutMs: number;
	/** The timestamp of the last ping received. */
	lastPingReceivedAt?: number;
	/** The timestamp of the last pong received. */
	lastPongReceivedAt?: number;
	/** The timestamp of the last ping sent. */
	lastPingSent?: number;
	/** The latency in milliseconds. */
	latencyMs?: number;
	/** The interval ID for the ping interval. */
	pingInterval?: ReturnType<typeof setInterval>;
	/** The interval in seconds between each ping. */
	pingIntervalSeconds: number;
	/** The timeout ID for the ping timeout. */
	pingTimeout?: ReturnType<typeof setTimeout>;
	/** The timeout in seconds for the ping timeout. */
	pingTimeoutSeconds: number;
	/** The amount of reconnect attempts. */
	reconnectAttempts: number;
	/** The timeout ID for the reconnect timeout. */
	reconnectTimeout?: ReturnType<typeof setTimeout>;
	/** A function to cancel the current reconnect attempt. Calling this will throw an error for the reconnect caller. */
	cancelReconnect?: () => void;
}

type ToTuples<T extends Record<string, any>> = {
	[K in keyof T]: T[K] extends any[] ? T[K] : T[K] extends void ? [] : [ event: T[K] ];
};

export class Client extends EventEmitter<ToTuples<ClientEvents>> {
	socket?: WebSocket = undefined;
	readonly keepalive: Keepalive = {
		maxWaitTimeoutMs: 15_000,
		pingIntervalSeconds: 15,
		pingTimeoutSeconds: 10,
		reconnectAttempts: 0,
	};
	channelsPendingJoin: Set<string>;
	pendingChannelJoinDelayMs: number = 10_000 / 20;
	channels = new Set<Channel>();
	channelsById = new Map<string, Channel>();
	channelsByLogin = new Map<string, Channel>();
	identity = new Identity();
	didConnectAnonymously?: boolean;
	wasCloseCalled = false;
	private reconnectPromise?: Promise<void>;
	private failAttempt?: (reason: string) => void;
	state: ConnectionState = 'disconnected';
	private generation = 0;
	private socketOpenTimeout?: ReturnType<typeof setTimeout>;
	private authenticationTimeout?: ReturnType<typeof setTimeout>;
	private tokenTimeoutMs = 15_000;
	private socketOpenTimeoutMs = 15_000;
	private authenticationTimeoutMs = 15_000;
	private joinTimeoutMs = 15_000;
	private reconnectBaseDelayMs = 1_000;
	private reconnectMultiplier = 1.23;
	private reconnectMaxDelayMs = 60_000;
	private reconnectStableResetMs = 30_000;
	private random = Math.random;
	private reconnectStableTimer?: ReturnType<typeof setTimeout>;
	private commandTimeoutDefaultMs = 5_000;
	private commandTimeoutMinMs = 3_000;
	private commandTimeoutMaxMs = 15_000;
	private commandTimeoutMarginMs = 1_000;
	private smoothedRttMs?: number;
	private stateChangedAt = Date.now();
	private connectedAt?: number;
	private lastInboundAt?: number;
	private pendingWaitCancellations = new Set<(error: ConnectionClosedError) => void>();
	private terminalAuthenticationFailure = false;
	constructor(opts?: Partial<ClientOptions>) {
		super();
		this.channelsPendingJoin = (opts?.channels ?? []).reduce((p, n) => {
			p.add(Channel.toLogin(n));
			return p;
		}, new Set<string>());
		if(opts?.token) {
			this.identity.setToken(opts.token);
		}
		if(opts?.joinDelayMs !== undefined) {
			this.pendingChannelJoinDelayMs = opts.joinDelayMs;
		}
		if(opts?.pingIntervalMs !== undefined) {
			this.keepalive.pingIntervalSeconds = opts.pingIntervalMs / 1000;
		}
		if(opts?.pingTimeoutMs !== undefined) {
			this.keepalive.pingTimeoutSeconds = opts.pingTimeoutMs / 1000;
		}
		this.socketOpenTimeoutMs = opts?.socketOpenTimeoutMs ?? this.socketOpenTimeoutMs;
		this.tokenTimeoutMs = opts?.tokenTimeoutMs ?? this.tokenTimeoutMs;
		this.authenticationTimeoutMs = opts?.authenticationTimeoutMs ?? this.authenticationTimeoutMs;
		this.joinTimeoutMs = opts?.joinTimeoutMs ?? this.joinTimeoutMs;
		this.reconnectBaseDelayMs = opts?.reconnectBaseDelayMs ?? this.reconnectBaseDelayMs;
		this.reconnectMultiplier = opts?.reconnectMultiplier ?? this.reconnectMultiplier;
		this.reconnectMaxDelayMs = opts?.reconnectMaxDelayMs ?? this.reconnectMaxDelayMs;
		this.reconnectStableResetMs = opts?.reconnectStableResetMs ?? this.reconnectStableResetMs;
		this.random = opts?.random ?? this.random;
		this.commandTimeoutDefaultMs = opts?.commandTimeoutDefaultMs ?? this.commandTimeoutDefaultMs;
		this.commandTimeoutMinMs = opts?.commandTimeoutMinMs ?? this.commandTimeoutMinMs;
		this.commandTimeoutMaxMs = opts?.commandTimeoutMaxMs ?? this.commandTimeoutMaxMs;
		this.commandTimeoutMarginMs = opts?.commandTimeoutMarginMs ?? this.commandTimeoutMarginMs;
	}
	private setState(current: ConnectionState) {
		if(this.state === current) return;
		const previous = this.state;
		this.state = current;
		this.stateChangedAt = Date.now();
		this.emit('stateChange', { previous, current, generation: this.generation });
		clearTimeout(this.reconnectStableTimer);
		if(current === 'ready') {
			this.reconnectStableTimer = setTimeout(() => {
				if(this.state === 'ready') this.keepalive.reconnectAttempts = 0;
			}, this.reconnectStableResetMs);
			(this.reconnectStableTimer as { unref?(): void; }).unref?.();
		}
	}
	get connectionStatus(): ConnectionStatus {
		return Object.freeze({
			generation: this.generation,
			state: this.state,
			stateChangedAt: this.stateChangedAt,
			connectedAt: this.connectedAt,
			lastInboundAt: this.lastInboundAt,
			lastPingSentAt: this.keepalive.lastPingSent,
			lastPongReceivedAt: this.keepalive.lastPongReceivedAt,
			latencyMs: this.keepalive.latencyMs,
			reconnectAttempts: this.keepalive.reconnectAttempts,
		});
	}
	connect() {
		if(this.isConnected()) {
			throw new Error('Client is already connected');
		}
		this.wasCloseCalled = false;
		this.terminalAuthenticationFailure = false;
		this.didConnectAnonymously = undefined;
		this.generation++;
		this.setState('connecting');
		const socket = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
		this.socket = socket;
		socket.onmessage = e => {
			if(this.socket === socket) this.onSocketMessage(e);
		};
		socket.onclose = e => {
			if(this.socket === socket) this.onSocketClose(e);
		};
		socket.onopen = e => {
			if(this.socket === socket) {
				void this.onSocketOpen(socket, e).catch(error => {
					if(this.socket === socket) {
						const authenticationError = error instanceof AuthenticationError
							? error
							: new AuthenticationError('Failed to obtain an IRC authentication token', true, { cause: error });
						this.emit('error', authenticationError);
						this.requestReconnect('Connection setup failed');
					}
				});
			}
		};
		socket.onerror = e => {
			if(this.socket === socket) this.onSocketError(e);
		};
		this.socketOpenTimeout = setTimeout(() => {
			if(this.socket === socket && socket.readyState !== WebSocket.OPEN) {
				this.requestReconnect('WebSocket open timeout exceeded');
			}
		}, this.socketOpenTimeoutMs);
		(this.socketOpenTimeout as { unref?(): void; }).unref?.();
	}
	close() {
		this.wasCloseCalled = true;
		this.setState('closing');
		this.keepalive.cancelReconnect?.();
		this.closeSocket();
	}
	reconnect(reason: string = 'reconnect called') {
		if(this.reconnectPromise) return this.reconnectPromise;
		this.reconnectPromise = this.performReconnect(reason).finally(() => {
			this.reconnectPromise = undefined;
		});
		return this.reconnectPromise;
	}
	private async performReconnect(reason: string) {
		if(this.keepalive.reconnectTimeout) {
			throw new Error('Cannot reconnect while already reconnecting');
		}
		let cancel!: () => void;
		const cancellation = new Promise<never>((_, reject) => {
			cancel = () => {
				clearTimeout(this.keepalive.reconnectTimeout);
				this.keepalive.reconnectTimeout = undefined;
				reject(new Error('Reconnect cancelled'));
			};
		});
		this.keepalive.cancelReconnect = cancel;
		try {
			let retryReason: string | undefined = reason;
			while(retryReason !== undefined) {
				retryReason = await Promise.race([ this.attemptReconnect(retryReason), cancellation ]);
			}
		} finally {
			this.failAttempt = undefined;
			this.keepalive.cancelReconnect = undefined;
		}
	}
	/** Resolves with `undefined` once authenticated, or with the reason the attempt failed and has to be retried. */
	private attemptReconnect(reason: string) {
		this.closeSocket();
		this.setState('reconnecting');
		const exponentialDelay = Math.min(
			this.reconnectBaseDelayMs * this.reconnectMultiplier ** this.keepalive.reconnectAttempts++,
			this.reconnectMaxDelayMs,
		);
		const reconnectWaitTime = exponentialDelay / 2 + this.random() * exponentialDelay / 2;
		return new Promise<string | undefined>((resolve, reject) => {
			this.keepalive.reconnectTimeout = setTimeout(() => {
				this.keepalive.reconnectTimeout = undefined;
				const settle = (failure?: string) => {
					this.off('stateChange', listener);
					this.failAttempt = undefined;
					if(this.terminalAuthenticationFailure) {
						reject(new AuthenticationError('Reconnect stopped: authentication failed', false));
					} else {
						resolve(failure);
					}
				};
				const listener = ({ current }: { current: ConnectionState; }) => {
					if(current === 'connected') settle();
				};
				this.on('stateChange', listener);
				this.failAttempt = settle;
				this.connect();
			}, reconnectWaitTime);
			this.emit('reconnecting', {
				attempts: this.keepalive.reconnectAttempts,
				waitTime: reconnectWaitTime,
				reason,
				generation: this.generation,
				state: this.state,
				scheduledAt: Date.now() + reconnectWaitTime,
			});
		});
	}
	private waitForState(target: ConnectionState) {
		if(this.state === target || (target === 'connected' && (this.state === 'joining' || this.state === 'ready'))) {
			return Promise.resolve();
		}
		return new Promise<void>(resolve => {
			const listener = ({ current }: { current: ConnectionState; }) => {
				if(current === target || (target === 'connected' && (current === 'joining' || current === 'ready'))) {
					this.off('stateChange', listener);
					resolve();
				}
			};
			this.on('stateChange', listener);
		});
	}
	waitUntilReady() {
		return this.waitForState('ready');
	}
	private closeSocket() {
		this.stopKeepalive();
		clearTimeout(this.socketOpenTimeout);
		clearTimeout(this.authenticationTimeout);
		clearTimeout(this.reconnectStableTimer);
		if(this.socket && this.socket.readyState !== WebSocket.CLOSING && this.socket.readyState !== WebSocket.CLOSED) {
			this.socket.close();
		}
	}
	private requestReconnect(reason: string) {
		// A reconnect is already waiting on this socket: fail its attempt so that it schedules the next one.
		if(this.failAttempt) {
			this.failAttempt(reason);
			return;
		}
		void this.reconnect(reason).catch(err => {
			// The rejection of the credentials has been emitted already.
			if(!this.terminalAuthenticationFailure) this.emit('error', err as Error);
		});
	}
	private onSocketMessage(event: MessageEvent<string>) {
		this.lastInboundAt = Date.now();
		event.data.trim().split('\r\n').forEach(line => {
			try {
				if(!this.onIrcLine(line)) {
					this.emit('error', new ProtocolError('Unable to parse IRC line', line));
				}
			} catch(error) {
				this.emit('error', error instanceof ProtocolError
					? error
					: new ProtocolError('IRC message handler failed', line, { cause: error }));
			}
		});
	}
	private onSocketClose(event: CloseEvent) {
		clearInterval(this.keepalive.pingInterval);
		clearTimeout(this.keepalive.pingTimeout);
		this.clearChannels();
		this.cancelPendingWaits(new ConnectionClosedError(event.code, event.reason, this.generation));
		if(this.wasCloseCalled) this.setState('disconnected');
		if(!this.wasCloseCalled && !this.terminalAuthenticationFailure && !this.keepalive.cancelReconnect) {
			this.requestReconnect('Socket was closed unexpectedly');
		} else if(!this.wasCloseCalled) {
			this.failAttempt?.('Socket was closed unexpectedly');
		}
		this.emit('close', {
			reason: event.reason,
			code: event.code,
			wasCloseCalled: this.wasCloseCalled,
			wasClean: event.wasClean,
			generation: this.generation,
			state: this.state,
			lastInboundAt: this.lastInboundAt,
		});
	}
	private cancelPendingWaits(error: ConnectionClosedError) {
		for(const cancel of [...this.pendingWaitCancellations]) cancel(error);
	}
	private async onSocketOpen(socket: WebSocket, event: Event) {
		clearTimeout(this.socketOpenTimeout);
		this.setState('authenticating');
		// "schmoopiie" is the default anonymous token historically. It is the name of the original tmi.js author.
		let token = 'schmoopiie';
		let isAnon = this.identity.isAnonymous();
		if(!isAnon) {
			const tokenValue = await this.withTimeout(
				this.identity.getToken(),
				this.tokenTimeoutMs,
				new AuthenticationError('IRC authentication token resolution timed out', true),
			);
			if(this.socket !== socket) return;
			// If the string is empty or possibly nullish, fallback to being anonymous.
			if(tokenValue) {
				token = `oauth:${tokenValue}`;
			}
			else {
				isAnon = true;
			}
		}
		if(this.socket !== socket) return;
		this.didConnectAnonymously = isAnon;
		this.sendIrc({ command: 'CAP REQ', params: [ 'twitch.tv/commands', 'twitch.tv/tags' ] });
		this.sendIrc({ command: 'PASS', params: [ token ] });
		this.sendIrc({ command: 'NICK', params: [ isAnon ? 'justinfan123456' : 'justinfan' ] })
		this.authenticationTimeout = setTimeout(() => {
			this.requestReconnect('IRC authentication timeout exceeded');
		}, this.authenticationTimeoutMs);
		(this.authenticationTimeout as { unref?(): void; }).unref?.();
	}
	private withTimeout<T>(promise: Promise<T>, timeoutMs: number, error: Error) {
		return new Promise<T>((resolve, reject) => {
			const timeout = setTimeout(() => reject(error), timeoutMs);
			(timeout as { unref?(): void; }).unref?.();
			promise.then(value => { clearTimeout(timeout); resolve(value); }, error => { clearTimeout(timeout); reject(error); });
		});
	}
	private onSocketError(event: Event) {
		this.emit('socketError', event);
	}
	getChannelById(id: string) {
		return this.channelsById.get(id);
	}
	getChannelByLogin(login: string) {
		return this.channelsByLogin.get(Channel.toLogin(login));
	}
	private removeChannel(channel: Channel) {
		const successA = this.channels.delete(channel);
		const successB = this.channelsById.delete(channel.id);
		const successC = this.channelsByLogin.delete(channel.login);
		return successA && successB && successC;
	}
	private clearChannels() {
		this.channels.clear();
		this.channelsById.clear();
		this.channelsByLogin.clear();
	}
	getChannelPlaceholder(id?: string, login?: string) {
		const channel = new ChannelPlaceholder(id, login);
		return channel;
	}
	onIrcLine(line: string) {
		const ircMessage = parse(line, irc.parseTag);
		if(!ircMessage) {
			return false;
		}
		this.onIrcMessage(ircMessage);
		return true;
	}
	onIrcMessage(ircMessage: IrcMessage) {
		this.emit('ircMessage', ircMessage);
		switch(ircMessage.command) {
			case 'PING':
				return this.handlePING(ircMessage);
			case 'PONG':
				return this.handlePONG(ircMessage);
			case 'PRIVMSG':
				return this.handlePRIVMSG(ircMessage as any);
			case 'USERSTATE':
				return this.handleUSERSTATE(ircMessage as any);
			case 'GLOBALUSERSTATE':
				return this.handleGLOBALUSERSTATE(ircMessage as any);
			case 'USERNOTICE':
				return this.handleUSERNOTICE(ircMessage as any);
			case 'NOTICE':
				return this.handleNOTICE(ircMessage as any);
			case 'CLEARCHAT':
				return this.handleCLEARCHAT(ircMessage as any);
			case 'CLEARMSG':
				return this.handleCLEARMSG(ircMessage as any);
			case 'ROOMSTATE':
				return this.handleROOMSTATE(ircMessage as any);
			case 'PART':
				return this.handlePART(ircMessage as any);
			case 'WHISPER':
				return this.handleWHISPER(ircMessage as any);
			case 'RECONNECT':
				return this.handleRECONNECT(ircMessage);
			case '376':
				return this.handle376(ircMessage);
			// Ignore these messages
			case 'CAP':
			case 'JOIN':
			case '001':
			case '002':
			case '003':
			case '004':
			case '353':
			case '366':
			case '375':
			case '372': {
				break;
			}
			default: {
				// TODO:
				break;
			}
		}
	}
	private handlePING(ircMessage: IrcMessage) {
		this.keepalive.lastPingReceivedAt = Date.now();
		this.sendIrc({ command: 'PONG', params: ircMessage.params });
	}
	private handlePONG(ircMessage: IrcMessage) {
		clearTimeout(this.keepalive.pingTimeout);
		this.keepalive.pingTimeout = undefined;
		this.keepalive.lastPongReceivedAt = Date.now();
		if(this.keepalive.lastPingSent === undefined) {
			throw new Error('Received PONG without having sent a PING');
		}
		this.keepalive.latencyMs = this.keepalive.lastPongReceivedAt - this.keepalive.lastPingSent;
		this.smoothedRttMs = this.smoothedRttMs === undefined
			? this.keepalive.latencyMs
			: this.smoothedRttMs * 0.8 + this.keepalive.latencyMs * 0.2;
		this.emit('pong', {
			generation: this.generation,
			latencyMs: this.keepalive.latencyMs,
			receivedAt: this.keepalive.lastPongReceivedAt,
		});
	}
	private handlePRIVMSG({ tags, prefix, channel: channelString, params }: irc.PRIVMSG.IrcMessage) {
		type E = Message.Event;
		const channel = this.getChannelById(tags.roomId) ?? this.getChannelPlaceholder(tags.roomId, channelString);
		let text = params[0];
		const isAction = util.isActionMessage(text);
		if(isAction) {
			text = util.trimActionMessage(text);
		}
		let sharedChat: E['sharedChat'];
		let cheer: E['cheer'];
		let parent: E['parent'];
		let reward: E['reward'];
		if('sourceRoomId' in tags) {
			const sharedChannel = this.getChannelById(tags.sourceRoomId!) ?? this.getChannelPlaceholder(tags.sourceRoomId, undefined);
			sharedChat = {
				channel: sharedChannel,
				user: {
					badges: tags.sourceBadges!,
					badgeInfo: tags.sourceBadgeInfo!,
				},
				message: {
					id: tags.sourceId!
				},
				sourceOnly: tags.sourceOnly!,
			};
		}
		if('bits' in tags) {
			cheer = {
				bits: tags.bits
			};
		}
		if('replyParentMsgId' in tags) {
			parent = {
				id: tags.replyParentMsgId,
				text: tags.replyParentMsgBody,
				user: {
					id: tags.replyParentUserId,
					login: tags.replyParentUserLogin,
					display: tags.replyParentDisplayName
				},
				thread: {
					id: tags.replyThreadParentMsgId,
					user: {
						id: tags.replyThreadParentUserId,
						login: tags.replyThreadParentUserLogin,
						display: tags.replyThreadParentDisplayName
					}
				}
			};
		}
		if('customRewardId' in tags && tags.customRewardId) {
			reward = {
				type: 'custom',
				rewardId: tags.customRewardId
			};
		}
		else if('msgId' in tags && tags.msgId) {
			switch(tags.msgId) {
				case 'highlighted-message': {
					reward = { type: 'highlighted' };
					break;
				}
				case 'skip-subs-mode-message': {
					reward = { type: 'skipSubs' };
					break;
				}
				case 'gigantified-emote-message': {
					let finalEmote: Emote;
					const getEmote = () => {
						if(finalEmote) {
							return finalEmote;
						}
						if(!tags.emotes.length) {
							throw new Error('No emotes found in gigantified emote message');
						}
						let _finalEmote: Emote = tags.emotes[0];
						let finalIndex = _finalEmote.indices.at(-1)![1];
						for(let i = 1; i < tags.emotes.length; i++) {
							const emote = tags.emotes[i];
							const emoteIndex = emote.indices.at(-1)![1];
							if(emoteIndex > finalIndex) {
								finalEmote = emote;
								finalIndex = emoteIndex;
							}
						}
						finalEmote = _finalEmote;
						return finalEmote;
					};
					reward = {
						type: 'gigantifiedEmote',
						get emote() {
							return getEmote();
						},
						get emoteId() {
							return getEmote().id;
						},
					};
					break;
				}
				case 'animated-message': {
					reward = {
						type: 'messageEffects',
						animation: tags.animationId
					};
					break;
				}
				default: {
					reward = {
						type: 'unknown',
						msgId: (tags as { msgId: string; }).msgId
					};
					break;
				}
			}
		}
		this.emit('message', {
			channel,
			user: {
				...getUser(tags),
				login: prefix.nick,
				isTurbo: tags.turbo,
				isReturningChatter: tags.returningChatter
			},
			message: {
				id: tags.id,
				text,
				flags: tags.flags,
				emotes: tags.emotes,
				gifs: tags.gifs ?? [],
				isAction,
				isFirst: tags.firstMsg
			},
			sharedChat,
			announcement: undefined,
			cheer,
			parent,
			reward,
			tags
		});
	}
	private handleUSERSTATE({ tags, channel: channelName }: irc.USERSTATE.IrcMessage) {
		const channel = this.getChannelByLogin(channelName) ?? this.getChannelPlaceholder(undefined, channelName);
		const { badges } = tags;
		const user = {
			id: this.identity.id!,
			color: tags.color,
			login: this.identity.name!,
			display: tags.displayName,
			badges,
			badgeInfo: tags.badgeInfo,
			isBot: badges.has('bot-badge'),
			isBroadcaster: badges.has('broadcaster'),
			isMod: badges.has('moderator') || badges.has('lead_moderator') || tags.mod,
			/**
			 * The USERSTATE does not seem to receive this badge as of writing, so expect this to be false. It has been
			 * included in case that changes.
			 */
			isLeadMod: badges.has('lead_moderator'),
			isSubscriber: tags.subscriber || badges.has('subscriber') || badges.has('founder'),
			isFounder: badges.has('founder'),
			isTurbo: badges.has('turbo'),
			isVip: badges.has('vip'),
			type: tags.userType,
		};
		channel.lastUserstate = {
			user,
		};
		this.emit('userState', {
			channel,
			user,
		});
	}
	private handleGLOBALUSERSTATE({ tags }: irc.GLOBALUSERSTATE.IrcMessage) {
		this.identity.id = tags.userId;
		this.emit('globalUserState', {
			user: {
				id: tags.userId,
				display: tags.displayName,
				color: tags.color,
				badges: tags.badges,
				badgeInfo: tags.badgeInfo,
				isTurbo: tags.badges.has('turbo'),
				type: tags.userType,
			},
			emoteSets: tags.emoteSets,
			tags
		});
	}
	private handleUSERNOTICE({ tags, channel: channelString, params }: irc.USERNOTICE.IrcMessage) {
		const channel = this.getChannelById(tags.roomId) ?? this.getChannelPlaceholder(tags.roomId, channelString);
		let text = params[0] ?? '';
		const isAction = util.isActionMessage(text);
		if(isAction) {
			text = util.trimActionMessage(text);
		}
		const user = {
			...getUser(tags),
			login: tags.login,
			isTurbo: 'turbo' in tags && tags.turbo === true,
			isReturningChatter: 'returningChatter' in tags && tags.returningChatter === true
		};
		let goal: Subscription.Goal | undefined;
		if('msgParamGoalContributionType' in tags && tags.msgParamGoalContributionType) {
			goal = {
				type: tags.msgParamGoalContributionType,
				description: tags.msgParamGoalDescription ?? '',
				current: tags.msgParamGoalCurrentContributions!,
				target: tags.msgParamGoalTargetContributions!,
				userContributions: tags.msgParamGoalUserContributions!
			};
		}
		const PRIME = 'Prime';
		const getTier = (plan: irc.USERNOTICE.SubPlanTierString) => {
			if(typeof plan !== 'string' || plan === PRIME) {
				return 1;
			}
			return parseInt(plan[0], 10) as Subscription.SubTierNumber;
		};
		const getSubPlan = <T extends { msgParamSubPlanName?: string; msgParamSubPlan: irc.USERNOTICE.SubPlanTierString; }>(tags: T) => {
			return {
				name: tags.msgParamSubPlanName as T['msgParamSubPlanName'],
				plan: tags.msgParamSubPlan,
				tier: getTier(tags.msgParamSubPlan),
				isPrime: tags.msgParamSubPlan === PRIME
			};
		};
		switch(tags.msgId) {
			case 'announcement': {
				this.emit('message', {
					channel,
					user,
					message: {
						id: tags.id,
						text,
						flags: tags.flags,
						emotes: tags.emotes,
						gifs: [],
						isAction,
						isFirst: 'firstMsg' in tags && tags.firstMsg === true
					},
					sharedChat: undefined,
					announcement: {
						color: tags.msgParamColor
					},
					cheer: undefined,
					parent: undefined,
					reward: undefined,
					tags
				});
				break;
			}
			case 'sub': {
				type E = Subscription.EventSub;
				this.emit('sub', {
					type: 'sub',
					channel,
					user,
					plan: getSubPlan(tags),
					multiMonth: {
						duration: tags.msgParamMultimonthDuration ?? 0
					},
					goal,
					tags
				});
				break;
			}
			case 'resub': {
				type E = Subscription.EventResub;
				let streak: E['streak'];
				let gift: E['gift'];
				if(tags.msgParamShouldShareStreak) {
					streak = {
						months: tags.msgParamStreakMonths!
					};
				}
				if(tags.msgParamWasGifted) {
					gift = {
						monthBeingRedeemed: tags.msgParamGiftMonthBeingRedeemed!,
						months: tags.msgParamGiftMonths as Subscription.GiftMonths,
						gifter: {
							isAnon: tags.msgParamAnonGift!,
							id: tags.msgParamGifterId!,
							login: tags.msgParamGifterLogin!,
							display: tags.msgParamGifterName!
						}
					};
				}
				this.emit('sub', {
					type: 'resub',
					channel,
					user,
					message: {
						id: tags.id,
						text,
						flags: tags.flags,
						emotes: tags.emotes,
						isAction,
					},
					cumulativeMonths: tags.msgParamCumulativeMonths,
					multiMonth: {
						duration: tags.msgParamMultimonthDuration ?? 0,
						tenure: tags.msgParamMultimonthTenure ?? 0
					},
					streak,
					plan: getSubPlan(tags),
					gift,
					tags
				});
				break;
			}
			case 'subgift': {
				type E = Subscription.EventSubGift;
				let mystery: E['mystery'];
				if(tags.msgParamCommunityGiftId) {
					mystery = {
						id: tags.msgParamCommunityGiftId
					};
				}
				this.emit('sub', {
					type: 'subGift',
					channel,
					user,
					recipient: {
						id: tags.msgParamRecipientId,
						login: tags.msgParamRecipientUserName,
						display: tags.msgParamRecipientDisplayName
					},
					cumulativeMonths: tags.msgParamMonths,
					plan: getSubPlan(tags),
					gift: {
						months: tags.msgParamGiftMonths as Subscription.GiftMonths,
						theme: tags.msgParamGiftTheme,
						originId: tags.msgParamOriginId,
					},
					mystery,
					goal,
					tags
				});
				break;
			}
			case 'submysterygift': {
				let giftMatch: Subscription.EventSubMysteryGift['giftMatch'];
				if('msgParamGiftMatch' in tags) {
					giftMatch = {
						type: tags.msgParamGiftMatch,
						bonusCount: tags.msgParamGiftMatchBonusCount,
						extraCount: tags.msgParamGiftMatchExtraCount,
						originalGifter: tags.msgParamGiftMatchGifterDisplayName
					};
				}
				this.emit('sub', {
					type: 'subMysteryGift',
					channel,
					user,
					plan: { ...getSubPlan(tags), name: undefined },
					mystery: {
						id: tags.msgParamCommunityGiftId,
						count: tags.msgParamMassGiftCount,
						theme: tags.msgParamGiftTheme,
						gifterLifetimeCount: tags.msgParamSenderCount
					},
					giftMatch,
					goal,
					tags
				});
				break;
			}
			case 'standardpayforward': {
				this.emit('sub', {
					type: 'standardPayForward',
					channel,
					user,
					recipient: {
						id: tags.msgParamRecipientId,
						login: tags.msgParamRecipientUserName,
						display: tags.msgParamRecipientDisplayName
					},
					tags
				});
				break;
			}
			case 'communitypayforward': {
				this.emit('sub', {
					type: 'communityPayForward',
					channel,
					user,
					priorGifter: {
						isAnon: tags.msgParamPriorGifterAnonymous,
						id: tags.msgParamPriorGifterId,
						login: tags.msgParamPriorGifterUserName,
						display: tags.msgParamPriorGifterDisplayName
					},
					tags
				});
				break;
			}
			case 'giftpaidupgrade': {
				this.emit('sub', {
					type: 'giftPaidUpgrade',
					channel,
					user,
					gifter: {
						isAnon: tags.msgParamSenderLogin === ANONYMOUS_GIFTER_LOGIN,
						login: tags.msgParamSenderLogin,
						display: tags.msgParamSenderName
					},
					goal,
					tags
				});
				break;
			}
			case 'primepaidupgrade': {
				this.emit('sub', {
					type: 'primePaidUpgrade',
					channel,
					user,
					plan: {
						name: undefined,
						plan: tags.msgParamSubPlan,
						tier: getTier(tags.msgParamSubPlan),
						isPrime: false
					},
					tags
				});
				break;
			}
			case 'gifteddropssummary': {
				this.emit('drops', {
					type: 'giftedDropsSummary',
					channel,
					user,
					recipientCount: tags.msgParamRecipientCount,
					tags
				});
				break;
			}
			case 'raid': {
				this.emit('raid', {
					channel,
					user: {
						...getUser(tags),
						login: tags.msgParamLogin,
					},
					viewers: tags.msgParamViewerCount,
					tags
				});
				break;
			}
			case 'unraid': {
				this.emit('unraid', {
					channel,
					tags
				});
				break;
			}
			case 'bitsbadgetier': {
				this.emit('badgeUpgrade', {
					type: 'bits',
					channel,
					user,
					threshold: tags.msgParamThreshold,
					tags,
					message: {
						id: tags.id,
						text,
						flags: tags.flags,
						emotes: tags.emotes,
						gifs: [],
						isAction,
						isFirst: 'firstMsg' in tags && tags.firstMsg === true
					},
				});
				break;
			}
			case 'socialsharingbadge': {
				this.emit('badgeUpgrade', {
					type: 'socialSharing',
					channel,
					user,
					threshold: tags.msgParamCurrentBadgeLevel,
					tags,
					message: {
						id: tags.id,
						text,
						flags: tags.flags,
						emotes: tags.emotes,
						gifs: [],
						isAction,
						isFirst: 'firstMsg' in tags && tags.firstMsg === true
					},
				});
				break;
			}
			case 'viewermilestone': {
				// Allow future categories to populate the type
				const isValidMilestoneType = (category: string): category is Exclude<ViewerMilestone.Event['type'], 'modiversary'> => {
					return category !== '' && category !== 'modiversary';
				}
				this.emit('viewerMilestone', {
					type: isValidMilestoneType(tags.msgParamCategory) ? tags.msgParamCategory : 'watch-streak',
					channel,
					user,
					milestone: {
						id: tags.msgParamId,
						value: tags.msgParamValue,
						reward: tags.msgParamCopoReward
					},
					message: {
						id: tags.id,
						text,
						flags: tags.flags,
						emotes: tags.emotes,
						isAction,
					},
					tags,
				});
				break;
			}
			case 'modiversary': {
				this.emit('viewerMilestone', {
					type: 'modiversary',
					channel,
					user,
					milestone: {
						id: '',
						value: tags.msgParamMonths,
						reward: 0
					},
					message: {
						id: tags.id,
						text,
						flags: tags.flags,
						emotes: tags.emotes,
						isAction,
					},
					tags,
				});
				break;
			}
			case 'sharedchatnotice': {
				const sharedChannel = this.getChannelById(tags.sourceRoomId!) ?? this.getChannelPlaceholder(tags.sourceRoomId, undefined);
				const sharedChat: SharedChatNotice.Event['sharedChat'] = {
					channel: sharedChannel,
					user: {
						badges: tags.sourceBadges!,
						badgeInfo: tags.sourceBadgeInfo!,
					},
					message: {
						id: tags.sourceId!
					},
					sourceOnly: tags.sourceOnly ?? false,
				};
				this.emit('sharedChatNotice', {
					type: tags.sourceMsgId,
					channel,
					sharedChat,
					timestamp: tags.tmiSentTs,
					tags
				});
				break;
			}
		}
	}
	private handleNOTICE({ channel: channelName, tags, params }: irc.NOTICE.IrcMessage) {
		const { msgId } = tags;
		if(!msgId) {
			const message = params[1];
			switch(message) {
				case 'Login authentication failed':
					// ':tmi.twitch.tv NOTICE * :Login authentication failed'
					this.terminalAuthenticationFailure = true;
					this.emit('error', new AuthenticationError(message, false));
					this.closeSocket();
					this.failAttempt?.(message);
					break;
				case 'Improperly formatted auth':
					// ':tmi.twitch.tv NOTICE * :Improperly formatted auth'
					this.terminalAuthenticationFailure = true;
					const error = new AuthenticationError(message, false);
					this.emit('error', error);
					this.closeSocket();
					this.failAttempt?.(message);
					break;
			}
			return;
		}
		const channel = this.getChannelByLogin(channelName) ?? this.getChannelPlaceholder(undefined, channelName);
		switch(msgId) {
			// Ignored messages
			case 'emote_only_on':
			case 'emote_only_off':
			case 'followers_on_zero':
			case 'followers_on':
			case 'followers_off':
			case 'r9k_on':
			case 'r9k_off':
			case 'slow_on':
			case 'slow_off':
			case 'subs_on':
			case 'subs_off':
				break;

			// Messages that mean a sent message was dropped
			case 'msg_channel_suspended':
			case 'msg_banned_phone_number_alias':
			case 'msg_duplicate':
			case 'msg_timedout':
			case 'msg_warned':
			case 'unrecognized_cmd':
				this.emit('messageDropped', {
					channel,
					reason: msgId,
					systemMessage: params[0] ?? '',
					tags
				});
				break;
		}
	}
	private handleCLEARCHAT({ channel: channelName, tags, params }: irc.CLEARCHAT.IrcMessage) {
		type E = Moderation.Event;
		const channel = this.getChannelById(tags.roomId) ?? this.getChannelPlaceholder(tags.roomId, channelName);
		const timestamp = tags.tmiSentTs;
		if('banDuration' in tags) {
			this.emit('moderation', {
				type: 'timeout',
				channel,
				duration: tags.banDuration,
				user: {
					id: tags.targetUserId,
					login: params[0]!
				},
				timestamp,
				tags
			});
		}
		else if('targetUserId' in tags) {
			this.emit('moderation', {
				type: 'ban',
				channel,
				user: {
					id: tags.targetUserId,
					login: params[0]!
				},
				timestamp,
				tags
			});
		}
		else {
			this.emit('moderation', {
				type: 'clearChat',
				channel,
				timestamp,
				tags
			});
		}
	}
	private handleCLEARMSG({ tags, channel: channelName, params }: irc.CLEARMSG.IrcMessage) {
		type E = Moderation.EventDeleteMessage;
		const channel = this.getChannelById(tags.roomId) ?? this.getChannelPlaceholder(tags.roomId, channelName);
		this.emit('moderation', {
			type: 'deleteMessage',
			channel,
			user: {
				login: tags.login,
			},
			message: {
				id: tags.targetMsgId,
				text: params[0]
			},
			timestamp: tags.tmiSentTs,
			tags
		});
	}
	private handleROOMSTATE({ tags, channel: channelName }: irc.ROOMSTATE.IrcMessage) {
		let channel = this.getChannelById(tags.roomId);
		if(!channel) {
			channel = new Channel(tags.roomId, channelName);
			this.channels.add(channel);
			this.channelsById.set(channel.id, channel);
			this.channelsByLogin.set(channel.login, channel);
			this.emit('join', { channel });
		}
		this.emit('roomState', {
			channel,
			emoteOnly: tags.emoteOnly,
			followersOnly: tags.followersOnly,
			unique: tags.unique,
			slow: tags.slow,
			subsOnly: tags.subsOnly,
			tags
		});
	}
	private handlePART({ channel: channelName }: irc.PART.IrcMessage) {
		const channel = this.getChannelByLogin(channelName) ?? this.getChannelPlaceholder(undefined, channelName);
		this.removeChannel(channel);
		this.emit('part', {
			channel
		});
	}
	private handleWHISPER({ tags, prefix, params }: irc.WHISPER.IrcMessage) {
		let text = params[1];
		const isAction = text.startsWith('/me ');
		if(isAction) {
			text = text.slice(4);
		}
		this.emit('whisper', {
			user: {
				id: tags.userId,
				login: prefix.nick,
				display: tags.displayName,
				color: tags.color,
				badges: tags.badges,
				isTurbo: tags.turbo,
				type: tags.userType
			},
			thread: {
				id: tags.threadId
			},
			message: {
				id: tags.messageId,
				text,
				emotes: tags.emotes,
				isAction
			}
		});
	}
	private async handleRECONNECT(ircMessage: IrcMessage) {
		if(!this.keepalive.cancelReconnect) {
			try {
				await this.reconnect('RECONNECT command received');
			} catch(err) {
				this.emit('error', err as Error);
			}
		}
	}
	private handle376(ircMessage: IrcMessage) {
		clearTimeout(this.authenticationTimeout);
		this.identity.name = ircMessage.params[0];
		this.connectedAt = Date.now();
		this.setState('connected');
		this.startKeepalive();
		this.emit('connect', { generation: this.generation, state: this.state, connectedAt: this.connectedAt });
		this.joinPendingChannels();
	}

	isConnected(): this is { socket: WebSocket & { readyState: typeof WebSocket.OPEN; }; } {
		return !!this.socket && this.socket.readyState === WebSocket.OPEN;
	}
	send(message: string) {
		if(!this.isConnected()) {
			throw new Error('Not connected');
		}
		this.socket.send(message);
	}
	sendIrc(opts: { channel?: FormatMessage['channel'] | Channel | Channel[]; } & Omit<FormatMessage, 'channel'>) {
		const result = format({
			...opts,
			channel: Array.isArray(opts.channel) ? opts.channel.map(n => n.toString()) : opts.channel?.toString()
		});
		if(!result) {
			throw new Error('Result message is empty');
		}
		this.send(result);
		return result;
	}
	async join(channelName: string | Channel) {
		this.setState('joining');
		const channel = typeof channelName === 'string' ? Channel.toIrc(channelName) : channelName.toString();
		const responder = this.waitForCommand<irc.JOIN.IrcMessage | irc.USERSTATE.IrcMessage>(
			this.didConnectAnonymously ? 'JOIN' : 'USERSTATE',
			m => m.prefix.nick ? m.prefix.nick === this.identity.name : true,
			{ channelHint: channel, timeoutMs: this.joinTimeoutMs }
		);
		this.sendIrc({ command: 'JOIN', channel });
		await responder;
	}
	async part(channelName: string | Channel) {
		const channel = typeof channelName === 'string' ? Channel.toIrc(channelName) : channelName.toString();
		const responder = this.waitForCommand<irc.PART.IrcMessage>(
			'PART',
			m => m.prefix.nick === this.identity.name,
			{ channelHint: channel }
		);
		this.sendIrc({ command: 'PART', channel });
		await responder;
	}
	async say(channelName: string | Channel, message: string, tags: Record<string, any> = {}) {
		if(message.length === 0) {
			throw new Error('Message cannot be empty');
		}
		else if(message.length > 500) {
			throw new Error('Message is too long (max 500 characters)');
		}
		const finalTags = {
			'client-nonce': this.generateClientNonce(),
			...tags
		};
		// Allow the user to specify the client-nonce
		const clientNonce = finalTags['client-nonce'];
		const responder = this.waitForCommand<irc.USERSTATE.IrcMessage>(
			'USERSTATE',
			m => m.tags.clientNonce === clientNonce,
			{ channelHint: Channel.toIrc(channelName) }
		);
		this.sendIrc({
			command: 'PRIVMSG',
			channel: channelName,
			params: [ message ],
			tags: finalTags
		});
		return await responder;
	}
	async reply(channelName: string | Channel, message: string, replyParentMsgId: string, tags: Record<string, any> = {}) {
		return this.say(channelName, message, {
			'reply-parent-msg-id': replyParentMsgId,
			...tags
		});
	}
	private generateClientNonce() {
		const nonce = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(16).slice(2);
		return `tmi.js-${nonce}`;
	}
	private ping() {
		if(this.keepalive.pingTimeout || !this.isConnected()) {
			return;
		}
		this.keepalive.lastPingSent = Date.now();
		this.sendIrc({ command: 'PING' });
		this.keepalive.pingTimeout = setTimeout(() => {
			this.requestReconnect('Ping timeout exceeded');
		}, this.keepalive.pingTimeoutSeconds * 1000);
	}
	private startKeepalive() {
		this.stopKeepalive();
		this.keepalive.pingInterval = setInterval(() => this.ping(), this.keepalive.pingIntervalSeconds * 1000);
		(this.keepalive.pingInterval as { unref?(): void; }).unref?.();
	}
	private stopKeepalive() {
		clearInterval(this.keepalive.pingInterval);
		clearTimeout(this.keepalive.pingTimeout);
		this.keepalive.pingInterval = undefined;
		this.keepalive.pingTimeout = undefined;
	}
	private async joinPendingChannels() {
		for(const channel of this.channelsPendingJoin) {
			try {
				await Promise.all([
					this.join(channel),
					new Promise(res => setTimeout(res, Math.max(1, this.pendingChannelJoinDelayMs)))
				]);
			} catch(err) {
				const newError = new Error('Failed to join channel', { cause: err });
				this.emit('error', newError);
			}
		}
		if(this.isConnected()) this.setState('ready');
	}
	private waitForCommand<Command extends IrcMessage>(
		command: Command['command'],
		filterCallback?: (ircMessage: Command) => boolean,
		opts?: {
			failOnDrop?: boolean;
			channelHint?: ChannelString;
			timeoutMs?: number;
		}
	) {
		return new Promise<IrcMessage>((resolve, reject) => {
			const generation = this.generation;
			const failOnDrop = opts?.failOnDrop ?? true;
			const adaptiveTimeout = this.smoothedRttMs === undefined
				? this.commandTimeoutDefaultMs
				: this.smoothedRttMs * 2 + this.commandTimeoutMarginMs;
			const timeoutMs = opts?.timeoutMs ?? Math.max(
				this.commandTimeoutMinMs,
				Math.min(this.commandTimeoutMaxMs, adaptiveTimeout),
			);
			const channelHint = opts?.channelHint;
			const commandListener = (ircMessage: IrcMessage) => {
				if(
					ircMessage.command === command &&
					(!channelHint || ircMessage.channel === channelHint) &&
					(!filterCallback || filterCallback(ircMessage as Command))
				) {
					stop();
					clearTimeout(timeout);
					resolve(ircMessage);
				}
			};
			const dropListener = (event: MessageDropped.Event) => {
				if(channelHint && event.channel.toString() !== channelHint) {
					return;
				}
				stop();
				reject(new Error(`Message dropped: ${event.reason}`, { cause: event }));
			};
			const stop = () => {
				this.off('ircMessage', commandListener);
				if(failOnDrop) {
					this.off('messageDropped', dropListener);
				}
				this.pendingWaitCancellations.delete(cancelOnClose);
			};
			const cancelOnClose = (error: ConnectionClosedError) => {
				if(error.generation !== generation) return;
				stop();
				clearTimeout(timeout);
				reject(error);
			};
			const timeout = setTimeout(() => {
				stop();
				const err = new CommandTimeoutError(command, channelHint, generation, timeoutMs);
				reject(err);
			}, timeoutMs);
			// Support unreferencing Node.js timeouts:
			if(typeof timeout !== 'number' && timeout) {
				(timeout as { unref?(): void; }).unref?.();
			}
			this.on('ircMessage', commandListener);
			this.pendingWaitCancellations.add(cancelOnClose);
			if(failOnDrop) {
				this.on('messageDropped', dropListener);
			}
		});
	}
}
