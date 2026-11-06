const test = require('brittle')
const http2 = require('.')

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
        t.is(headers[':status'], '200')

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
        t.is(headers[':status'], '200')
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
        t.is(headers[':status'], '200')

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
