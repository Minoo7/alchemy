import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import { SESSION_HEADER, type PERMISSIONS } from "./internal/AppDirectory.ts";

/** What a browser may do, by T3 Code's own names. A later release can add some. */
export type Permission = (typeof PERMISSIONS)[number] | (string & {});

/** The signed-in browser a request came from. */
export interface Session {
  /**
   * T3 Code's id for this browser's sign-in. Signing in again makes a new one,
   * so it names a session, not a person: T3 Code has no user accounts.
   */
  readonly id: string;
  /** What the session may do, such as `orchestration:operate` to send messages. */
  readonly permissions: ReadonlyArray<Permission>;
}

/**
 * The {@link Session} behind the request being answered. T3 Code has already
 * checked it: a request without one never reaches the program. It is checked
 * once, so end a stream or WebSocket yourself if it must not outlive the sign-in.
 *
 * ```typescript
 * fetch: Effect.gen(function* () {
 *   const { permissions } = yield* T3Code.session;
 *   if (!permissions.includes("orchestration:operate")) {
 *     return HttpServerResponse.empty({ status: 403 });
 *   }
 *   // …
 * })
 * ```
 */
export const session: Effect.Effect<Session, never, HttpServerRequest> = Effect.map(
  HttpServerRequest,
  // The bootstrap refuses requests the gateway didn't make, so this is the gateway's own JSON.
  (request) => JSON.parse(request.headers[SESSION_HEADER]!) as Session,
);
