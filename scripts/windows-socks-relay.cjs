const net = require('node:net')

const [listenHost, listenPortText, targetHost, targetPortText] =
  process.argv.slice(2)
const listenPort = Number.parseInt(listenPortText, 10)
const targetPort = Number.parseInt(targetPortText, 10)

if (
  !listenHost ||
  !targetHost ||
  !Number.isInteger(listenPort) ||
  !Number.isInteger(targetPort)
) {
  throw new Error(
    'Usage: node windows-socks-relay.cjs <listen-host> <listen-port> <target-host> <target-port>'
  )
}

const server = net.createServer((client) => {
  const upstream = net.connect({
    host: targetHost,
    port: targetPort
  })
  client.pipe(upstream)
  upstream.pipe(client)
  const close = () => {
    client.destroy()
    upstream.destroy()
  }
  client.on('error', close)
  upstream.on('error', close)
})

server.listen(listenPort, listenHost, () => {
  process.stdout.write(
    `SOCKS relay ${listenHost}:${listenPort} -> ${targetHost}:${targetPort}\n`
  )
})

const shutdown = () => server.close(() => process.exit(0))
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
