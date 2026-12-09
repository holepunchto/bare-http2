module.exports = class HTTP2Error extends Error {
  constructor(msg, fn = HTTP2Error, code = fn.name) {
    super(`${code}: ${msg}`)
    this.code = code

    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, fn)
    }
  }

  get name() {
    return 'HTTP2Error'
  }

  static SESSION_ERROR(msg = 'Session error') {
    return new HTTP2Error(msg, HTTP2Error.SESSION_ERROR)
  }

  static STREAM_ERROR(msg = 'Stream error') {
    return new HTTP2Error(msg, HTTP2Error.STREAM_ERROR)
  }

  static GOAWAY(msg = 'Session received GOAWAY') {
    return new HTTP2Error(msg, HTTP2Error.GOAWAY)
  }

  static SESSION_CLOSED(msg = 'Session is closed') {
    return new HTTP2Error(msg, HTTP2Error.SESSION_CLOSED)
  }

  static STREAM_CLOSED(msg = 'Stream is closed') {
    return new HTTP2Error(msg, HTTP2Error.STREAM_CLOSED)
  }

  static PROTOCOL_ERROR(msg = 'Protocol error') {
    return new HTTP2Error(msg, HTTP2Error.PROTOCOL_ERROR)
  }

  static INVALID_HEADER(msg = 'Invalid header') {
    return new HTTP2Error(msg, HTTP2Error.INVALID_HEADER)
  }

  static HEADERS_SENT(msg = 'Headers have already been sent') {
    return new HTTP2Error(msg, HTTP2Error.HEADERS_SENT)
  }
}
