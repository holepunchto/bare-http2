# bare-http2

HTTP/2 library for Bare, built on nghttp2. Provides sessions, requests and servers in the style of `node:http2`, with request and response bodies as duplex streams.

```
npm i bare-http2
```

## Usage

```js
const http2 = require('bare-http2')

const server = http2.createServer()

server.on('stream', (stream, headers) => {
  stream.respond({ 'content-type': 'text/plain' })
  stream.end(`Hello from ${headers[':path']}`)
})

server.listen(8080, () => {
  const session = http2.connect('http://localhost:8080')

  const req = session.request({ ':path': '/hello' }, { endStream: true })

  req.on('response', (headers) => console.log(headers[':status']))
  req.on('data', (data) => console.log(data.toString()))
  req.on('end', () => {
    session.close()
    server.close()
  })
})
```

## License

Apache-2.0
