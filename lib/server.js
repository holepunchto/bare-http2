const TCPServer = require('bare-tcp').Server
const { ServerHttp2Session } = require('./session')

function onSession(server, session) {
  session.on('stream', (stream, headers) => {
    server.emit('stream', stream, headers, session)
  })

  session.on('error', (err) => {
    server.emit('sessionError', err, session)
  })

  server.emit('session', session)
}

class Http2Server extends TCPServer {
  constructor(opts, onstream) {
    if (typeof opts === 'function') {
      onstream = opts
      opts = {}
    }

    super({ allowHalfOpen: false })

    this._http2Opts = opts || {}

    this.on('connection', (socket) => this._onsocket(socket))

    if (onstream) this.on('stream', onstream)
  }

  _onsocket(socket) {
    onSession(this, new ServerHttp2Session(socket, this._http2Opts))
  }
}

class Http2SecureServer extends Http2Server {
  _onsocket(socket) {
    let TLSSocket

    try {
      TLSSocket = require('bare-tls').Socket
    } catch {
      socket.destroy()
      return
    }

    const tlsSocket = new TLSSocket(socket, {
      ...this._http2Opts,
      isServer: true,
      alpnProtocols: this._http2Opts.alpnProtocols || ['h2']
    })

    tlsSocket.on('secureConnect', () => super._onsocket(tlsSocket))

    tlsSocket.on('error', (err) => {
      this.emit('tlsClientError', err, tlsSocket)
    })
  }
}

module.exports = { Http2Server, Http2SecureServer }
