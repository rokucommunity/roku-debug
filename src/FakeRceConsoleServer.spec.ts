import * as http from 'http';
import type { AddressInfo } from 'net';
import { WebSocketServer } from 'ws';

/**
 * Stands in for the websocket gateway in front of a Roku Cloud Emulator's BrightScript console.
 * Rejects each connection with the next status from `rejections`, then accepts every connection after that.
 */
export class FakeRceConsoleServer {
    constructor(private rejections: number[]) {
        this.server.on('upgrade', (request, socket, head) => {
            this.connectionCount++;
            const status = this.rejections.shift();
            if (status) {
                socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
                return;
            }
            this.webSocketServer.handleUpgrade(request, socket, head, () => { });
        });
    }

    private server = http.createServer();
    private webSocketServer = new WebSocketServer({ noServer: true });

    /**
     * How many times a client has tried to connect
     */
    public connectionCount = 0;

    /**
     * Start listening, and get the device config that points at this server
     */
    public async start() {
        await new Promise<void>((resolve) => {
            this.server.listen(0, '127.0.0.1', resolve);
        });
        return {
            instanceUrl: `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/instance/abc`,
            rceToken: 'token-value'
        };
    }

    public async stop() {
        for (const client of this.webSocketServer.clients) {
            client.terminate();
        }
        await new Promise((resolve) => {
            this.server.close(resolve);
        });
    }
}
