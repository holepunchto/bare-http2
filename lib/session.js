const EventEmitter = require('bare-events')
const { isFinished, isWritable } = require('bare-stream')
const NGHTTP2Session = require('./nghttp2')
const constants = require('./constants')
const errors = require('./errors')
const { toEntries, fromEntries } = require('./settings')
const { ClientHttp2Stream, ServerHttp2Stream } = require('./stream')

const { HCAT_REQUEST, HCAT_HEADERS } = NGHTTP2Session

// Returned by a flush that stopped because the socket asked for no more.
const FLUSH_BLOCKED = 1

// Returned by a flush after which nghttp2 has nothing left to read or write, as
// after a GOAWAY with no streams left, so the session is over.
const FLUSH_DONE = 2

const SETTINGS_IDS = Object.values(constants.SETTINGS_MAP)

class Http2Session extends EventEmitter {
  constructor(socket, isServer, opts = {}) {
    super()

    const { settings = {} } = opts

    this.socket = socket
    this.encrypted = socket.encrypted === true
    this.destroyed = false
    this.closed = false

    this._isServer = isServer
    this._streams = new Map()
    this._pings = []
    this._goawayReceived = false

    // nghttp2 must not be re-entered while it is receiving or flushing, so a
    // flush asked for in the meantime is left to the one that follows, and a
    // destroy only takes nghttp2 down once it has returned.
    this._receiving = false
    this._flushing = false
    this._closeCode = constants.NO_ERROR

    // Whether the socket has asked for no more writes until it drains.
    this._blocked = false

    this._timer = null

    this._nghttp2 = new NGHTTP2Session(isServer, {
      onheaders: this._onheaders.bind(this),
      ondata: this._onstreamdata.bind(this),
      onstreamend: this._onstreamend.bind(this),
      onstreamclose: this._onstreamclose.bind(this),
      onstreamdrain: this._onstreamdrain.bind(this),
      onwanttrailers: this._onwanttrailers.bind(this),
      onsettings: this._onsettings.bind(this),
      onping: this._onping.bind(this),
      ongoaway: this._ongoaway.bind(this),
      onsend: this._onsend.bind(this)
    })

    socket
      .on('data', this._ondata.bind(this))
      .on('end', this._onend.bind(this))
      .on('error', this._onerror.bind(this))
      .on('close', this._onclose.bind(this))
      .on('drain', this._ondrain.bind(this))

    this._nghttp2.submitSettings(toEntries(settings))
    this._flush()
  }

  get type() {
    return this._isServer ? constants.SESSION_SERVER : constants.SESSION_CLIENT
  }

  get state() {
    if (this._nghttp2 === null) return null

    return {
      localWindowSize: this._nghttp2.getLocalWindowSize(),
      remoteWindowSize: this._nghttp2.getRemoteWindowSize(),
      localStreamCount: this._streams.size,
      nextStreamId: this._nghttp2.getNextStreamId()
    }
  }

  get localSettings() {
    return fromEntries(SETTINGS_IDS.map((id) => [id, this._nghttp2.getLocalSetting(id)]))
  }

  get remoteSettings() {
    return fromEntries(SETTINGS_IDS.map((id) => [id, this._nghttp2.getRemoteSetting(id)]))
  }

  settings(settings, cb) {
    if (this.destroyed) return

    if (typeof settings === 'function') {
      cb = settings
      settings = {}
    }

    this._nghttp2.submitSettings(toEntries(settings || {}))
    this._flush()

    if (cb) this.once('localSettings', cb)
  }

  ping(payload, cb) {
    if (this.destroyed) return false

    if (typeof payload === 'function') {
      cb = payload
      payload = null
    }

    payload = payload || Buffer.alloc(8)

    this._nghttp2.submitPing(payload)

    this._pings.push({ cb: cb || noop, sent: Date.now() })
    this._flush()

    return true
  }

  close(cb) {
    if (cb) this.once('close', cb)

    if (this.closed) return
    this.closed = true

    this._nghttp2.submitGoaway(constants.NO_ERROR)
    this._flush()
  }

  destroy(err = null, code = err ? constants.INTERNAL_ERROR : constants.NO_ERROR) {
    if (this.destroyed) return
    this.destroyed = true
    this.closed = true

    for (const stream of this._streams.values()) stream.destroy(err)
    this._streams.clear()

    for (const ping of this._pings) ping.cb(errors.SESSION_CLOSED())
    this._pings = []

    this._clearTimer()

    this._closeCode = code

    if (this._receiving === false && this._flushing === false) this._teardown()

    queueMicrotask(() => {
      if (err) this.emit('error', err)
      this.emit('close')
    })
  }

  setLocalWindowSize(streamId, windowSize) {
    if (this.destroyed) return

    this._nghttp2.setLocalWindowSize(streamId || 0, windowSize)
    this._flush()
  }

  setTimeout(ms, cb) {
    if (cb) this.once('timeout', cb)

    this._clearTimer()

    if (!(ms > 0)) return

    // Like the timeouts of sockets in Node.js, it restarts with each activity
    // and does not keep the process alive.
    this._timer = setTimeout(() => this.emit('timeout'), ms)
    this._timer.unref()
  }

  ref() {
    this.socket.ref()
  }

  unref() {
    this.socket.unref()
  }

  _clearTimer() {
    if (this._timer === null) return

    clearTimeout(this._timer)

    this._timer = null
  }

  _consume(streamId, size) {
    if (this._nghttp2 === null) return

    this._nghttp2.consume(streamId, size)
    this._flush()
  }

  _flush() {
    if (this._nghttp2 === null || this._receiving || this._flushing || this._blocked) return

    this._flushing = true

    let status

    try {
      status = this._nghttp2.flush()
    } catch (err) {
      this._fail(err)
    }

    this._flushing = false

    if (this.destroyed) return this._teardown()

    if (status === FLUSH_BLOCKED) this._blocked = true
    else if (status === FLUSH_DONE) this.destroy()
    else if (status < 0) this.destroy(errors.SESSION_ERROR(NGHTTP2Session.strerror(status)))
  }

  // An exception thrown by a listener while nghttp2 was calling into JavaScript
  // leaves nghttp2 unable to go on, so the session is taken down before the
  // exception is passed on.
  _fail(err) {
    this._receiving = false
    this._flushing = false

    this.destroy()

    throw err
  }

  _teardown() {
    const nghttp2 = this._nghttp2
    if (nghttp2 === null) return

    // Tell the peer, unless nghttp2 is already done with the connection.
    if (nghttp2.wantRead || nghttp2.wantWrite) {
      nghttp2.terminate(this._closeCode)
      nghttp2.flush()
    }

    this._nghttp2 = null

    nghttp2.destroy()

    destroySoon(this.socket)
  }

  _ondata(data) {
    if (this.destroyed) return

    if (this._timer !== null) this._timer.refresh()

    this._receiving = true

    let status

    try {
      status = this._nghttp2.recv(data)
    } catch (err) {
      this._fail(err)
    }

    this._receiving = false

    if (this.destroyed) return this._teardown()

    if (status < 0) {
      return this.destroy(
        errors.PROTOCOL_ERROR(NGHTTP2Session.strerror(status)),
        constants.PROTOCOL_ERROR
      )
    }

    this._flush()
  }

  _onend() {
    this.destroy()
  }

  _onerror(err) {
    this.destroy(err)
  }

  _onclose() {
    this.destroy()
  }

  _ondrain() {
    if (this._blocked === false) return

    this._blocked = false
    this._flush()
  }

  _onsend(data) {
    if (isWritable(this.socket) === false) return false

    return this.socket.write(Buffer.from(data))
  }

  _onheaders(streamId, category, fields, endStream) {
    const stream = this._streams.get(streamId)
    const headers = toHeaders(fields)

    // A final response may follow informational ones, and nghttp2 files it with
    // the trailers, so headers are only trailers once the first have arrived.
    if (category === HCAT_HEADERS && stream !== undefined && stream.receivedHeaders !== null) {
      stream.receivedTrailers = headers
      stream.emit('trailers', headers)
    } else {
      this._handleHeaders(streamId, stream, category, headers, endStream)
    }
  }

  _onstreamdata(streamId, buffer, offset, length) {
    const stream = this._streams.get(streamId)

    // Data for a stream that is gone still counts against the connection, and
    // the window it took up has to be given back for the peer to go on.
    if (stream === undefined) return this._consume(streamId, length)

    stream._pushData(Buffer.from(buffer, offset, length))
  }

  _onstreamend(streamId) {
    const stream = this._streams.get(streamId)
    if (stream === undefined) return

    stream._pushEnd()
  }

  _onstreamclose(streamId, code) {
    const stream = this._streams.get(streamId)
    if (stream === undefined) return

    this._streams.delete(streamId)

    stream._onclose(code)
  }

  _onstreamdrain(streamId) {
    const stream = this._streams.get(streamId)
    if (stream === undefined) return

    stream._ondrain()
  }

  _onwanttrailers(streamId) {
    const stream = this._streams.get(streamId)
    if (stream === undefined) return

    stream.emit('wantTrailers')
  }

  _onsettings(ack) {
    const event = ack ? 'localSettings' : 'remoteSettings'

    if (this.listenerCount(event) > 0) this.emit(event, this[event])
  }

  _onping(payload) {
    const ping = this._pings.shift()
    if (ping === undefined) return

    ping.cb(
      null,
      Date.now() - ping.sent,
      Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
    )
  }

  _ongoaway(code, lastStreamId, data) {
    this._goawayReceived = true

    this.emit(
      'goaway',
      code,
      lastStreamId,
      Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    )

    if (code !== constants.NO_ERROR) {
      this.destroy(
        errors.GOAWAY(`Session closed by peer with ${NGHTTP2Session.errorName(code)}`),
        constants.NO_ERROR
      )
    }
  }

  _handleHeaders() {
    throw errors.SESSION_ERROR('_handleHeaders not implemented')
  }
}

class ClientHttp2Session extends Http2Session {
  constructor(socket, opts = {}) {
    const { authority = null, settings = {} } = opts

    // Server push is not supported, so the peer is told not to use it.
    super(socket, false, { ...opts, settings: { enablePush: false, ...settings } })

    this._authority = authority
  }

  request(headers = {}, opts = {}) {
    if (this.closed) throw errors.SESSION_CLOSED()
    if (this._goawayReceived) throw errors.GOAWAY()

    const { endStream = false, waitForTrailers = false } = opts

    headers = {
      ':method': 'GET',
      ':path': '/',
      ':scheme': this.encrypted ? 'https' : 'http',
      ':authority': this._authority === null ? undefined : this._authority,
      ...headers
    }

    const streamId = this._nghttp2.submitRequest(headers, !endStream, waitForTrailers)

    const stream = new ClientHttp2Stream(this, streamId)
    stream.sentHeaders = headers
    this._streams.set(streamId, stream)

    this._flush()

    if (endStream) stream.end()

    return stream
  }

  _handleHeaders(streamId, stream, category, headers, endStream) {
    if (stream === undefined) return

    const status = headers[':status']

    if (status >= 100 && status < 200) return stream.emit('headers', headers)

    stream.receivedHeaders = headers
    stream.endAfterHeaders = endStream
    stream.emit('response', headers)
  }
}

class ServerHttp2Session extends Http2Session {
  constructor(socket, opts) {
    super(socket, true, opts)
  }

  _handleHeaders(streamId, stream, category, headers, endStream) {
    if (category !== HCAT_REQUEST) return

    stream = new ServerHttp2Stream(this, streamId)
    stream.receivedHeaders = headers
    stream.endAfterHeaders = endStream
    this._streams.set(streamId, stream)

    this.emit('stream', stream, headers)
  }
}

module.exports = { Http2Session, ClientHttp2Session, ServerHttp2Session }

// Received fields come as a flat list of names and values. Repeated fields are
// joined as RFC 9110 allows, except for `cookie`, which RFC 9113 says to join
// with a semicolon, and `set-cookie`, which cannot be joined at all.
function toHeaders(fields) {
  const headers = Object.create(null)

  for (let i = 0; i < fields.length; i += 2) {
    const name = fields[i]
    const value = fields[i + 1]
    const existing = headers[name]

    if (name === ':status') headers[name] = Number(value)
    else if (name === 'set-cookie') {
      if (existing === undefined) headers[name] = [value]
      else existing.push(value)
    } else if (existing === undefined) headers[name] = value
    else headers[name] = existing + (name === 'cookie' ? '; ' : ', ') + value
  }

  return headers
}

// Closes the write side and then takes the socket down once the last of it has
// gone out, which is what lets a GOAWAY reach the peer.
function destroySoon(socket) {
  if (socket.destroying) return

  if (isWritable(socket)) socket.end()

  if (isFinished(socket)) socket.destroy()
  else socket.once('finish', () => socket.destroy())
}

function noop() {}
