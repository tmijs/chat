# @tmi.js/chat

Connect to Twitch IRC chat.

# Install

```bash
npm i @tmi.js/chat
```

# Usage

```ts
import tmi from '@tmi.js/chat';

const client = new tmi.Client({ channels: [ CHANNEL_NAME ], token: AUTH_TOKEN });

client.connect();

client.on('message', e => {
	const { channel, user, message } = e;
	console.log(`[${channel.login}] ${user.login}: ${message.text}`);
});
```

## Connection reliability

The client starts an IRC-level keepalive after authentication and automatically reconnects when a PONG or setup deadline is missed. Recovery uses capped exponential backoff with jitter.

Observe `stateChange` for lifecycle transitions and use `connectionStatus` for a read-only snapshot of generation, activity timestamps, ping/PONG data, latency, and reconnect attempts.

```ts
client.on('stateChange', ({ previous, current, generation }) => {
	console.info({ previous, current, generation });
});

await client.reconnect('manual health recovery'); // authenticated
await client.waitUntilReady();                    // channels restored
```

Connection phase, keepalive, acknowledgement, and backoff defaults can be overridden through `ClientOptions`. Failures use the exported `AuthenticationError`, `ConnectionClosedError`, `CommandTimeoutError`, and `ProtocolError` classes.

Never log tokens or raw `PASS` commands. Lifecycle payloads and `connectionStatus` contain diagnostic metadata without credentials.
