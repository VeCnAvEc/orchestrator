import { OnModuleInit } from "@nestjs/common";
import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from "@nestjs/websockets";
import { Server, Socket } from "socket.io";
import { StoreService } from "../store/store.service";

/**
 * Broadcasts every StoreEvent to connected browsers as a single `store` event.
 * The frontend maps these into its cache for the live board — no polling.
 */
@WebSocketGateway({
  cors: { origin: process.env.WEB_ORIGIN?.split(",") ?? "*" },
})
export class EventsGateway implements OnModuleInit, OnGatewayConnection {
  @WebSocketServer() server!: Server;

  constructor(private readonly store: StoreService) {}

  onModuleInit() {
    this.store.on((event) => this.server?.emit("store", event));
  }

  handleConnection(client: Socket) {
    // Send a small hello so the client knows the socket is live.
    client.emit("hello", { ok: true });
  }
}
