import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'

const root = resolve(process.argv[2] ?? 'dist-update/win')
const port = Number.parseInt(process.argv[3] ?? '3000', 10)
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('Update-feed port must be an integer from 1 to 65535')
}

const contentTypes = new Map([
  ['.json', 'application/json; charset=utf-8'],
  ['.nupkg', 'application/octet-stream'],
  ['.exe', 'application/vnd.microsoft.portable-executable'],
  ['.zip', 'application/zip']
])
const safeRootPrefix = root + sep

const server = createServer(async (request, response) => {
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }
    const requestUrl = new URL(request.url ?? '/', 'http://127.0.0.1')
    const relativePath = decodeURIComponent(requestUrl.pathname).replace(
      /^\/+/,
      ''
    )
    const filePath = resolve(root, relativePath)
    if (!relativePath || !filePath.startsWith(safeRootPrefix)) {
      response.writeHead(404).end()
      return
    }
    const file = await stat(filePath)
    if (!file.isFile()) {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, {
      'Cache-Control': 'no-store',
      'Content-Length': file.size,
      'Content-Type':
        contentTypes.get(extname(filePath).toLowerCase()) ??
        'application/octet-stream',
      'X-Content-Type-Options': 'nosniff'
    })
    if (request.method === 'HEAD') {
      response.end()
      return
    }
    createReadStream(filePath).pipe(response)
  } catch {
    response.writeHead(404).end()
  }
})

server.listen(port, '127.0.0.1', () => {
  console.log(`ARX update feed: http://127.0.0.1:${port}`)
  console.log(`Serving: ${root}`)
})

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0))
  })
}
