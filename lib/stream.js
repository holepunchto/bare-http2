const { Duplex, isFinished, isFinishing } = require('bare-stream')
const NGHTTP2Session = require('./nghttp2')
const constants = require('./constants')
const errors = require('./errors')

class Http2Stream extends Duplex {
  constructor(session, id) {
    super()

    this.session = session
    this.id = id
    this.rstCode = -1
    this.sentHeaders = null
    this.receivedHeaders = null
    this.sentTrailers = null
    this.receivedTrailers = null
    this.endAfterHeaders = false

    this._ended = false

    // Whether nghttp2 has closed the stream, after which nothing more can be
    // sent on it.
    this._closed = false

    // The callback of the write in progress, which is called once nghttp2 has
    // taken all of the chunk, and so only as fast as the peer lets data through.
    this._pendingWrite = null

    // Received data that has not been acknowledged to the peer, because it was
    // pushed past the high water mark and has not been read since.
    this._unconsumed = 0
  }

  get pending() {
    return this.id === -1
  }

  get closed() {
    return this.destroyed
  }

  close(code = constants.NO_ERROR) {
    if (this.destroyed || this.session.destroyed) return

    this.rstCode = code
    this.session._nghttp2.submitRstStream(this.id, code)
    this.session._flush()
  }

  sendTrailers(headers) {
    if (this.destroyed || this.session.destroyed) return

    this.session._nghttp2.submitTrailers(this.id, headers)

    this.sentTrailers = headers
    this.session._flush()
  }

  _pushData(data) {
    if (this.destroying) return this.session._consume(this.id, data.byteLength)

    if (this.push(data)) this.session._consume(this.id, data.byteLength)
    else this._unconsumed += data.byteLength
  }

  _pushEnd() {
    if (this._ended) return
    this._ended = true
    this.push(null)
  }

  _onclose(code) {
    this._closed = true
    this.rstCode = code

    this._pushEnd()

    if (code !== constants.NO_ERROR) {
      this.destroy(errors.STREAM_ERROR(`Stream closed with ${NGHTTP2Session.errorName(code)}`))
    } else if (isFinishing(this) === false && isFinished(this) === false) {
      this.destroy()
    }
  }

  _ondrain() {
    const cb = this._pendingWrite
    this._pendingWrite = null

    if (cb !== null) cb(null)
  }

  _ensureHeaders() {}

  _read() {
    if (this._unconsumed === 0) return

    const size = this._unconsumed
    this._unconsumed = 0

    this.session._consume(this.id, size)
  }

  _write(chunk, encoding, cb) {
    if (this._closed) return cb(errors.STREAM_CLOSED())
    if (this.session.destroyed) return cb(errors.SESSION_CLOSED())

    try {
      this._ensureHeaders(false)

      if (chunk.byteLength === 0) return cb(null)

      this.session._nghttp2.write(this.id, chunk)
    } catch (err) {
      return cb(err)
    }

    this._pendingWrite = cb

    this.session._flush()
  }

  _final(cb) {
    if (this._closed) return cb(null)
    if (this.session.destroyed) return cb(errors.SESSION_CLOSED())

    try {
      this._ensureHeaders(true)

      this.session._nghttp2.end(this.id)
    } catch (err) {
      return cb(err)
    }

    this.session._flush()

    cb(null)
  }

  _predestroy() {
    const session = this.session

    if (session.destroyed || session._streams.get(this.id) !== this) return

    session._streams.delete(this.id)

    if (this._unconsumed > 0) {
      session._nghttp2.consume(this.id, this._unconsumed)
      this._unconsumed = 0
    }

    // A stream that is neither closed by the peer nor reset by us is still open
    // on the connection, and is cancelled so the peer stops sending.
    if (this.rstCode < 0) {
      this.rstCode = constants.CANCEL
      session._nghttp2.submitRstStream(this.id, constants.CANCEL)
    }

    session._flush()
  }
}

class ClientHttp2Stream extends Http2Stream {}

class ServerHttp2Stream extends Http2Stream {
  get headersSent() {
    return this.sentHeaders !== null
  }

  respond(headers = {}, opts = {}) {
    if (this.destroyed) return

    if (this.headersSent) throw errors.HEADERS_SENT()

    const { endStream = false, waitForTrailers = false } = opts

    this._respond(headers, endStream, waitForTrailers)

    if (endStream) this.end()
  }

  additionalHeaders(headers) {
    if (this.destroyed) return

    this.session._nghttp2.submitHeaders(this.id, headers)

    this.session._flush()
  }

  _respond(headers, endStream, waitForTrailers) {
    headers = { ':status': 200, ...headers }

    this.session._nghttp2.submitResponse(this.id, headers, !endStream, waitForTrailers)

    this.sentHeaders = headers

    this.session._flush()
  }

  // Writing or ending before responding responds with the defaults, as Node.js
  // does, rather than leaving the body nowhere to go.
  _ensureHeaders(endStream) {
    if (this.sentHeaders === null) this._respond({}, endStream, false)
  }
}

module.exports = { Http2Stream, ClientHttp2Stream, ServerHttp2Stream }
