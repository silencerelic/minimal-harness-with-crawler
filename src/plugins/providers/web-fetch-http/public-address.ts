import { lookup } from 'node:dns/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'
import { HarnessError } from '../../../core/error/index.ts'

const blocked = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, bits, 'ipv4')
for (const [address, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  blocked.addSubnet(address, bits, 'ipv6')
}
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')

function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  return family === 4 ? !blocked.check(address, 'ipv4')
    : family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6')
}

function denied(): HarnessError {
  return new HarnessError('Direct web retrieval requires a public HTTP(S) address', 'WEB_INVALID_URL')
}

async function publicAddresses(hostname: string, family: number | 'IPv4' | 'IPv6' = 0) {
  const addresses = await lookup(hostname, { all: true, family })
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) throw denied()
  return addresses
}

/** Repeat validation before every redirect. The direct connector also validates its own DNS answers. */
export async function validatePublicTarget(url: URL, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (url.username || url.password) throw denied()
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(hostname)) {
    if (!isPublicAddress(hostname)) throw denied()
    return
  }
  if (!hostname.replace(/\.$/, '').includes('.') || /\.(?:localhost|local|internal)\.?$/i.test(hostname)) throw denied()
  const resolved = publicAddresses(hostname)
  if (signal === undefined) {
    await resolved
    return
  }
  let cancel: (() => void) | undefined
  try {
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      if (signal.aborted) cancel()
    })
    await Promise.race([resolved, aborted])
  } finally {
    if (cancel !== undefined) signal.removeEventListener('abort', cancel)
  }
}

/** Pin a direct connection to DNS answers checked inside the transport. */
export const publicLookup: LookupFunction = (host, options, callback) => {
  void publicAddresses(host, options.family).then((addresses) => {
    const first = addresses[0]!
    if (options.all) callback(null, addresses)
    else callback(null, first.address, first.family)
  }, (error: NodeJS.ErrnoException) => callback(error, ''))
}
