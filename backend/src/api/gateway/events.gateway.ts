import { Inject, OnModuleInit } from "@nestjs/common";
import {
  OnGatewayConnection,
  WebSocketGateway,
  WebSocketServer,
} from "@nestjs/websockets";
import { Server, Socket } from "socket.io";
import { IStore, STORE } from "../store/store.interface";

/**
 * Broadcasts every StoreEvent to connected browsers as a single `store` event.
 * The frontend maps these into its cache for the live board — no polling. It listens
 * on the IStore surface, so the same stream works whether state lives in memory or
 * in Postgres.
 */
@WebSocketGateway({
  cors: { origin: process.env.WEB_ORIGIN?.split(",") ?? "*" },
})
export class EventsGateway implements OnModuleInit, OnGatewayConnection {
  @WebSocketServer() server!: Server;

  constructor(@Inject(STORE) private readonly store: IStore) {}

  onModuleInit() {
    this.store.on((event) => this.server?.emit("store", event));
  }

  handleConnection(client: Socket) {
    // Send a small hello so the client knows the socket is live.
    client.emit("hello", { ok: true });
  }
}
