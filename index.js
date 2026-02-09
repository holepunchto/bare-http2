const tcp = require('bare-tcp')

const { Http2Session, ClientHttp2Session, ServerHttp2Session } = require('./lib/session')
const { Http2Stream, ClientHttp2Stream, ServerHttp2Stream } = require('./lib/stream')
const { Http2Server, Http2SecureServer } = require('./lib/server')
const constants = require('./lib/constants')
const errors = require('./lib/errors')

exports.Http2Session = Http2Session
exports.ClientHttp2Session = ClientHttp2Session
exports.ServerHttp2Session = ServerHttp2Session

exports.Http2Stream = Http2Stream
exports.ClientHttp2Stream = ClientHttp2Stream
exports.ServerHttp2Stream = ServerHttp2Stream

exports.Http2Server = Http2Server
exports.Http2SecureServer = Http2SecureServer

exports.constants = constants
exports.errors = errors

/**
 * Create an HTTP/2 server (plain TCP, h2c).
 *
 * @param {object} [opts]
 * @param {function} [onstream] - listener for 'stream' event
 * @returns {Http2Server}
 */
exports.createServer = function createServer (opts, onstream) {
  return new Http2Server(opts, onstream)
}

/**
 * Create an HTTP/2 server over TLS.
 *
 * @param {object} opts - TLS options (key, cert, etc.)
 * @param {function} [onstream] - listener for 'stream' event
 * @returns {Http2SecureServer}
 */
exports.createSecureServer = function createSecureServer (opts, onstream) {
  return new Http2SecureServer(opts, onstream)
}

/**
 * Connect to an HTTP/2 server as a client.
 *
 * @param {string|object} authority - URL string or { host, port } object
 * @param {object} [opts]
 * @param {function} [onconnect] - one-time 'connect' listener
 * @returns {ClientHttp2Session}
 */
exports.connect = function connect (authority, opts, onconnect) {
  if (typeof opts === 'function') {
    onconnect = opts
    opts = {}
  }

  opts = opts || {}

  let host, port, secure

  if (typeof authority === 'string') {
    const url = new URL(authority)
    host = url.hostname
    port = url.port ? parseInt(url.port, 10) : (url.protocol === 'https:' ? 443 : 80)
    secure = url.protocol === 'https:'
  } else {
    host = authority.host || authority.hostname || 'localhost'
    port = authority.port || (authority.protocol === 'https:' ? 443 : 80)
    secure = authority.protocol === 'https:' || opts.secure
  }

  let socket

  if (secure) {
    let TLSSocket

    try {
      TLSSocket = require('bare-tls').Socket
    } catch {
      throw new Error('bare-tls is required for HTTPS connections')
    }

    const rawSocket = tcp.createConnection({ host, port })
    socket = new TLSSocket(rawSocket, {
      ...opts,
      host,
      alpnProtocols: opts.alpnProtocols || ['h2']
    })
  } else {
    socket = tcp.createConnection({ host, port })
  }

  const session = new ClientHttp2Session(socket, opts)

  if (onconnect) session.once('connect', onconnect)

  socket.once('connect', () => {
    session.emit('connect', session, socket)
  })

  return session
}

/**
 * Serialize an HTTP/2 settings object into the binary SETTINGS frame
 * payload format defined by RFC 7540 Section 6.5. Each setting is
 * encoded as a 6-byte entry: 2 bytes for the setting identifier
 * (big-endian uint16) followed by 4 bytes for the value (big-endian
 * uint32).
 *
 * Only known settings (headerTableSize, enablePush, maxConcurrentStreams,
 * initialWindowSize, maxFrameSize, maxHeaderListSize) are serialized.
 * Unknown keys are silently ignored.
 *
 * @param {object} settings - Settings object with named keys
 * @returns {Uint8Array} Binary SETTINGS payload
 */
exports.getPackedSettings = function getPackedSettings (settings) {
  settings = settings || {}

  const entries = []

  for (const key of Object.keys(settings)) {
    const id = constants.SETTINGS_MAP[key]
    if (id === undefined) continue

    const value = typeof settings[key] === 'boolean' ? (settings[key] ? 1 : 0) : settings[key]
    entries.push({ id, value })
  }

  const buf = new Uint8Array(entries.length * 6)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)

  for (let i = 0; i < entries.length; i++) {
    const offset = i * 6
    view.setUint16(offset, entries[i].id, false)
    view.setUint32(offset + 2, entries[i].value, false)
  }

  return buf
}

/**
 * Deserialize binary SETTINGS frame payload into a settings object.
 * The input must be a multiple of 6 bytes, matching the format
 * produced by `getPackedSettings`.
 *
 * @param {Uint8Array} buf - Binary SETTINGS payload
 * @returns {object} Settings object with named keys
 */
exports.getUnpackedSettings = function getUnpackedSettings (buf) {
  if (buf.byteLength % 6 !== 0) {
    throw new RangeError('Buffer length must be a multiple of 6')
  }

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const result = {}
  const idToName = {}

  for (const key of Object.keys(constants.SETTINGS_MAP)) {
    idToName[constants.SETTINGS_MAP[key]] = key
  }

  for (let i = 0; i < buf.byteLength; i += 6) {
    const id = view.getUint16(i, false)
    const value = view.getUint32(i + 2, false)
    const name = idToName[id]
    if (name) {
      result[name] = name === 'enablePush' ? !!value : value
    }
  }

  return result
}
