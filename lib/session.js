const EventEmitter = require('bare-events')
const { Session: ParserSession } = require('bare-http2-parser')
const constants = require('./constants')
const errors = require('./errors')
const { ClientHttp2Stream, ServerHttp2Stream } = require('./stream')

const ERROR_NAMES = {
  [constants.NO_ERROR]: 'NO_ERROR',
  [constants.PROTOCOL_ERROR]: 'PROTOCOL_ERROR',
  [constants.INTERNAL_ERROR]: 'INTERNAL_ERROR',
  [constants.FLOW_CONTROL_ERROR]: 'FLOW_CONTROL_ERROR',
  [constants.SETTINGS_TIMEOUT]: 'SETTINGS_TIMEOUT',
  [constants.STREAM_CLOSED]: 'STREAM_CLOSED',
  [constants.FRAME_SIZE_ERROR]: 'FRAME_SIZE_ERROR',
  [constants.REFUSED_STREAM]: 'REFUSED_STREAM',
  [constants.CANCEL]: 'CANCEL',
  [constants.COMPRESSION_ERROR]: 'COMPRESSION_ERROR',
  [constants.CONNECT_ERROR]: 'CONNECT_ERROR',
  [constants.ENHANCE_YOUR_CALM]: 'ENHANCE_YOUR_CALM',
  [constants.INADEQUATE_SECURITY]: 'INADEQUATE_SECURITY',
  [constants.HTTP_1_1_REQUIRED]: 'HTTP_1_1_REQUIRED'
}

class Http2Session extends EventEmitter {
  constructor(socket, isServer, opts) {
    super()

    opts = opts || {}

    this.socket = socket
    this.encrypted = !!(socket && socket.encrypted)
    this.destroyed = false
    this.closed = false

    this._isServer = isServer
    this._parser = new ParserSession(isServer, {
      onBeginHeaders: this._onBeginHeaders.bind(this),
      onHeader: this._onHeader.bind(this),
      onData: this._onData.bind(this),
      onStreamClose: this._onStreamClose.bind(this),
      onFrameRecv: this._onFrameRecv.bind(this),
      onFrameSend: this._onFrameSend.bind(this),
      onGoaway: this._onGoaway.bind(this)
    })
    this._streams = new Map()
    this._pendingHeaderStreamId = -1
    this._pendingHeaderCategory = -1
    this._pendingHeaders = {}
    this._goawayReceived = false
    this._goawaySent = false
    this._pendingPings = []
    this._flushing = false
    this._timeout = 0
    this._timer = null

    this._ondata = this._ondata.bind(this)
    this._onend = this._onend.bind(this)
    this._onerror = this._onerror.bind(this)
    this._onclose = this._onclose.bind(this)

    if (socket) {
      socket.on('data', this._ondata)
      socket.on('end', this._onend)
      socket.on('error', this._onerror)
      socket.on('close', this._onclose)
    }

    this._submitSettings(opts.settings || {})
    this._flush()
  }

  get type() {
    return this._isServer ? constants.SESSION_SERVER : constants.SESSION_CLIENT
  }

  /**
   * Session state snapshot. Provides current window sizes, stream count,
   * and next stream ID from the underlying nghttp2 session.
   *
   * @returns {{ localWindowSize: number, remoteWindowSize: number, localStreamCount: number, nextStreamId: number }}
   */
  get state() {
    if (!this._parser) return null

    return {
      localWindowSize: this._parser.getLocalWindowSize(0),
      remoteWindowSize: this._parser.getRemoteWindowSize(0),
      localStreamCount: this._streams.size,
      nextStreamId: this._parser.getNextStreamId()
    }
  }

  get localSettings() {
    const p = this._parser
    return {
      headerTableSize: p.getLocalSetting(constants.SETTINGS_HEADER_TABLE_SIZE),
      enablePush: !!p.getLocalSetting(constants.SETTINGS_ENABLE_PUSH),
      maxConcurrentStreams: p.getLocalSetting(constants.SETTINGS_MAX_CONCURRENT_STREAMS),
      initialWindowSize: p.getLocalSetting(constants.SETTINGS_INITIAL_WINDOW_SIZE),
      maxFrameSize: p.getLocalSetting(constants.SETTINGS_MAX_FRAME_SIZE),
      maxHeaderListSize: p.getLocalSetting(constants.SETTINGS_MAX_HEADER_LIST_SIZE)
    }
  }

  get remoteSettings() {
    const p = this._parser
    return {
      headerTableSize: p.getRemoteSetting(constants.SETTINGS_HEADER_TABLE_SIZE),
      enablePush: !!p.getRemoteSetting(constants.SETTINGS_ENABLE_PUSH),
      maxConcurrentStreams: p.getRemoteSetting(constants.SETTINGS_MAX_CONCURRENT_STREAMS),
      initialWindowSize: p.getRemoteSetting(constants.SETTINGS_INITIAL_WINDOW_SIZE),
      maxFrameSize: p.getRemoteSetting(constants.SETTINGS_MAX_FRAME_SIZE),
      maxHeaderListSize: p.getRemoteSetting(constants.SETTINGS_MAX_HEADER_LIST_SIZE)
    }
  }

  /**
   * Send updated SETTINGS to the peer.
   *
   * @param {object} [settings]
   * @param {function} [cb] - called when ACK is received
   */
  settings(settings, cb) {
    if (this.destroyed) return
    if (typeof settings === 'function') {
      cb = settings
      settings = {}
    }

    this._submitSettings(settings || {})
    this._flush()

    if (cb) this.once('localSettings', cb)
  }

  /**
   * Send PING frame.
   *
   * @param {Buffer} [payload] - 8-byte payload
   * @param {function} cb - called on PING ACK
   * @returns {boolean} true if sent
   */
  ping(payload, cb) {
    if (this.destroyed) return false
    if (typeof payload === 'function') {
      cb = payload
      payload = null
    }

    this._pendingPings.push(cb || noop)
    this._parser.submitPing(payload)
    this._flush()
    return true
  }

  /**
   * Send GOAWAY and wait for streams to finish.
   *
   * @param {function} [cb] - called when all streams are done
   */
  close(cb) {
    if (cb) this.once('close', cb)

    if (this.closed) return
    this.closed = true

    if (!this._goawaySent) {
      this._goawaySent = true
      this._parser.submitGoaway(0, constants.NO_ERROR)
      this._flush()
    }

    this._maybeDestroy()
  }

  _maybeDestroy() {
    if (!this.closed) return
    if (this._streams.size > 0) return

    if (this.socket && this.socket.writable) {
      this.socket.end(() => this.destroy())
    } else {
      this.destroy()
    }
  }

  /**
   * Send GOAWAY and immediately tear down.
   *
   * @param {Error} [err]
   * @param {number} [code] - HTTP/2 error code
   */
  destroy(err, code) {
    if (this.destroyed) return
    this.destroyed = true

    if (!this._goawaySent && this._parser) {
      this._goawaySent = true
      this._parser.terminate(code || constants.NO_ERROR)
      this._flush()
    }

    for (const stream of this._streams.values()) {
      stream.destroy(err)
    }
    this._streams.clear()

    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }

    if (this._parser) {
      this._parser.destroy()
      this._parser = null
    }

    if (this.socket) {
      this.socket.off('data', this._ondata)
      this.socket.off('end', this._onend)
      this.socket.off('error', this._onerror)
      this.socket.off('close', this._onclose)
      this.socket.destroy()
    }

    this.emit('close')
  }

  /**
   * @param {number} streamId - 0 for connection level
   * @param {number} windowSize
   */
  setLocalWindowSize(streamId, windowSize) {
    if (this.destroyed) return
    this._parser.setLocalWindowSize(streamId || 0, windowSize)
    this._flush()
  }

  /**
   * Set an idle timeout on the session. If no activity occurs within
   * the given number of milliseconds, the 'timeout' event is emitted.
   * The caller is responsible for closing the session in the handler.
   *
   * Passing 0 disables the timeout.
   *
   * @param {number} ms - Timeout in milliseconds
   * @param {function} [cb] - Optional one-time 'timeout' listener
   */
  setTimeout(ms, cb) {
    this._timeout = ms

    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }

    if (cb) this.once('timeout', cb)

    if (ms > 0) this._resetTimer()
  }

  _resetTimer() {
    if (this._timer) clearTimeout(this._timer)
    if (this._timeout <= 0) return

    this._timer = setTimeout(() => {
      this._timer = null
      this.emit('timeout')
    }, this._timeout)

    if (this._timer.unref) this._timer.unref()
  }

  ref() {
    if (this.socket) this.socket.ref()
  }

  unref() {
    if (this.socket) this.socket.unref()
  }

  _removeStream(id) {
    this._streams.delete(id)
    this._maybeDestroy()
  }

  _submitSettings(settings) {
    const mapped = {}

    for (const key of Object.keys(settings)) {
      const id = constants.SETTINGS_MAP[key]
      if (id !== undefined) {
        mapped[id] = typeof settings[key] === 'boolean' ? (settings[key] ? 1 : 0) : settings[key]
      }
    }

    this._parser.submitSettings(mapped)
  }

  _flush() {
    if (this._flushing) return
    if (!this._parser) return
    if (!this.socket) return

    this._flushing = true

    let chunk = this._parser.send()
    while (chunk) {
      const ok = this.socket.write(Buffer.from(chunk))

      if (!ok) {
        this.socket.once('drain', () => {
          this._flushing = false
          this._flush()
        })
        return
      }

      chunk = this._parser.send()
    }

    this._flushing = false
  }

  _ondata(data) {
    if (this.destroyed) return
    if (!this._parser) return

    this._resetTimer()
    this._parser.recv(data)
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

  _onBeginHeaders(streamId, category) {
    this._pendingHeaderStreamId = streamId
    this._pendingHeaderCategory = category
    this._pendingHeaders = {}
  }

  _onHeader(streamId, name, value) {
    if (streamId !== this._pendingHeaderStreamId) return

    const existing = this._pendingHeaders[name]

    if (existing === undefined) {
      this._pendingHeaders[name] = value
    } else if (name === 'set-cookie') {
      this._pendingHeaders[name] = Array.isArray(existing)
        ? existing.concat(value)
        : [existing, value]
    } else {
      this._pendingHeaders[name] = existing + ', ' + value
    }
  }

  _onData(streamId, data) {
    const stream = this._streams.get(streamId)
    if (!stream) return

    stream._pushData(data)
  }

  _onStreamClose(streamId, errorCode) {
    const stream = this._streams.get(streamId)
    if (!stream) return

    stream.rstCode = errorCode
    stream._pushEnd()

    const writableEnded = stream._writableState && stream._writableState.ended
    if (errorCode !== constants.NO_ERROR || !writableEnded) {
      stream.destroy(
        errorCode !== constants.NO_ERROR
          ? errors.STREAM_ERROR(ERROR_NAMES[errorCode] || String(errorCode))
          : undefined
      )
    }

    this._removeStream(streamId)
  }

  _onFrameRecv(type, streamId, flags) {
    if (type === constants.FRAME_SETTINGS) {
      if (flags & constants.FLAG_ACK) {
        this.emit('localSettings', this.localSettings)
      } else {
        this.emit('remoteSettings', this.remoteSettings)
      }
      return
    }

    if (type === constants.FRAME_PING && flags & constants.FLAG_ACK) {
      const cb = this._pendingPings.shift()
      if (cb) cb()
      return
    }

    if (type === constants.FRAME_HEADERS && streamId > 0) {
      this._onHeadersComplete(streamId, flags)
      return
    }

    if (type === constants.FRAME_DATA && streamId > 0) {
      if (flags & constants.FLAG_END_STREAM) {
        const stream = this._streams.get(streamId)
        if (stream) stream._pushEnd()
      }
    }
  }

  _onFrameSend() {}

  _onGoaway(lastStreamId, errorCode) {
    this._goawayReceived = true
    this.emit('goaway', errorCode, lastStreamId)
  }

  _onHeadersComplete(streamId, flags) {
    if (streamId !== this._pendingHeaderStreamId) return

    const category = this._pendingHeaderCategory
    const headers = this._pendingHeaders

    this._pendingHeaderStreamId = -1
    this._pendingHeaderCategory = -1
    this._pendingHeaders = {}

    const endStream = !!(flags & constants.FLAG_END_STREAM)

    this._handleHeaders(streamId, category, headers, endStream)
  }

  _handleHeaders() {
    throw errors.SESSION_ERROR('_handleHeaders not implemented')
  }
}

/**
 * Client-side session. Created via http2.connect().
 * Use session.request(headers) to open streams.
 */
class ClientHttp2Session extends Http2Session {
  constructor(socket, opts) {
    super(socket, false, opts)
  }

  /**
   * Open a new HTTP/2 request stream.
   *
   * @param {object} headers - Pseudo-headers (:method, :path, :scheme, :authority) + regular headers
   * @param {object} [opts]
   * @param {boolean} [opts.endStream=false] - Send END_STREAM with headers (no body)
   * @param {boolean} [opts.waitForTrailers=false]
   * @returns {ClientHttp2Stream}
   */
  request(headers, opts) {
    if (this.destroyed) throw errors.SESSION_CLOSED()
    if (this._goawayReceived) throw errors.GOAWAY()

    headers = headers || {}

    if (!headers[':method']) headers[':method'] = 'GET'
    if (!headers[':path']) headers[':path'] = '/'
    if (!headers[':scheme']) headers[':scheme'] = this.encrypted ? 'https' : 'http'

    const endStream = opts && opts.endStream
    const hasBody = !endStream

    const streamId = this._parser.submitRequest(headers, hasBody)
    if (streamId < 0) throw errors.SESSION_ERROR('Failed to create stream')

    const stream = new ClientHttp2Stream(this, streamId)
    stream.sentHeaders = headers
    this._streams.set(streamId, stream)

    this._flush()

    if (endStream) {
      stream.end()
    }

    return stream
  }

  _handleHeaders(streamId, category, headers, endStream) {
    const stream = this._streams.get(streamId)
    if (!stream) return

    if (category === constants.HCAT_RESPONSE) {
      stream._onResponse(headers)
      stream.endAfterHeaders = endStream
      if (endStream) stream._pushEnd()
    } else if (category === constants.HCAT_HEADERS) {
      stream.receivedTrailers = headers
      stream.emit('trailers', headers)
    }
  }
}

/**
 * Server-side session. Created automatically when a client connects
 * to an Http2Server. Emits 'stream' for each incoming request.
 */
class ServerHttp2Session extends Http2Session {
  constructor(socket, opts) {
    super(socket, true, opts)
  }

  _handleHeaders(streamId, category, headers, endStream) {
    if (category === constants.HCAT_REQUEST) {
      const stream = new ServerHttp2Stream(this, streamId)
      stream.receivedHeaders = headers
      stream.endAfterHeaders = endStream
      this._streams.set(streamId, stream)

      if (endStream) stream._pushEnd()

      this.emit('stream', stream, headers)
    } else if (category === constants.HCAT_HEADERS) {
      const stream = this._streams.get(streamId)
      if (!stream) return

      stream.receivedTrailers = headers
      stream.emit('trailers', headers)
    }
  }
}

module.exports = { Http2Session, ClientHttp2Session, ServerHttp2Session }

function noop() {}
