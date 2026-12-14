import { createConnection } from "node:net"

export const runtimeWriterSocket = "/run/autopilot/writer/socket"
const requestTimeoutMs = 180000
const responseLimit = 1024 * 1024

export function contactWriter(socketPath, request) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath)
    let response = ""
    const fail = error => {
      socket.destroy()
      reject(error)
    }
    socket.setEncoding("utf8")
    socket.setTimeout(requestTimeoutMs, () => fail(new Error("Docker writer broker did not respond")))
    socket.once("error", fail)
    socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"))
    socket.on("data", chunk => {
      response += chunk
      if (Buffer.byteLength(response) > responseLimit) {
        fail(new Error("Docker writer response is too large"))
        return
      }
      const end = response.indexOf("\n")
      if (end === -1) return
      try {
        const message = JSON.parse(response.slice(0, end))
        if (message?.ok !== true) throw new Error(message?.error?.message ?? "Docker writer request failed")
        socket.destroy()
        resolve(message.value)
      } catch (error) {
        fail(error)
      }
    })
    socket.once("close", () => reject(new Error("Docker writer connection closed without a response")))
  })
}
