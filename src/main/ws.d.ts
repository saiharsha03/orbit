// the part of the ws package mobile.ts uses (it ships no types)
declare module 'ws' {
  export default class WebSocket {
    static readonly OPEN: number
    constructor(url: string, options?: { headers?: Record<string, string>; handshakeTimeout?: number })
    readonly readyState: number
    send(data: string): void
    close(): void
    terminate(): void
    on(event: 'open' | 'ping', listener: () => void): this
    on(event: 'message', listener: (data: { toString(): string }) => void): this
    on(event: 'close', listener: (code: number) => void): this
    on(event: 'error', listener: (e: Error) => void): this
  }
}
