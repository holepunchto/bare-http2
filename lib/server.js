const TCPServer = require('bare-tcp').Server
const { ServerHttp2Session } = require('./session')

function onSession (server, session) {
  session.on('stream', (stream, headers) => {
    server.emit('stream', stream, headers, session)
  })

  session.on('error', (err) => {
    server.emit('sessionError', err, session)
  })

  server.emit('session', session)
}

class Http2Server extends TCPServer {
  constructor (opts, onstream) {
    if (typeof opts === 'function') {
      onstream = opts
      opts = {}
    }

    super({ allowHalfOpen: false })

    this._http2Opts = opts || {}

    this.on('connection', (socket) => {
      onSession(this, new ServerHttp2Session(socket, this._http2Opts))
    })

    if (onstream) this.on('stream', onstream)
  }
}

class Http2SecureServer extends TCPServer {
  constructor (opts, onstream) {
    if (typeof opts === 'function') {
      onstream = opts
      opts = {}
    }

    super({ allowHalfOpen: false })

    this._http2Opts = opts || {}

    this.on('connection', (socket) => {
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

      tlsSocket.on('connect', () => {
        onSession(this, new ServerHttp2Session(tlsSocket, this._http2Opts))
      })

      tlsSocket.on('error', (err) => {
        this.emit('tlsClientError', err, tlsSocket)
      })
    })

    if (onstream) this.on('stream', onstream)
  }
}

module.exports = { Http2Server, Http2SecureServer }
