const { Duplex } = require('bare-stream')
const constants = require('./constants')

/**
 * A single HTTP/2 stream within a session. Each stream is a Duplex:
 * the readable side receives DATA frames from the peer, and the
 * writable side sends DATA frames to the peer via the session's
 * data provider mechanism.
 *
 * Streams are created by sessions, not directly by users.
 */
class Http2Stream extends Duplex {
  constructor (session, id) {
    super()

    this.session = session
    this.id = id
    this.rstCode = -1
    this.sentHeaders = null
    this.receivedHeaders = null
    this.sentTrailers = null
    this.receivedTrailers = null
    this.endAfterHeaders = false

    this._headersSent = false
    this._waitForTrailers = false
    this._bytesRead = 0
    this._ended = false
  }

  get pending () {
    return this.id === -1
  }

  get closed () {
    return this.destroyed
  }

  /**
   * Send RST_STREAM to the peer.
   *
   * @param {number} [code=0] - HTTP/2 error code
   */
  close (code) {
    if (this.destroyed) return
    if (!this.session._parser) return

    this.rstCode = code || constants.NO_ERROR
    this.session._parser.submitRstStream(this.id, this.rstCode)
    this.session._flush()
  }

  /**
   * Send trailing headers. Only valid if the stream was opened
   * with waitForTrailers: true.
   *
   * @param {object} headers
   */
  sendTrailers (headers) {
    if (this.destroyed) return
    if (!this.session._parser) return

    this.sentTrailers = headers
    this.session._parser.submitTrailers(this.id, headers)
    this.session._flush()
  }

  /**
   * Push DATA from the peer into the readable side.
   * Called by the session when on_data fires.
   */
  _pushData (data) {
    this._bytesRead += data.byteLength
    this.push(data)
  }

  /**
   * Signal end of DATA from the peer.
   * Called by the session when stream close or END_STREAM fires.
   */
  _pushEnd () {
    if (this._ended) return
    this._ended = true
    this.push(null)
  }

  _read () {
    if (!this.session._parser) return

    if (this._bytesRead > 0) {
      this.session._parser.consume(this.id, this._bytesRead)
      this._bytesRead = 0
      this.session._flush()
    }
  }

  _write (data, encoding, cb) {
    if (!this.session._parser) return cb(new Error('Session destroyed'))

    this.session._parser.provideData(this.id, data, false)
    this.session._parser.resumeData(this.id)
    this.session._flush()
    cb(null)
  }

  _final (cb) {
    if (!this.session._parser) return cb(null)

    this.session._parser.endData(this.id)
    this.session._flush()
    cb(null)
  }

  _predestroy () {
    if (this.session && !this.session.destroyed) {
      if (this.session._parser && this.rstCode < 0 && this.session._streams.has(this.id)) {
        this.session._parser.submitRstStream(this.id, constants.CANCEL)
        this.session._flush()
      }

      this.session._removeStream(this.id)
    }
  }
}

/**
 * Client-side HTTP/2 stream. Emits 'response' when response
 * headers arrive from the server.
 */
class ClientHttp2Stream extends Http2Stream {
  /**
   * Called by the session when response headers arrive.
   */
  _onResponse (headers) {
    this.receivedHeaders = headers
    this.emit('response', headers)
  }
}

/**
 * Server-side HTTP/2 stream. Provides respond() to send
 * response headers back to the client.
 */
class ServerHttp2Stream extends Http2Stream {
  get headersSent () {
    return this._headersSent
  }

  /**
   * Send response headers.
   *
   * @param {object} headers - Must include ':status'
   * @param {object} [opts]
   * @param {boolean} [opts.endStream=false] - Close writable side immediately
   * @param {boolean} [opts.waitForTrailers=false] - Enable trailer sending
   */
  respond (headers, opts) {
    if (this._headersSent) return
    if (this.destroyed) return

    headers = headers || {}

    if (!headers[':status']) headers[':status'] = '200'

    const endStream = opts && opts.endStream
    const hasBody = !endStream

    this._headersSent = true
    this._waitForTrailers = !!(opts && opts.waitForTrailers)
    this.sentHeaders = headers

    this.session._parser.submitResponse(this.id, headers, hasBody)
    this.session._flush()

    if (endStream) {
      this.end()
    }
  }

  /**
   * Send informational headers (1xx).
   *
   * @param {object} headers
   */
  additionalHeaders (headers) {
    if (this.destroyed) return

    this.session._parser.submitHeaders(this.id, headers, 0)
    this.session._flush()
  }
}

module.exports = { Http2Stream, ClientHttp2Stream, ServerHttp2Stream }
