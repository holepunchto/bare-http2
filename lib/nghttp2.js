const binding = require('../binding')
const errors = require('./errors')

// A name is a token, as RFC 9110 section 5.6.2 defines it, in lower case as
// RFC 9113 section 8.2.1 requires.
const VALID_NAME = /^:?[!#$%&'*+\-.^_`|~0-9a-z]+$/

// A value is sent as Latin-1, so it may only hold characters up to U+00FF, and
// RFC 9113 section 8.2.1 forbids NUL, CR, LF, and whitespace at either end.
const VALID_VALUE = /^(?:[\x21-\x7e\x80-\xff](?:[\t\x20-\x7e\x80-\xff]*[\x21-\x7e\x80-\xff])?)?$/

module.exports = class NGHTTP2Session {
  static HCAT_REQUEST = binding.HCAT_REQUEST
  static HCAT_HEADERS = binding.HCAT_HEADERS

  // The message for an error code of nghttp2 itself, which is negative.
  static strerror(code) {
    return binding.strerror(code)
  }

  // The name of an HTTP/2 error code, as carried by RST_STREAM and GOAWAY.
  static errorName(code) {
    const name = binding.errorName(code)

    return name === 'unknown' ? `error code ${code}` : name
  }

  constructor(isServer, handlers) {
    this._handle = binding.sessionCreate(
      isServer,
      handlers.onheaders,
      handlers.ondata,
      handlers.onstreamend,
      handlers.onstreamclose,
      handlers.onstreamdrain,
      handlers.onwanttrailers,
      handlers.onsettings,
      handlers.onping,
      handlers.ongoaway,
      handlers.onsend
    )
  }

  destroy() {
    binding.sessionDestroy(this._handle)
  }

  recv(data) {
    return binding.sessionRecv(this._handle, data)
  }

  flush() {
    return binding.sessionFlush(this._handle)
  }

  consume(streamId, size) {
    binding.sessionConsume(this._handle, streamId, size)
  }

  terminate(code) {
    return binding.sessionTerminate(this._handle, code)
  }

  setLocalWindowSize(streamId, size) {
    return binding.sessionSetLocalWindowSize(this._handle, streamId, size)
  }

  get wantRead() {
    return binding.sessionWantRead(this._handle)
  }

  get wantWrite() {
    return binding.sessionWantWrite(this._handle)
  }

  getLocalSetting(id) {
    return binding.sessionGetLocalSetting(this._handle, id)
  }

  getRemoteSetting(id) {
    return binding.sessionGetRemoteSetting(this._handle, id)
  }

  getLocalWindowSize() {
    return binding.sessionGetLocalWindowSize(this._handle)
  }

  getRemoteWindowSize() {
    return binding.sessionGetRemoteWindowSize(this._handle)
  }

  getNextStreamId() {
    return binding.sessionGetNextStreamId(this._handle)
  }

  submitSettings(entries) {
    check(binding.submitSettings(this._handle, entries), errors.SESSION_ERROR)
  }

  submitRequest(headers, hasBody, waitForTrailers) {
    const [names, values] = fields(headers)

    return check(
      binding.submitRequest(this._handle, names, values, hasBody, waitForTrailers),
      errors.SESSION_ERROR
    )
  }

  submitResponse(streamId, headers, hasBody, waitForTrailers) {
    const [names, values] = fields(headers)

    check(
      binding.submitResponse(this._handle, streamId, names, values, hasBody, waitForTrailers),
      errors.STREAM_ERROR
    )
  }

  submitHeaders(streamId, headers, endStream = false) {
    const [names, values] = fields(headers)

    check(
      binding.submitHeaders(this._handle, streamId, names, values, endStream),
      errors.STREAM_ERROR
    )
  }

  submitTrailers(streamId, headers) {
    this.submitHeaders(streamId, headers, true)
  }

  submitGoaway(code) {
    return binding.submitGoaway(this._handle, code)
  }

  submitRstStream(streamId, code) {
    return binding.submitRstStream(this._handle, streamId, code)
  }

  submitPing(payload) {
    check(binding.submitPing(this._handle, payload), errors.SESSION_ERROR)
  }

  write(streamId, chunk) {
    check(binding.streamWrite(this._handle, streamId, chunk), errors.STREAM_ERROR)
  }

  end(streamId) {
    check(binding.streamEnd(this._handle, streamId), errors.STREAM_ERROR)
  }
}

function check(code, error) {
  if (code < 0) throw error(binding.strerror(code))

  return code
}

// Pseudo-headers must all come before the regular ones, so they are sent first
// whatever order they were given in. A header given as an array is sent as one
// field per value, which is the only way to send more than one `set-cookie`.
function fields(headers) {
  const names = []
  const values = []

  const keys = Object.keys(headers)

  for (const name of keys) {
    if (name.charCodeAt(0) === 0x3a /* : */) add(names, values, name, headers[name])
  }

  for (const name of keys) {
    if (name.charCodeAt(0) !== 0x3a /* : */) add(names, values, name, headers[name])
  }

  return [names, values]
}

function add(names, values, name, value) {
  if (value === undefined) return

  const key = name.toLowerCase()

  if (VALID_NAME.test(key) === false) {
    throw errors.INVALID_HEADER(`Invalid header name ${JSON.stringify(name)}`)
  }

  if (Array.isArray(value)) {
    for (const item of value) push(names, values, key, String(item))
  } else {
    push(names, values, key, String(value))
  }
}

function push(names, values, name, value) {
  if (VALID_VALUE.test(value) === false) {
    throw errors.INVALID_HEADER(`Invalid value for header "${name}"`)
  }

  names.push(name)
  values.push(value)
}
