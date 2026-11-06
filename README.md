# bare-http2

HTTP/2 module for Bare runtime. Provides server and client sessions with multiplexed streams over a single TCP connection. Uses bare-http2-parser (nghttp2) for protocol handling, bare-tcp for transport, and bare-tls for encrypted connections.

## Not yet supported

These features are not implemented in the current version:

- Compatibility API (HTTP/1-like `req`/`res` handlers) - Use the `stream` event API directly
- Server push (`pushStream`) - Deprecated in all major browsers
- `respondWithFD` / `respondWithFile` - Node.js convenience methods
- ORIGIN and ALTSVC frames
- Custom/extension frames
- HTTP2Agent connection pooling

## Usage

### Server

```js
const http2 = require('bare-http2')

const server = http2.createServer()

server.on('stream', (stream, headers) => {
  stream.respond({ ':status': '200', 'content-type': 'text/plain' })
  stream.end('hello')
})

server.listen(8443)
```

### Client

```js
const http2 = require('bare-http2')

const session = http2.connect('http://localhost:8443')

session.on('connect', () => {
  const req = session.request(
    {
      ':method': 'GET',
      ':path': '/',
      ':scheme': 'http',
      ':authority': 'localhost'
    },
    { endStream: true }
  )

  req.on('response', (headers) => {
    console.log(headers[':status'])
  })

  req.on('data', (chunk) => {
    console.log(chunk.toString())
  })

  req.on('end', () => {
    session.close()
  })
})
```

### POST request with body

```js
const session = http2.connect('http://localhost:8443')

session.on('connect', () => {
  const req = session.request({
    ':method': 'POST',
    ':path': '/data',
    ':scheme': 'http',
    ':authority': 'localhost'
  })

  req.end('request body')

  req.on('response', (headers) => {
    req.resume()
    req.on('end', () => session.close())
  })
})
```

### TLS server

```js
const http2 = require('bare-http2')

const server = http2.createSecureServer({
  key: tlsKey,
  cert: tlsCert
})

server.on('stream', (stream, headers) => {
  stream.respond({ ':status': '200' })
  stream.end('secure hello')
})

server.listen(443)
```

## API

### `http2.createServer([opts][, onstream])`

Create an HTTP/2 server over plain TCP.

- `opts` - Optional server options
  - `opts.settings` - HTTP/2 settings to use for new sessions
- `onstream` - Optional listener for the `stream` event
- Returns `Http2Server`

### `http2.createSecureServer([opts][, onstream])`

Create an HTTP/2 server over TLS. Requires `bare-tls`.

- `opts` - TLS options (`key`, `cert`, etc.) plus optional `settings`
- `onstream` - Optional listener for the `stream` event
- Returns `Http2SecureServer`

### `http2.connect(authority[, opts][, onconnect])`

Connect to an HTTP/2 server as a client.

- `authority` - URL string (`http://host:port`) or `{ host, port }` object. Protocol `https:` triggers TLS.
- `opts` - Optional connection options
  - `opts.settings` - HTTP/2 settings
  - `opts.secure` - Force TLS when using object authority
- `onconnect` - Optional one-time `connect` event listener
- Returns `ClientHttp2Session`

### `http2.getDefaultSettings()`

Returns a copy of the default HTTP/2 settings object.

### `http2.getPackedSettings(settings)`

Serialize a settings object into the binary SETTINGS frame payload format (6 bytes per setting, big-endian). Returns a `Uint8Array`.

### `http2.getUnpackedSettings(buf)`

Deserialize a binary SETTINGS payload into a settings object. Throws `RangeError` if `buf.byteLength` is not a multiple of 6.

---

## Http2Server

Extends `bare-tcp.Server`. Accepts TCP connections and creates a `ServerHttp2Session` per connection.

### Events

- `stream(stream, headers, session)` - New HTTP/2 request stream
- `session(session)` - New session created
- `sessionError(err, session)` - Session error

---

## Http2SecureServer

Extends `bare-tcp.Server`. Wraps each TCP connection in TLS with ALPN `h2` before creating the session.

### Events

Same as `Http2Server` plus:

- `tlsClientError(err, socket)` - TLS handshake error

---

## Http2Session

Base session class. Extends `bare-events.EventEmitter`.

### `session.type`

`constants.SESSION_SERVER` or `constants.SESSION_CLIENT`.

### `session.socket`

The underlying TCP or TLS socket.

### `session.encrypted`

`true` if using TLS.

### `session.destroyed`

`true` if the session has been destroyed.

### `session.closed`

`true` if `close()` has been called.

### `session.state`

Snapshot of session state:

- `localWindowSize` - Connection-level local flow control window
- `remoteWindowSize` - Connection-level remote flow control window
- `localStreamCount` - Number of active streams
- `nextStreamId` - Next stream ID to be assigned

### `session.localSettings` / `session.remoteSettings`

Current local and remote HTTP/2 settings objects.

### `session.settings([settings][, cb])`

Send updated SETTINGS to the peer. `cb` is called when the ACK is received.

### `session.ping([payload], cb)`

Send a PING frame. `cb` is called when the PING ACK is received. Returns `true` if sent.

### `session.setTimeout(ms[, cb])`

Set an idle timeout. Emits `timeout` event after `ms` milliseconds of inactivity. Passing 0 disables the timeout.

### `session.setLocalWindowSize(streamId, windowSize)`

Set the local window size. Use `streamId` 0 for connection level.

### `session.ref()` / `session.unref()`

Forward to the underlying socket.

### `session.close([cb])`

Send GOAWAY with NO_ERROR and wait for streams to finish before destroying. `cb` is called on the `close` event.

### `session.destroy([err][, code])`

Send GOAWAY and immediately tear down. Destroys all streams and the socket.

### Events

- `connect(session, socket)` - Session connected (client only)
- `close` - Session destroyed
- `goaway(errorCode, lastStreamId)` - GOAWAY received
- `localSettings(settings)` - Local SETTINGS acknowledged
- `remoteSettings(settings)` - Remote SETTINGS received
- `timeout` - Idle timeout fired

---

## ClientHttp2Session

Extends `Http2Session`.

### `session.request(headers[, opts])`

Open a new HTTP/2 request stream.

- `headers` - Pseudo-headers (`:method`, `:path`, `:scheme`, `:authority`) and regular headers
- `opts.endStream` - Send END_STREAM with headers (no body)
- `opts.waitForTrailers` - Enable sending trailers
- Returns `ClientHttp2Stream`

---

## ServerHttp2Session

Extends `Http2Session`. Created automatically per connection.

### Events

- `stream(stream, headers)` - New request stream

---

## Http2Stream

Base stream class. Extends `bare-stream.Duplex`. The readable side receives DATA from the peer, the writable side sends DATA to the peer.

### `stream.id`

The HTTP/2 stream identifier.

### `stream.session`

The parent session.

### `stream.rstCode`

The RST_STREAM error code, or `-1` if not reset.

### `stream.sentHeaders` / `stream.receivedHeaders`

Headers sent and received on this stream.

### `stream.pending`

`true` if the stream ID has not been assigned yet.

### `stream.close([code])`

Send RST_STREAM with the given error code (defaults to NO_ERROR).

### `stream.sendTrailers(headers)`

Send trailing headers. Only valid if the stream was opened with `waitForTrailers: true`.

---

## ClientHttp2Stream

Extends `Http2Stream`.

### Events

- `response(headers)` - Response headers received from server

---

## ServerHttp2Stream

Extends `Http2Stream`.

### `stream.headersSent`

`true` if response headers have been sent.

### `stream.respond(headers[, opts])`

Send response headers. `headers` should include `:status`.

- `opts.endStream` - Close the writable side immediately (no body)
- `opts.waitForTrailers` - Enable sending trailers

### `stream.additionalHeaders(headers)`

Send informational headers (1xx).
