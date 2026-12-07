// 台架客户端：按《接口》的换行 JSON 协议连到本机模拟板。
// 每次执行操作都递增 id；连接中断或其他错误会被抛成带引脚信息的异常。

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { connect } from 'node:net'

export class BoardClient {
  #socket
  #lines
  #waiters = []
  #id = 0
  #boot = null
  #tick = 0

  static async connect(url) {
    return new Promise((resolve, reject) => {
      const socket = connect(...parseUrl(url))
      const settled = setTimeout(() => reject(new Error('台架连接超时')), 3000)
      socket.once('connect', () => {
        clearTimeout(settled)
        const lines = createInterface({ input: socket, crlfDelay: Infinity })
        resolve(new BoardClient(socket, lines))
      })
      socket.once('error', error => {
        clearTimeout(settled)
        reject(error)
      })
    })
  }

  constructor(socket, lines) {
    this.#socket = socket
    this.#lines = lines
    lines.on('line', line => this.#onLine(line))
    socket.on('error', error => this.#fail(error))
    socket.on('close', () => this.#fail(new Error('台架连接已关闭')))
  }

  get boot() {
    return this.#boot
  }

  get tick() {
    return this.#tick
  }

  send(op, fields = {}, timeout = 3000) {
    const id = ++this.#id
    return new Promise((resolve, reject) => {
      const waiter = { id, resolve, reject }
      waiter.timer = setTimeout(() => this.#sweep(waiter, new Error(`操作 ${op} 超时`)), timeout)
      this.#waiters.push(waiter)
      this.#socket.write(JSON.stringify({ id, op, ...fields }) + '\n')
    })
  }

  close() {
    this.#socket.destroy()
  }

  #onLine(line) {
    let reply
    try {
      reply = JSON.parse(line)
    } catch {
      this.#fail(new Error('台架回包不是 JSON'))
      return
    }
    if (reply.boot !== undefined) this.#boot = reply.boot
    if (reply.tick !== undefined) this.#tick = reply.tick
    const waiter = this.#waiters.find(row => row.id === reply.id)
    if (!waiter) return
    clearTimeout(waiter.timer)
    this.#waiters.splice(this.#waiters.indexOf(waiter), 1)
    waiter.resolve(reply)
  }

  #sweep(waiter, error) {
    const index = this.#waiters.indexOf(waiter)
    if (index !== -1) this.#waiters.splice(index, 1)
    waiter.reject(error)
  }

  #fail(error) {
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
  }
}

function parseUrl(url) {
  if (url.startsWith('tcp://')) {
    const [host, port] = url.slice(6).split(':')
    return [Number(port), host || '127.0.0.1']
  }
  const value = Number(url)
  if (!Number.isInteger(value) || value < 0) throw new Error(`台架地址无效：${url}`)
  return [value, '127.0.0.1']
}

export async function startBench({ directory = 'data', modulePath = fileURLToPath(new URL('../bench/board.mjs', import.meta.url)) } = {}) {
  const child = spawn(process.execPath, [modulePath, '0', directory], { stdio: ['ignore', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout })
  const first = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('台架未在时限内启动')), 5000)
    lines.once('line', line => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(line))
      } catch (error) {
        reject(error)
      }
    })
    child.once('exit', code => {
      clearTimeout(timer)
      reject(new Error(`台架提前退出：${code}`))
    })
  })
  const client = await BoardClient.connect(first.port)
  return {
    client,
    port: first.port,
    async stop() {
      client.close()
      lines.close()
      if (child.exitCode === null) {
        const done = new Promise(resolve => child.once('exit', resolve))
        child.kill()
        await done
      }
    }
  }
}
