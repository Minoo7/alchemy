/**
 * The HTTP server in front of T3 Code when a product has a server program.
 *
 * `/_x/api/*` goes to the program once T3 has confirmed the browser's session,
 * `/_x/app` says the product's name, and everything else goes to T3 unchanged. It runs on Node: Bun's `node:http`
 * drops writes on an upgraded socket, which breaks T3's WebSocket.
 */

import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import * as Effect from "effect/Effect";
import { API_PATH, GATEWAY_TOKEN_HEADER, SESSION_HEADER } from "./AppDirectory.ts";
import { IDENTITY_PATH, type Identity } from "./Protocol.ts";

export interface GatewayOptions {
  /** The product's name, if it has one of its own. */
  readonly name: string | undefined;
  readonly host: string;
  readonly port: number;
  readonly t3Port: number;
  readonly programPort: number;
  /** Proves to the program that a request came through here. */
  readonly token: string;
}

type Headers = Array<[name: string, value: string]>;

const LOOPBACK = "127.0.0.1";
/** The page's address in T3 Code's desktop app, and in a development build of it. */
const DESKTOP_ORIGINS = ["t3code://app", "t3code-dev://app"];
/** How long a request waits for the program to start, or to restart after a rebuild. */
const PROGRAM_WAIT_MS = 10_000;

/** Headers that belong to one connection, not to the message. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const pairs = (raw: ReadonlyArray<string>): Headers =>
  Array.from({ length: raw.length / 2 }, (_, i) => [raw[i * 2]!, raw[i * 2 + 1]!]);

const isLoopback = (address: string) => /^(?:::ffff:)?127\.|^::1$/.test(address);

const forwarded = (request: http.IncomingMessage): Headers => {
  const peer = request.socket.remoteAddress ?? "";
  const chain = [request.headers["x-forwarded-for"] ?? []].flat();
  // T3 believes the last address its own machine reports, so a proxy here
  // must not hide the one it was given.
  const last = chain.length > 0 && isLoopback(peer) ? [] : [peer];
  // HTTP/1.0 allows a request without one, which T3 answers when asked directly.
  const host: Headers = request.headers.host === undefined ? [["Host", LOOPBACK]] : [];
  return [
    ...pairs(request.rawHeaders).filter(([name]) => {
      const key = name.toLowerCase();
      return !HOP_BY_HOP.has(key) && key !== "x-forwarded-for" && key !== "x-forwarded-proto";
    }),
    ...host,
    ["X-Forwarded-For", [...chain, ...last].join(", ")],
    ["X-Forwarded-Proto", String(request.headers["x-forwarded-proto"] ?? "http")],
  ];
};

/** What the program sees: who is asking, and none of T3's credentials. */
const forProgram = (request: http.IncomingMessage, session: string, token: string): Headers => {
  const headers = forwarded(request).flatMap(([name, value]): Headers => {
    const key = name.toLowerCase();
    if (key === "authorization" || key === "dpop" || key.startsWith("x-t3code-")) return [];
    if (key !== "cookie") return [[name, value]];
    const cookies = value.split(/;\s*/).filter((cookie) => !cookie.startsWith("t3_"));
    return cookies.length === 0 ? [] : [[name, cookies.join("; ")]];
  });
  return [...headers, [GATEWAY_TOKEN_HEADER, token], [SESSION_HEADER, session]];
};

const isDesktop = ({ headers }: http.IncomingMessage) =>
  headers.origin !== undefined && DESKTOP_ORIGINS.includes(headers.origin);

/**
 * The desktop app sends no `Origin` as of T3 Code 0.1.17, where a browser names every other site
 * that asks. So one without it may read the answer, and a site can't pretend to be the app.
 */
const mayRead = (request: http.IncomingMessage) =>
  request.headers.origin === undefined || isDesktop(request);

/** Nothing that this lets a page read depends on a cookie. */
const cors = (request: http.IncomingMessage): Headers =>
  mayRead(request)
    ? [
        ["Access-Control-Allow-Origin", request.headers.origin ?? "*"],
        ["Access-Control-Expose-Headers", "*"],
        ["Vary", "Origin"],
      ]
    : [];

const isPreflight = (request: http.IncomingMessage) =>
  request.method === "OPTIONS" &&
  mayRead(request) &&
  request.headers["access-control-request-method"] !== undefined;

const allowRequest = (request: http.IncomingMessage, response: http.ServerResponse) => {
  const headers: Headers = [
    ...cors(request),
    ["Access-Control-Allow-Methods", String(request.headers["access-control-request-method"])],
    ["Access-Control-Allow-Headers", request.headers["access-control-request-headers"] ?? ""],
    ["Access-Control-Max-Age", "600"],
  ];
  response.writeHead(204, headers.flat());
  response.end();
};

const isApi = (url: string) =>
  url === API_PATH || url.startsWith(`${API_PATH}/`) || url.startsWith(`${API_PATH}?`);

const programUrl = (url: string) => {
  const rest = url.slice(API_PATH.length);
  return rest.startsWith("/") ? rest : `/${rest}`;
};

const sessionOf = (body: string): string | null | undefined => {
  try {
    const state = JSON.parse(body) as {
      readonly authenticated: boolean;
      readonly sessionId?: string;
      readonly permissions?: ReadonlyArray<string>;
    };
    return state.authenticated
      ? JSON.stringify({ id: state.sessionId, permissions: state.permissions ?? [] })
      : null;
  } catch {
    return undefined;
  }
};

/**
 * T3's record of the browser's session as JSON, `null` when it has none, or
 * `undefined` when T3 doesn't answer with one.
 */
const readSession = (request: http.IncomingMessage, t3Port: number) =>
  new Promise<string | null | undefined>((resolve) => {
    // T3 leaves requests without an `Origin` to the cookie's SameSite rule.
    const site = request.headers["sec-fetch-site"];
    const foreign = site !== undefined && site !== "same-origin" && site !== "none";
    // Another site has to bring credentials of its own, and be the desktop app. A cookie never counts.
    if (foreign && !(isDesktop(request) && request.headers.authorization)) return resolve(null);
    const headers = Object.fromEntries(
      [
        "authorization",
        "dpop",
        "host",
        "x-forwarded-host",
        "x-forwarded-proto",
        ...(foreign ? [] : ["cookie", "origin", "sec-fetch-site"]),
      ].flatMap((name) => {
        const value = request.headers[name];
        return value === undefined ? [] : [[name, value]];
      }),
    );
    http
      .get({ host: LOOPBACK, port: t3Port, path: "/api/auth/session", headers }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (body += chunk));
        response.on("error", () => resolve(undefined));
        response.on("end", () => {
          if (response.statusCode !== 200) return resolve(undefined);
          resolve(sessionOf(body));
        });
      })
      .setTimeout(10_000, function (this: http.ClientRequest) {
        this.destroy(new Error("T3 Code did not answer"));
      })
      .on("error", () => resolve(undefined));
  });

const waitForPort = async (port: number): Promise<boolean> => {
  const deadline = Date.now() + PROGRAM_WAIT_MS;
  for (;;) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, LOOPBACK, () => {
        socket.destroy();
        resolve(true);
      });
      socket.on("error", () => resolve(false));
    });
    if (open || Date.now() > deadline) return open;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

interface Target {
  readonly port: number;
  readonly path: string;
  readonly headers: Headers;
}
interface Refusal {
  readonly status: 401 | 502 | 503;
  readonly message: string;
}

const route = async (
  request: http.IncomingMessage,
  options: GatewayOptions,
): Promise<Target | Refusal> => {
  const url = request.url ?? "/";
  if (!isApi(url)) return { port: options.t3Port, path: url, headers: forwarded(request) };
  const session = await readSession(request, options.t3Port);
  if (session === undefined) return { status: 502, message: "T3 Code is not running" };
  if (session === null) return { status: 401, message: "Sign in to T3 Code first" };
  if (!(await waitForPort(options.programPort))) {
    return { status: 503, message: "The product's server program is not running" };
  }
  return {
    port: options.programPort,
    path: programUrl(url),
    headers: forProgram(request, session, options.token),
  };
};

const refuse = (
  response: http.ServerResponse,
  { status, message }: Refusal,
  extra: Headers = [],
) => {
  if (response.headersSent) return void response.destroy();
  response.writeHead(status, {
    "Content-Type": "application/json",
    ...(status === 401 ? {} : { "Retry-After": "1" }),
    ...Object.fromEntries(extra),
  });
  response.end(JSON.stringify({ error: message }));
};

const onRequest =
  (options: GatewayOptions, agent: http.Agent) =>
  async (request: http.IncomingMessage, response: http.ServerResponse) => {
    const url = request.url ?? "/";
    if (url === IDENTITY_PATH && options.name !== undefined) {
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*",
      });
      return void response.end(JSON.stringify({ name: options.name } satisfies Identity));
    }
    const allowed = isApi(url) ? cors(request) : [];
    if (isApi(url) && isPreflight(request)) return allowRequest(request, response);
    const target = await route(request, options);
    if (response.destroyed) return;
    if ("status" in target) return refuse(response, target, allowed);
    // Without this, Node sends a chunked body of a GET or DELETE unframed, and
    // its bytes become the next request on the connection.
    const chunked = request.headers["transfer-encoding"] !== undefined;
    const upstream = http.request(
      {
        host: LOOPBACK,
        port: target.port,
        path: target.path,
        method: request.method,
        headers: [
          ...target.headers.flat(),
          ...(chunked ? ["Transfer-Encoding", "chunked"] : []),
        ] as unknown as http.OutgoingHttpHeaders,
        agent,
        setHost: false,
      },
      (answer) => {
        const headers = pairs(answer.rawHeaders).filter(
          ([name]) =>
            !HOP_BY_HOP.has(name.toLowerCase()) &&
            // The program doesn't know the desktop app, so its own answer would be another one.
            !(allowed.length > 0 && /^access-control-/i.test(name)),
        );
        headers.push(...allowed);
        response.writeHead(answer.statusCode ?? 502, answer.statusMessage, headers.flat());
        answer.on("error", () => response.destroy());
        answer.pipe(response);
      },
    );
    upstream.on("error", () =>
      refuse(response, { status: 502, message: "Lost the connection" }, allowed),
    );
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  };

const onUpgrade =
  (options: GatewayOptions) =>
  async (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const target = await route(request, options);
    if (socket.destroyed) return;
    if ("status" in target) {
      socket.end(
        `HTTP/1.1 ${target.status} ${http.STATUS_CODES[target.status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      return;
    }
    const upstream = net.connect(target.port, LOOPBACK, () => {
      const headers: Headers = [
        ...target.headers,
        ["Connection", "Upgrade"],
        ["Upgrade", request.headers.upgrade ?? "websocket"],
      ];
      upstream.write(
        `${request.method} ${target.path} HTTP/1.1\r\n${headers
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join("")}\r\n`,
      );
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
  };

/** Serves until the scope closes. */
export const serveGateway = (options: GatewayOptions) =>
  Effect.acquireRelease(
    Effect.callback<() => void, Error>((resume) => {
      const agent = new http.Agent({ keepAlive: true });
      const server = http.createServer({
        // Uploads and streams outlast Node's default five minutes per request.
        requestTimeout: 0,
        // Node takes this limit from the one above unless it is given.
        headersTimeout: 60_000,
        keepAliveTimeout: 95_000,
      });
      // `closeAllConnections` leaves upgraded sockets open.
      const sockets = new Set<Duplex>();
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      const [handle, upgrade] = [onRequest(options, agent), onUpgrade(options)];
      // One bad request must not end the process that T3 and its agents run under.
      server.on("request", (request, response) => {
        handle(request, response).catch(() => response.destroy());
      });
      server.on("upgrade", (request, socket, head) => {
        upgrade(request, socket, head).catch(() => socket.destroy());
      });
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(options.port, options.host, () =>
        resume(
          Effect.succeed(() => {
            server.close();
            agent.destroy();
            for (const socket of sockets) socket.destroy();
          }),
        ),
      );
    }),
    (stop) => Effect.sync(stop),
  );
