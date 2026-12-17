import { connect } from "node:net";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/** Forward an accepted upgrade, including bytes already read after its HTTP headers. */
export function forwardUpgrade(target: URL, request: IncomingMessage, socket: Duplex, head: Buffer, onError: (error: Error) => void): void {
  const upstream = connect(Number(target.port || 80), target.hostname, () => {
    let lines = `${request.method} ${request.url} HTTP/${request.httpVersion}\r\n`;
    for (let i = 0; i < request.rawHeaders.length; i += 2) {
      lines += `${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}\r\n`;
    }
    upstream.write(`${lines}\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket).pipe(upstream);
  });
  const close = () => {
    upstream.destroy();
    socket.destroy();
  };
  upstream.on("error", (error) => {
    onError(error);
    if (socket.writable) socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    close();
  });
  socket.on("error", close);
  socket.on("close", () => upstream.destroy());
}
