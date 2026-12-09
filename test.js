const test = require('brittle')
const http2 = require('.')

const cert = require('./test/fixtures/cert.pem', { with: { type: 'binary' } })
const key = require('./test/fixtures/key.pem', { with: { type: 'binary' } })

test('createServer and connect', (t) => {
  t.plan(3)

  const server = http2.createServer()

  server.on('stream', (stream, headers) => {
    t.is(headers[':method'], 'GET')
    t.is(headers[':path'], '/hello')

    stream.respond({ ':status': '200' })
    stream.end('ok')
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    session.on('connect', () => {
      const req = session.request(
        {
          ':method': 'GET',
          ':path': '/hello',
          ':scheme': 'http',
          ':authority': 'localhost'
        },
        { endStream: true }
      )

      req.on('response', (headers) => {
        t.is(headers[':status'], 200)

        req.on('end', () => {
          session.close()
          server.close()
        })

        req.resume()
      })
    })
  })
})

test('request and response with body', (t) => {
  t.plan(2)

  const server = http2.createServer()

  server.on('stream', (stream, headers) => {
    stream.respond({ ':status': '200', 'content-type': 'text/plain' })
    stream.end('hello from server')
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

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

      const chunks = []

      req.on('response', (headers) => {
        t.is(headers[':status'], 200)
      })

      req.on('data', (chunk) => {
        chunks.push(chunk)
      })

      req.on('end', () => {
        t.is(Buffer.concat(chunks).toString(), 'hello from server')
        session.close()
        server.close()
      })
    })
  })
})

test('client sends body to server', (t) => {
  t.plan(3)

  const server = http2.createServer()

  server.on('stream', (stream, headers) => {
    t.is(headers[':method'], 'POST')

    const chunks = []

    stream.on('data', (chunk) => {
      chunks.push(chunk)
    })

    stream.on('end', () => {
      t.is(Buffer.concat(chunks).toString(), 'request body')
      stream.respond({ ':status': '200' }, { endStream: true })
    })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    session.on('connect', () => {
      const req = session.request({
        ':method': 'POST',
        ':path': '/',
        ':scheme': 'http',
        ':authority': 'localhost'
      })

      req.end('request body')

      req.on('response', (headers) => {
        t.is(headers[':status'], 200)

        req.on('end', () => {
          session.close()
          server.close()
        })

        req.resume()
      })
    })
  })
})

test('multiple concurrent streams', (t) => {
  t.plan(3)

  const server = http2.createServer()

  server.on('stream', (stream, headers) => {
    stream.respond({ ':status': '200' })
    stream.end('path:' + headers[':path'])
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)
    let done = 0

    session.on('connect', () => {
      for (const path of ['/a', '/b', '/c']) {
        const req = session.request(
          {
            ':method': 'GET',
            ':path': path,
            ':scheme': 'http',
            ':authority': 'localhost'
          },
          { endStream: true }
        )

        const chunks = []

        req.on('data', (chunk) => chunks.push(chunk))
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString()
          t.is(body, 'path:' + path)

          if (++done === 3) {
            session.close()
            server.close()
          }
        })
      }
    })
  })
})

test('session goaway', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.on('session', (session) => {
    session.close()
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    session.on('goaway', (errorCode) => {
      t.is(errorCode, 0)
      session.destroy()
      server.close()
    })
  })
})

test('session ping', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.on('stream', (stream) => {
    stream.respond({ ':status': '200' }, { endStream: true })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    session.on('connect', () => {
      session.ping(() => {
        t.pass('ping ack received')
        session.close()
        server.close()
      })
    })
  })
})

test('stream rst', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.on('stream', (stream) => {
    stream.on('close', () => {
      t.pass('stream closed on server')
      server.close()
    })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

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

      req.close()
      session.close()
    })
  })
})

test('session settings event', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    session.on('remoteSettings', (settings) => {
      t.ok(settings.maxConcurrentStreams > 0)
      session.close()
      server.close()
    })
  })
})

test('getPackedSettings / getUnpackedSettings', (t) => {
  const settings = {
    headerTableSize: 8192,
    enablePush: false,
    maxConcurrentStreams: 200,
    initialWindowSize: 32768,
    maxFrameSize: 32768,
    maxHeaderListSize: 131072
  }

  const packed = http2.getPackedSettings(settings)
  t.ok(packed instanceof Uint8Array)
  t.is(packed.byteLength % 6, 0)

  const unpacked = http2.getUnpackedSettings(packed)
  t.is(unpacked.headerTableSize, 8192)
  t.is(unpacked.enablePush, false)
  t.is(unpacked.maxConcurrentStreams, 200)
  t.is(unpacked.initialWindowSize, 32768)
  t.is(unpacked.maxFrameSize, 32768)
  t.is(unpacked.maxHeaderListSize, 131072)
})

test('getUnpackedSettings rejects bad buffer length', async (t) => {
  await t.exception.all(
    Promise.resolve().then(() => http2.getUnpackedSettings(new Uint8Array(7))),
    /multiple of 6/
  )
})

test('session state', (t) => {
  t.plan(4)

  const server = http2.createServer()

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    session.on('connect', () => {
      const state = session.state
      t.ok(state)
      t.is(state.localStreamCount, 0)
      t.ok(state.localWindowSize > 0)
      t.ok(state.nextStreamId > 0)
      session.close()
      server.close()
    })
  })
})

test('session setTimeout', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    session.on('connect', () => {
      session.setTimeout(50, () => {
        t.pass('timeout fired')
        session.destroy()
        server.close()
      })
    })
  })
})

test('large body transfer', (t) => {
  t.plan(1)

  const server = http2.createServer()
  const size = 256 * 1024
  const body = Buffer.alloc(size, 0x42)

  server.on('stream', (stream) => {
    stream.respond({ ':status': '200' })
    stream.end(body)
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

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

      const chunks = []

      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => {
        const received = Buffer.concat(chunks)
        t.is(received.byteLength, size)
        session.close()
        server.close()
      })
    })
  })
})

test('writes are held back while the peer is not reading', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.on('stream', () => {})

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':method': 'POST' })
    const chunk = Buffer.alloc(64 * 1024)
    let written = 0

    function write() {
      while (written < 256 && req.write(chunk)) written += chunk.byteLength
      if (written < 256 * chunk.byteLength) req.once('drain', write)
    }

    write()

    setTimeout(() => {
      t.ok(written < 1024 * 1024, 'no more than the flow control window is taken')
      session.destroy()
      server.close()
    }, 200)
  })
})

test('large request body arrives intact', (t) => {
  t.plan(1)

  const server = http2.createServer()
  const body = Buffer.alloc(4 * 1024 * 1024)
  for (let i = 0; i < body.byteLength; i++) body[i] = i & 0xff

  server.on('stream', (stream) => {
    const chunks = []

    stream.on('data', (chunk) => chunks.push(chunk))
    stream.on('end', () => {
      t.ok(Buffer.concat(chunks).equals(body))
      stream.respond({ ':status': 200 }, { endStream: true })
    })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':method': 'POST' })

    req.end(body)
    req.resume()
    req.on('end', () => {
      session.close()
      server.close()
    })
  })
})

test('request defaults authority to the connected host', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.on('stream', (stream, headers) => {
    t.is(headers[':authority'], 'localhost:' + server.address().port)
    stream.respond({ ':status': 204 }, { endStream: true })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':path': '/' }, { endStream: true })

    req.resume()
    req.on('end', () => {
      session.close()
      server.close()
    })
  })
})

test('informational response before the final one', (t) => {
  t.plan(3)

  const server = http2.createServer()

  server.on('stream', (stream) => {
    stream.additionalHeaders({ ':status': 103, link: '</style.css>; rel=preload' })
    stream.respond({ ':status': 200 })
    stream.end('ok')
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':path': '/' }, { endStream: true })

    req.on('headers', (headers) => t.is(headers[':status'], 103))
    req.on('response', (headers) => t.is(headers[':status'], 200))
    req.on('trailers', () => t.fail('final response reported as trailers'))

    const chunks = []

    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      t.is(Buffer.concat(chunks).toString(), 'ok')
      session.close()
      server.close()
    })
  })
})

test('repeated cookie fields', (t) => {
  t.plan(2)

  const server = http2.createServer()

  server.on('stream', (stream, headers) => {
    t.is(headers.cookie, 'a=1; b=2')
    stream.respond({ ':status': 200, 'set-cookie': ['c=3', 'd=4'] }, { endStream: true })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':path': '/', cookie: ['a=1', 'b=2'] }, { endStream: true })

    req.on('response', (headers) => t.alike(headers['set-cookie'], ['c=3', 'd=4']))
    req.resume()
    req.on('end', () => {
      session.close()
      server.close()
    })
  })
})

test('writing before responding responds with defaults', (t) => {
  t.plan(2)

  const server = http2.createServer()

  server.on('stream', (stream) => {
    stream.write('early ')
    setTimeout(() => stream.end('late'), 20)
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':path': '/' }, { endStream: true })

    req.on('response', (headers) => t.is(headers[':status'], 200))

    const chunks = []

    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      t.is(Buffer.concat(chunks).toString(), 'early late')
      session.close()
      server.close()
    })
  })
})

test('responding twice throws', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.on('stream', (stream) => {
    stream.respond({ ':status': 200 })
    t.exception(() => stream.respond({ ':status': 200 }), /HEADERS_SENT/)
    stream.end()
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':path': '/' }, { endStream: true })

    req.resume()
    req.on('end', () => {
      session.close()
      server.close()
    })
  })
})

test('trailers after the body', (t) => {
  t.plan(2)

  const server = http2.createServer()

  server.on('stream', (stream) => {
    stream.respond({ ':status': 200 }, { waitForTrailers: true })
    stream.on('wantTrailers', () => stream.sendTrailers({ 'x-checksum': 'abc' }))
    stream.end('body')
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':path': '/' }, { endStream: true })

    req.on('trailers', (headers) => t.is(headers['x-checksum'], 'abc'))

    const chunks = []

    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      t.is(Buffer.concat(chunks).toString(), 'body')
      session.close()
      server.close()
    })
  })
})

test('GOAWAY with an error fails the session', (t) => {
  t.plan(1)

  const server = http2.createServer()

  server.on('sessionError', () => {})

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    // A request without an authority is one the server is bound to refuse.
    const req = session.request({ ':path': '/', ':authority': undefined }, { endStream: true })

    req.on('error', () => {})

    session.on('error', (err) => {
      t.is(err.code, 'GOAWAY')
      server.close()
    })
  })
})

test('header values are sent as Latin-1', (t) => {
  t.plan(2)

  const server = http2.createServer()

  server.on('stream', (stream, headers) => {
    t.is(headers['x-name'], 'café')
    stream.respond({ ':status': 200, 'x-name': headers['x-name'] }, { endStream: true })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const req = session.request({ ':path': '/', 'x-name': 'café' }, { endStream: true })

    req.on('response', (headers) => t.is(headers['x-name'], 'café'))
    req.resume()
    req.on('end', () => {
      session.close()
      server.close()
    })
  })
})

test('invalid headers throw and leave the session usable', (t) => {
  t.plan(6)

  const server = http2.createServer()

  server.on('stream', (stream) => {
    stream.respond({ ':status': 204 }, { endStream: true })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('http://localhost:' + port)

    const invalid = [
      { 'x-a': 'Ā' },
      { 'x-a': 'a\r\nx-b: b' },
      { 'x-a': '\0' },
      { 'x-a': ' padded ' },
      { 'bad name': 'a' }
    ]

    for (const headers of invalid) {
      t.exception(() => session.request(headers, { endStream: true }), /INVALID_HEADER/)
    }

    const req = session.request({ ':path': '/' }, { endStream: true })

    req.on('response', (headers) => t.is(headers[':status'], 204))
    req.resume()
    req.on('end', () => {
      session.close()
      server.close()
    })
  })
})

test('request and response over TLS', (t) => {
  t.plan(3)

  const server = http2.createSecureServer({ cert, key })

  server.on('stream', (stream) => {
    const chunks = []

    stream.on('data', (chunk) => chunks.push(chunk))
    stream.on('end', () => {
      stream.respond({ ':status': 200 })
      stream.end(Buffer.concat(chunks))
    })
  })

  server.listen(0, () => {
    const port = server.address().port
    const session = http2.connect('https://localhost:' + port, { ca: cert }, () => {
      t.is(session.socket.alpnProtocol, 'h2')
    })

    const req = session.request({ ':method': 'POST' })

    req.end('hello')
    req.on('response', (headers) => t.is(headers[':status'], 200))

    const chunks = []

    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      t.is(Buffer.concat(chunks).toString(), 'hello')
      session.close()
      server.close()
    })
  })
})
