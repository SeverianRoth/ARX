const http = require('node:http')
const { execFile } = require('node:child_process')

const [listenPortText, socksEndpoint, upstreamUrl] = process.argv.slice(2)
const listenPort = Number.parseInt(listenPortText, 10)
if (!Number.isInteger(listenPort) || !socksEndpoint || !upstreamUrl) {
  throw new Error(
    'Usage: node windows-rpc-proxy.cjs <listen-port> <socks-endpoint> <upstream-url>'
  )
}

const server = http.createServer((request, response) => {
  if (request.method !== 'POST') {
    response.writeHead(405).end()
    return
  }
  const chunks = []
  request.on('data', (chunk) => chunks.push(chunk))
  request.on('end', () => {
    const body = Buffer.concat(chunks)
    execFile(
      'curl.exe',
      [
        '--silent',
        '--show-error',
        '--fail-with-body',
        '--max-time',
        '30',
        '--proxy',
        socksEndpoint,
        '--header',
        'content-type: application/json',
        '--data-binary',
        body.toString(),
        upstreamUrl
      ],
      { maxBuffer: 20 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          response.writeHead(502, { 'content-type': 'text/plain' })
          response.end(stderr || error.message)
          return
        }
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(stdout)
      }
    )
  })
})

server.listen(listenPort, '127.0.0.1', () => {
  process.stdout.write(
    `RPC proxy 127.0.0.1:${listenPort} -> ${upstreamUrl} via ${socksEndpoint}\n`
  )
})

const shutdown = () => server.close(() => process.exit(0))
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
