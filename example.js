const http2 = require('.')

const server = http2.createServer()

server.on('stream', (stream, headers) => {
  const method = headers[':method']
  const path = headers[':path']

  console.log(method, path)

  if (path === '/echo') {
    const chunks = []

    stream.on('data', (chunk) => chunks.push(chunk))
    stream.on('end', () => {
      stream.respond({ ':status': '200', 'content-type': 'application/octet-stream' })
      stream.end(Buffer.concat(chunks))
    })
    return
  }

  if (path === '/slow') {
    stream.respond({ ':status': '200', 'content-type': 'text/plain' })
    let i = 0
    const iv = setInterval(() => {
      stream.write('tick ' + ++i + '\n')
      if (i === 3) {
        clearInterval(iv)
        stream.end()
      }
    }, 100)
    return
  }

  stream.respond({ ':status': '200', 'content-type': 'text/plain' })
  stream.end('hello from ' + path)
})

server.listen(0, () => {
  const port = server.address().port
  console.log('listening on', port)

  const session = http2.connect('http://localhost:' + port)

  session.on('connect', () => {
    let pending = 0

    function done() {
      if (--pending === 0) {
        session.close()
        server.close()
      }
    }

    pending++
    get(session, '/', done)

    pending++
    get(session, '/foo', done)

    pending++
    post(session, '/echo', 'ping', done)

    pending++
    get(session, '/slow', done)
  })
})

function get(session, path, cb) {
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

  req.on('response', (headers) => {
    console.log('GET', path, '->', headers[':status'])
  })

  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    console.log(' ', Buffer.concat(chunks).toString())
    cb()
  })
}

function post(session, path, body, cb) {
  const req = session.request({
    ':method': 'POST',
    ':path': path,
    ':scheme': 'http',
    ':authority': 'localhost'
  })

  req.end(body)

  const chunks = []

  req.on('response', (headers) => {
    console.log('POST', path, '->', headers[':status'])
  })

  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    console.log(' ', Buffer.concat(chunks).toString())
    cb()
  })
}
