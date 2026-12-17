#!/usr/bin/env node
import { resolve } from 'node:path'
import { getCACertificates } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const startupEnv = { ...process.env }

// Match `pnpm acd`: prefer the task cwd's .env, then fall back to the
// repository .env so benchmark tasks still get search/fetch credentials.
// Existing process env wins; the model credential still comes from --key.
if (process.env.ACD_BENCH_LOAD_ENV !== '0' && typeof process.loadEnvFile === 'function') {
  const repoEnv = fileURLToPath(new URL('../.env', import.meta.url))
  for (const file of [resolve(process.cwd(), '.env'), repoEnv]) {
    try {
      process.loadEnvFile(file)
    } catch {
      // Each .env is optional; loadEnvFile does not override existing env.
    }
  }
}

const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
const caVariable = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']
  .find((name) => process.env[name])
const env = { ...process.env }
if (caVariable) env.NODE_EXTRA_CA_CERTS = process.env[caVariable]
if (proxy) {
  env.http_proxy = env.HTTP_PROXY = process.env.HTTP_PROXY || process.env.http_proxy || proxy
  env.https_proxy = env.HTTPS_PROXY = process.env.HTTPS_PROXY || process.env.https_proxy || proxy
  env.no_proxy = env.NO_PROXY = ''
}

// Node reads fetch proxy settings and extra root certificates at startup.
const proxyEnabled = process.execArgv.lastIndexOf('--use-env-proxy') > process.execArgv.lastIndexOf('--no-use-env-proxy')
const proxyChanged = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy']
  .some((name) => env[name] !== startupEnv[name])
if ((proxy && (!proxyEnabled || proxyChanged)) || env.NODE_EXTRA_CA_CERTS !== startupEnv.NODE_EXTRA_CA_CERTS) {
  const flags = proxy ? [...process.execArgv, '--use-env-proxy'] : process.execArgv
  const child = spawn(process.execPath, [...flags, ...process.argv.slice(1)], {
    env,
    stdio: 'inherit',
  })
  const onInterrupt = () => child.kill('SIGINT')
  const onTerminate = () => child.kill('SIGTERM')
  process.on('SIGINT', onInterrupt)
  process.on('SIGTERM', onTerminate)
  child.on('error', () => {
    console.error('acd-bench could not start Node with proxy and CA settings')
    process.exitCode = 1
  })
  child.on('close', (code, signal) => {
    process.off('SIGINT', onInterrupt)
    process.off('SIGTERM', onTerminate)
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1)
  })
} else if (env.NODE_EXTRA_CA_CERTS && getCACertificates('extra').length === 0) {
  console.error('acd-bench could not load the CA bundle for NODE_EXTRA_CA_CERTS (check it or the SSL_CERT_FILE, REQUESTS_CA_BUNDLE, and CURL_CA_BUNDLE fallbacks)')
  process.exitCode = 1
} else {
  try {
    if (proxy) {
      // Node 24.9's bundled pool can open a replacement tunnel for an
      // already cancelled request. Use the fixed pool for all Bench fetches.
      const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici')
      setGlobalDispatcher(new EnvHttpProxyAgent())
    }
    const { main } = await import('../lib/app/bench.js')
    process.exitCode = await main(process.argv.slice(2))
  } catch {
    console.error('acd-bench failed before it could report a submission')
    process.exitCode = 1
  }
}
