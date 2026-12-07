import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';

import { AuthenticationError, Client, CommandTimeoutError, ConnectionClosedError, ProtocolError } from '../dist/tmi.node.mjs';

class FakeWebSocket {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSING = 2;
	static readonly CLOSED = 3;
	static instances: FakeWebSocket[] = [];

	readyState = FakeWebSocket.OPEN;
	onclose: ((event: CloseEvent) => void) | null = null;
	onerror: ((event: Event) => void) | null = null;
	onmessage: ((event: MessageEvent<string>) => void) | null = null;
	onopen: ((event: Event) => void) | null = null;
	sent: string[] = [];
	readonly url: string;

	constructor(url: string) {
		this.url = url;
		FakeWebSocket.instances.push(this);
	}

	close() {
		this.readyState = FakeWebSocket.CLOSED;
	}

	send(message: string) {
		this.sent.push(message);
	}

	emitClose(reason = '', code = 1006) {
		this.readyState = FakeWebSocket.CLOSED;
		this.onclose?.({ reason, code } as CloseEvent);
	}

	emitMessage(data: string) {
		this.onmessage?.({ data } as MessageEvent<string>);
	}

	emitOpen() {
		this.readyState = FakeWebSocket.OPEN;
		this.onopen?.({} as Event);
	}
}

const originalWebSocket = globalThis.WebSocket;

beforeEach(() => {
	FakeWebSocket.instances = [];
	globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
	globalThis.WebSocket = originalWebSocket;
});

function createFastClient() {
	const client = new Client();
	client.keepalive.reconnectAttempts = -100;
	return client;
}

async function authenticateNextSocket(index: number) {
	while(!FakeWebSocket.instances[index]) await new Promise(resolve => setTimeout(resolve, 0));
	FakeWebSocket.instances[index].emitMessage(':tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');
}

test('concurrent reconnect requests share one operation', async () => {
	const client = createFastClient();
	client.connect();
	const reconnectEvents: unknown[] = [];
	client.on('reconnecting', event => reconnectEvents.push(event));

	const first = client.reconnect('first request');
	const second = client.reconnect('second request');

	assert.strictEqual(second, first);
	await Promise.all([first, authenticateNextSocket(1)]);
	assert.equal(reconnectEvents.length, 1);
	assert.equal(FakeWebSocket.instances.length, 2);
});

test('close cancels a pending reconnect', async () => {
	const client = new Client();
	client.connect();
	const reconnect = client.reconnect('network failure');

	client.close();

	await assert.rejects(reconnect, /Reconnect cancelled/);
	assert.equal(FakeWebSocket.instances.length, 1);
});

test('close from a reconnecting listener cancels the reconnect', async () => {
	const client = new Client();
	client.connect();
	client.on('reconnecting', () => client.close());

	await assert.rejects(client.reconnect('network failure'), /Reconnect cancelled/);
	assert.equal(FakeWebSocket.instances.length, 1);
});

test('a stale socket close event does not reconnect the replacement socket', async () => {
	const client = createFastClient();
	client.connect();
	const staleSocket = FakeWebSocket.instances[0];

	await Promise.all([client.reconnect('replace socket'), authenticateNextSocket(1)]);
	assert.equal(FakeWebSocket.instances.length, 2);

	staleSocket.emitClose('late close');
	await new Promise(resolve => setTimeout(resolve, 5));

	assert.equal(FakeWebSocket.instances.length, 2);
});

test('ping timeout reconnect errors are emitted instead of becoming unhandled rejections', async () => {
	const client = createFastClient();
	client.connect();
	client.keepalive.pingTimeoutSeconds = 0;
	const errors: Error[] = [];
	client.on('error', error => errors.push(error));

	(client as unknown as { ping(): void }).ping();
	await new Promise(resolve => setTimeout(resolve, 0));
	client.close();
	await new Promise(resolve => setTimeout(resolve, 0));

	assert.equal(errors.length, 1);
	assert.match(errors[0].message, /Reconnect cancelled/);
});

test('authenticated connections start one keepalive and PONG clears its timeout', async () => {
	const client = new Client({ pingIntervalMs: 5, pingTimeoutMs: 20 });
	client.connect();
	const socket = FakeWebSocket.instances[0];
	socket.emitMessage(':tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');

	await new Promise(resolve => setTimeout(resolve, 8));
	assert.equal(socket.sent.filter(message => message.startsWith('PING')).length, 1);
	socket.emitMessage(':tmi.twitch.tv PONG tmi.twitch.tv\r\n');
	assert.equal(client.keepalive.pingTimeout, undefined);
	client.close();
});

test('missing keepalive PONG requests reconnect and close stops keepalive', async () => {
	const client = new Client({ pingIntervalMs: 1, pingTimeoutMs: 1 });
	client.keepalive.reconnectAttempts = -100;
	client.on('error', () => {});
	client.connect();
	const socket = FakeWebSocket.instances[0];
	const reconnects: unknown[] = [];
	client.on('reconnecting', event => reconnects.push(event));
	socket.emitMessage(':tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');

	await new Promise(resolve => setTimeout(resolve, 10));
	assert.equal(reconnects.length, 1);
	client.close();
	assert.equal(client.keepalive.pingInterval, undefined);
	assert.equal(client.keepalive.pingTimeout, undefined);
});

test('connection lifecycle reports bounded authentication states', async () => {
	const client = new Client({ authenticationTimeoutMs: 50 });
	const states: string[] = [];
	client.on('stateChange', event => states.push(event.current));
	client.connect();
	const socket = FakeWebSocket.instances[0];
	socket.emitOpen();
	await new Promise(resolve => setTimeout(resolve, 0));
	socket.emitMessage(':tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');
	await new Promise(resolve => setTimeout(resolve, 0));

	assert.deepEqual(states.slice(0, 4), ['connecting', 'authenticating', 'connected', 'ready']);
	client.close();
	assert.equal(client.state, 'closing');
});

test('authentication deadline enters reconnect recovery', async () => {
	const client = createFastClient();
	(client as unknown as { authenticationTimeoutMs: number }).authenticationTimeoutMs = 1;
	const states: string[] = [];
	client.on('error', () => {});
	client.on('stateChange', event => states.push(event.current));
	client.connect();
	FakeWebSocket.instances[0].emitOpen();
	await new Promise(resolve => setTimeout(resolve, 10));

	assert.ok(states.includes('reconnecting'));
	client.close();
	await new Promise(resolve => setTimeout(resolve, 0));
});

test('pending command waits reject immediately when their connection closes', async () => {
	const client = new Client();
	client.on('error', () => {});
	client.connect();
	const socket = FakeWebSocket.instances[0];
	const pendingSend = client.say('#channel', 'hello');

	socket.emitClose('network lost', 1006);
	await assert.rejects(pendingSend, error => {
		assert.ok(error instanceof ConnectionClosedError);
		assert.equal(error.code, 1006);
		assert.equal(error.reason, 'network lost');
		return true;
	});
	client.close();
});

test('late token resolution from a stale socket cannot authenticate its replacement', async () => {
	let resolveToken!: (token: string) => void;
	const token = new Promise<string>(resolve => { resolveToken = resolve; });
	const client = new Client({ token: () => token });
	client.keepalive.reconnectAttempts = -100;
	client.on('error', () => {});
	client.connect();
	const staleSocket = FakeWebSocket.instances[0];
	staleSocket.emitOpen();

	const reconnect = client.reconnect('replace while token is pending');
	await authenticateNextSocket(1);
	await reconnect;
	const replacement = FakeWebSocket.instances[1];
	resolveToken('secret');
	await new Promise(resolve => setTimeout(resolve, 0));

	assert.deepEqual(replacement.sent, []);
	client.close();
});

test('invalid credentials emit AuthenticationError without automatic reconnect', async () => {
	const client = new Client();
	const errors: Error[] = [];
	const reconnects: unknown[] = [];
	client.on('error', error => errors.push(error));
	client.on('reconnecting', event => reconnects.push(event));
	client.connect();
	const socket = FakeWebSocket.instances[0];
	socket.emitMessage(':tmi.twitch.tv NOTICE * :Login authentication failed\r\n');
	socket.emitClose('authentication failed', 1000);

	assert.equal(errors.length, 1);
	assert.ok(errors[0] instanceof AuthenticationError);
	assert.equal((errors[0] as AuthenticationError).transient, false);
	assert.equal(reconnects.length, 0);
});

test('token provider failures emit transient AuthenticationError and recover', async () => {
	const client = new Client({ token: async () => { throw new Error('provider unavailable'); } });
	client.keepalive.reconnectAttempts = -100;
	const errors: Error[] = [];
	client.on('error', error => errors.push(error));
	client.connect();
	FakeWebSocket.instances[0].emitOpen();
	await new Promise(resolve => setTimeout(resolve, 10));

	assert.ok(errors[0] instanceof AuthenticationError);
	assert.equal((errors[0] as AuthenticationError).transient, true);
	client.close();
});

test('reconnect resolves only after IRC authentication and readiness can be awaited', async () => {
	const client = createFastClient();
	client.connect();
	let settled = false;
	const reconnect = client.reconnect('test semantics').then(() => { settled = true; });
	while(!FakeWebSocket.instances[1]) await new Promise(resolve => setTimeout(resolve, 0));
	assert.equal(settled, false);
	FakeWebSocket.instances[1].emitMessage(':tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');
	await reconnect;
	assert.equal(settled, true);
	await client.waitUntilReady();
	client.close();
});

test('reconnect backoff applies equal jitter and remains cancellable', async () => {
	const client = new Client({ random: () => 0 });
	client.connect();
	let waitTime = 0;
	client.on('reconnecting', event => {
		waitTime = event.waitTime;
		client.close();
	});

	await assert.rejects(client.reconnect('jitter test'), /Reconnect cancelled/);
	assert.equal(waitTime, 500);
});

test('reconnect attempts reset only after stable readiness', async () => {
	const client = new Client({ reconnectStableResetMs: 1 });
	client.keepalive.reconnectAttempts = 4;
	client.connect();
	FakeWebSocket.instances[0].emitMessage(':tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');
	assert.equal(client.keepalive.reconnectAttempts, 4);
	await new Promise(resolve => setTimeout(resolve, 5));
	assert.equal(client.keepalive.reconnectAttempts, 0);
	client.close();
});

test('command acknowledgement timeout is typed and uses configured bounds', async () => {
	const client = new Client({
		commandTimeoutDefaultMs: 2,
		commandTimeoutMinMs: 1,
		commandTimeoutMaxMs: 10,
	});
	client.connect();
	await assert.rejects(client.say('#channel', 'hello'), error => {
		assert.ok(error instanceof CommandTimeoutError);
		assert.equal(error.command, 'USERSTATE');
		assert.equal(error.channel, '#channel');
		assert.equal(error.timeoutMs, 2);
		return true;
	});
	client.close();
});

test('protocol handler failures are contained per line', () => {
	const client = new Client();
	const errors: Error[] = [];
	client.on('error', error => errors.push(error));
	client.connect();
	const socket = FakeWebSocket.instances[0];
	socket.emitMessage(':tmi.twitch.tv PONG tmi.twitch.tv\r\n:tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');

	assert.equal(errors.length, 1);
	assert.ok(errors[0] instanceof ProtocolError);
	assert.equal(client.state, 'ready');
	client.close();
});

test('half-open connection recovers to ready with diagnostic generation change', async () => {
	const client = new Client({ pingIntervalMs: 1, pingTimeoutMs: 1 });
	client.keepalive.reconnectAttempts = -100;
	client.on('error', () => {});
	client.connect();
	FakeWebSocket.instances[0].emitMessage(':tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');
	const initialGeneration = client.connectionStatus.generation;

	while(!FakeWebSocket.instances[1]) await new Promise(resolve => setTimeout(resolve, 1));
	FakeWebSocket.instances[1].emitMessage(':tmi.twitch.tv 376 justinfan :End of /MOTD command.\r\n');
	await client.waitUntilReady();

	assert.equal(client.connectionStatus.state, 'ready');
	assert.ok(client.connectionStatus.generation > initialGeneration);
	assert.ok(client.connectionStatus.connectedAt);
	client.close();
});

test('reconnect keeps retrying while replacement sockets fail', async () => {
	const client = createFastClient();
	client.on('error', () => {});
	client.connect();
	const reconnect = client.reconnect('outage');
	for(let index = 1; index <= 3; index++) {
		while(!FakeWebSocket.instances[index]) await new Promise(resolve => setTimeout(resolve, 0));
		FakeWebSocket.instances[index].emitClose();
	}
	await authenticateNextSocket(4);
	await reconnect;

	assert.equal(client.state, 'ready');
	client.close();
});

test('reconnect retries when a replacement socket misses a deadline', async () => {
	const client = new Client({ socketOpenTimeoutMs: 5, reconnectBaseDelayMs: 1 });
	client.on('error', () => {});
	client.connect();
	FakeWebSocket.instances[0].readyState = FakeWebSocket.CONNECTING;
	const reconnect = client.reconnect('outage');
	while(!FakeWebSocket.instances[1]) await new Promise(resolve => setTimeout(resolve, 0));
	FakeWebSocket.instances[1].readyState = FakeWebSocket.CONNECTING;
	await authenticateNextSocket(2);
	await reconnect;

	assert.equal(client.state, 'ready');
	client.close();
});

test('reconnect rejects when the replacement connection has its credentials refused', async () => {
	const client = createFastClient();
	const errors: Error[] = [];
	client.on('error', error => errors.push(error));
	client.connect();
	const reconnect = client.reconnect('expired token');
	while(!FakeWebSocket.instances[1]) await new Promise(resolve => setTimeout(resolve, 0));
	FakeWebSocket.instances[1].emitMessage(':tmi.twitch.tv NOTICE * :Login authentication failed\r\n');

	await assert.rejects(reconnect, AuthenticationError);
	assert.equal(errors.length, 1);
	assert.equal(client.keepalive.cancelReconnect, undefined);
});
