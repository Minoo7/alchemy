/**
 * The browser half of a product: settings, navigation, pages, commands and
 * parts of a chat that run inside T3 Code's own page, with its projects, chats
 * and controls.
 *
 * ```tsx
 * import * as UI from "@alchemy.run/t3code/UI";
 *
 * export default UI.make({
 *   settings: [UI.settingsPage("studio", { label: "Studio" }, StudioSettings)],
 *   sidebar: [UI.sidebarSection("projects", { placement: "top" }, ProjectList)],
 *   pages: [UI.page("reports", Reports)],
 * });
 * ```
 *
 * The bundle takes React from T3's page, so a component can use hooks and any
 * library that expects React 19.
 */

import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type { HttpClient } from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import {
  createElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ComponentType,
} from "react";
import { API_PATH } from "./internal/AppDirectory.ts";
import {
  BRIDGE_GLOBAL,
  PROTOCOL,
  type Bridge,
  type ChatProps,
  type ComponentName,
  type Components,
  type Host,
  type HostErrorReason,
  type HostResult,
  type ProjectRef,
  type Snapshot,
  type ThreadRef,
  type UIModule,
} from "./internal/Protocol.ts";

export type {
  ChatProps,
  Connection,
  ConnectionPhase,
  Project,
  ProjectRef,
  Snapshot,
  Thread,
  ThreadRef,
  ThreadStatus,
  UIModule,
} from "./internal/Protocol.ts";

const bridge = (): Bridge =>
  (globalThis as unknown as Record<typeof BRIDGE_GLOBAL, Bridge>)[BRIDGE_GLOBAL];

/**
 * Where the product's server program answers. The `HttpClient` that components
 * and actions get reaches it in T3 Code's desktop app too, over the connection
 * to your app's server there. The browser's own `fetch` and a WebSocket only
 * find it in a browser that opened your app's address.
 */
export const apiUrl = API_PATH;

/** The address of a {@link page}, for `navigate`. */
export const pagePath = (id: string, rest = ""): string => `/x/${id}${rest && `/${rest}`}`;

/** The address of a {@link settingsPage}, for `navigate`. */
export const settingsPath = (id: string): string => `/settings/x/${id}`;

/** T3 Code couldn't do what was asked. `reason` says why, `message` explains it to a person. */
export class T3Error extends Data.TaggedError("T3Code.T3Error")<{
  readonly reason: HostErrorReason;
  readonly message: string;
}> {}

/**
 * T3 Code's projects, chats and connection, and what a person can do with them.
 *
 * It answers once T3 Code has started, which is after `make`'s `layer` and the
 * Effects that make components are done. Take the service there, but use it
 * from a component, an action or a forked fiber: an Effect that waits for its
 * answer keeps T3 Code from starting, and the UI is left out after 15 seconds.
 */
export class Client extends Context.Service<
  Client,
  {
    /** The T3 Code release the page runs. */
    readonly version: Effect.Effect<string>;
    /** What T3 Code's own sidebar shows right now. */
    readonly snapshot: Effect.Effect<Snapshot>;
    /** The snapshot now, and again whenever it changes. */
    readonly changes: Stream.Stream<Snapshot>;
    readonly openThread: (thread: ThreadRef) => Effect.Effect<void, T3Error>;
    /**
     * Opens a new chat in the project with `prompt` in the message box. The
     * chat exists for other devices once the person sends it.
     */
    readonly newThread: (
      project: ProjectRef,
      options?: { readonly prompt?: string },
    ) => Effect.Effect<ThreadRef, T3Error>;
    readonly sendMessage: (thread: ThreadRef, text: string) => Effect.Effect<void, T3Error>;
    /** Goes to a page of the product or of T3 Code without reloading. */
    readonly navigate: (href: string) => Effect.Effect<void, T3Error>;
    /** Retries a lost connection now, instead of when T3 Code would. */
    readonly reconnect: (environmentId?: string) => Effect.Effect<void, T3Error>;
    /** Shows a {@link chatPanel} beside the chat, now or once the chat is opened. */
    readonly openPanel: (thread: ThreadRef, id: string) => Effect.Effect<void, T3Error>;
  }
>()("T3Code.UI.Client") {}

/** Services every component Effect and action can use. */
export type Services = Client | HttpClient;

/** T3's router starts after the product's layers are built. */
const connectedHost: Effect.Effect<Host> = Effect.sync(() => bridge().host()).pipe(
  Effect.flatMap(Effect.fromNullishOr),
  Effect.retry(Schedule.spaced("20 millis")),
  Effect.orDie,
);

const ask = <A>(run: (host: Host) => Promise<HostResult<A>>): Effect.Effect<A, T3Error> =>
  connectedHost.pipe(
    Effect.flatMap((host) => Effect.promise(() => run(host))),
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(result.value)
        : Effect.fail(new T3Error({ reason: result.reason, message: result.message })),
    ),
  );

/** Sends what is for the program to the server that T3 Code's desktop app is connected to. */
const fetchFromDesktop = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input, location.href);
  const own = url.protocol === location.protocol && url.host === location.host;
  if (!own || !`${url.pathname}/`.startsWith(`${API_PATH}/`)) return fetch(input, init);
  const { origin, headers } = await Effect.runPromise(ask((host) => host.program()));
  const request = new Request(origin + url.pathname + url.search, init);
  for (const [name, value] of Object.entries(headers)) request.headers.set(name, value);
  return fetch(request);
};

const HttpClientLive = Layer.unwrap(
  Effect.sync(() =>
    bridge().ownOrigin
      ? FetchHttpClient.layer
      : FetchHttpClient.layer.pipe(
          Layer.provide(
            Layer.succeed(FetchHttpClient.Fetch, fetchFromDesktop as typeof globalThis.fetch),
          ),
        ),
  ),
);

const ClientLive = Layer.succeed(Client, {
  version: Effect.map(connectedHost, (host) => host.t3Version),
  snapshot: Effect.map(connectedHost, (host) => host.getSnapshot()),
  changes: Stream.callback<Snapshot>((queue) =>
    Effect.gen(function* () {
      const host = yield* connectedHost;
      const emit = () => Queue.offerUnsafe(queue, host.getSnapshot());
      emit();
      yield* Effect.acquireRelease(
        Effect.sync(() => host.subscribe(emit)),
        (unsubscribe) => Effect.sync(unsubscribe),
      );
    }),
  ),
  openThread: (thread) => ask((host) => host.openThread(thread)),
  newThread: (project, options) =>
    ask((host) => host.newThread(project, { prompt: options?.prompt })),
  sendMessage: (thread, text) => ask((host) => host.sendMessage(thread, text)),
  navigate: (href) => ask((host) => host.navigate(href)),
  reconnect: (environmentId) => ask((host) => host.reconnect(environmentId)),
  openPanel: (thread, id) => ask((host) => host.openPanel(thread, id)),
});

let runtime: ManagedRuntime.ManagedRuntime<Services, never>;

/** What T3 Code's sidebar shows, kept current. */
export const useSnapshot = (): Snapshot => {
  // Components render only once T3's router has started.
  const host = bridge().host()!;
  return useSyncExternalStore(host.subscribe, host.getSnapshot);
};

/**
 * The latest value of a Stream, or `undefined` before the first. Create the
 * Stream outside the component: a new one on every render starts over.
 */
export const useStream = <A>(stream: Stream.Stream<A, never, Services>): A | undefined => {
  const [latest, setLatest] = useState<{ readonly of: typeof stream; readonly value: A }>();
  useEffect(() => {
    const fiber = runtime.runFork(
      Stream.runForEach(stream, (value) =>
        Effect.sync(() => setLatest({ of: stream, value })),
      ).pipe(
        Effect.tapDefect((defect) =>
          Effect.logError("A stream passed to useStream crashed.", defect),
        ),
      ),
    );
    return () => void runtime.runFork(Fiber.interrupt(fiber));
  }, [stream]);
  // Not the last value of the stream before this one.
  return latest?.of === stream ? latest.value : undefined;
};

export interface Action<Args extends ReadonlyArray<unknown>, E> {
  /** Starts the Effect. A run still going is interrupted. */
  readonly run: (...args: Args) => void;
  readonly pending: boolean;
  /** Why the last run failed. A defect is reported as an `Error`. */
  readonly error: E | Error | null;
}

/**
 * Runs an Effect from an event handler and tracks it. The run is interrupted
 * when the component goes away.
 *
 * ```tsx
 * const open = UI.useAction((thread: UI.Thread) =>
 *   Effect.flatMap(UI.Client, (t3) => t3.openThread(thread)),
 * );
 * <UI.Button disabled={open.pending} onClick={() => open.run(thread)}>Open</UI.Button>
 * ```
 */
export const useAction = <Args extends ReadonlyArray<unknown>, E>(
  effect: (...args: Args) => Effect.Effect<unknown, E, Services>,
): Action<Args, E> => {
  const [state, setState] = useState<Pick<Action<Args, E>, "pending" | "error">>({
    pending: false,
    error: null,
  });
  const latest = useRef(effect);
  useEffect(() => {
    latest.current = effect;
  });
  const fiber = useRef<Fiber.Fiber<unknown, E> | null>(null);
  const interrupt = () => {
    if (fiber.current) runtime.runFork(Fiber.interrupt(fiber.current));
  };
  useEffect(() => interrupt, []);
  const run = useCallback((...args: Args) => {
    interrupt();
    setState({ pending: true, error: null });
    const started = runtime.runFork(Effect.suspend(() => latest.current(...args)));
    fiber.current = started;
    started.addObserver((exit) => {
      if (fiber.current !== started) return;
      fiber.current = null;
      const failed = Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause);
      // `squash` gives the typed failure, or the defect when there is none.
      setState({ pending: false, error: failed ? (Cause.squash(exit.cause) as E | Error) : null });
    });
  }, []);
  return { ...state, run };
};

/**
 * What a slot renders: a component, or an Effect that makes one. The Effect
 * runs once as the page loads and can use the services of `make`'s `layer`. T3
 * Code starts after it, so it should be quick.
 */
export type Slot<Props, E = never, R = never> =
  | ComponentType<Props>
  | Effect.Effect<ComponentType<Props>, E, R>;

interface Slotted<E, R> {
  readonly id: string;
  readonly component: Slot<any, E, R>;
}

const ID = /^[a-z0-9][a-z0-9-]*$/;
const checkId = (id: string) => {
  if (!ID.test(id)) {
    throw new Error(`"${id}" must be lowercase letters, digits and dashes: it is part of a URL`);
  }
  return id;
};

export interface SettingsPage<E = never, R = never> extends Slotted<E, R> {
  readonly kind: "settings";
  readonly options: SettingsPageOptions;
}

export interface SettingsPageOptions {
  /** The page's name in the settings navigation and in search. */
  readonly label: string;
  /** The heading to list it under. Defaults to the product's name. */
  readonly group?: string;
  /** Drawn beside the label with the size it is given in `className`. */
  readonly icon?: ComponentType<{ readonly className?: string }>;
  /** Other words that find the page in settings search. */
  readonly keywords?: ReadonlyArray<string>;
}

/** A page in T3 Code's settings, at `/settings/x/<id>`. */
export const settingsPage = <E = never, R = never>(
  id: string,
  options: SettingsPageOptions,
  component: Slot<{}, E, R>,
): SettingsPage<E, R> => ({ kind: "settings", id: checkId(id), options, component });

export interface Page<E = never, R = never> extends Slotted<E, R> {
  readonly kind: "page";
}

/**
 * A full page beside the sidebar, at `/x/<id>`. The component gets the rest of
 * the address as `path`, so one page can have pages of its own.
 */
export const page = <E = never, R = never>(
  id: string,
  component: Slot<{ readonly path: string }, E, R>,
): Page<E, R> => ({ kind: "page", id: checkId(id), component });

export interface SidebarSection<E = never, R = never> extends Slotted<E, R> {
  readonly kind: "sidebar";
  readonly placement: "top" | "bottom";
}

/** Navigation of the product's own, above or below T3 Code's list of chats. */
export const sidebarSection = <E = never, R = never>(
  id: string,
  options: { readonly placement: "top" | "bottom" },
  component: Slot<{}, E, R>,
): SidebarSection<E, R> => ({
  kind: "sidebar",
  id: checkId(id),
  placement: options.placement,
  component,
});

export interface CommandOptions<E = never, R = never> {
  /** What the command palette calls it, and the first thing a search matches. */
  readonly label: string;
  /** Other words that find it. */
  readonly keywords?: ReadonlyArray<string>;
  /** Drawn with the size it is given in `className`. Defaults to the product's icon. */
  readonly icon?: ComponentType<{ readonly className?: string }>;
  /**
   * Runs once the palette has closed. It can use the services of `make`'s
   * `layer`. T3 Code shows the message of an error, and nothing until then.
   */
  readonly run: Effect.Effect<unknown, E, R>;
}

export interface Command<E = never, R = never> {
  readonly kind: "command";
  readonly id: string;
  readonly options: CommandOptions<E, R>;
}

/** An action in T3 Code's command palette. */
export const command = <E = never, R = never>(
  id: string,
  options: CommandOptions<E, R>,
): Command<E, R> => ({
  kind: "command",
  id: checkId(id),
  options,
});

export interface ChatHeader<E = never, R = never> extends Slotted<E, R> {
  readonly kind: "chatHeader";
}

/** An icon button or a short word at the end of a chat's title bar. */
export const chatHeader = <E = never, R = never>(
  id: string,
  component: Slot<ChatProps, E, R>,
): ChatHeader<E, R> => ({ kind: "chatHeader", id: checkId(id), component });

export interface ChatPanel<E = never, R = never> extends Slotted<E, R> {
  readonly kind: "chatPanel";
  readonly label: string;
}

/**
 * A tab beside a chat, or in a sheet over it on a phone. `openPanel` of
 * {@link Client} shows it. The tab closes when the page reloads.
 */
export const chatPanel = <E = never, R = never>(
  id: string,
  options: { readonly label: string },
  component: Slot<ChatProps, E, R>,
): ChatPanel<E, R> => ({ kind: "chatPanel", id: checkId(id), label: options.label, component });

export interface Options<R = never> {
  readonly settings?: ReadonlyArray<SettingsPage<unknown, R>>;
  readonly sidebar?: ReadonlyArray<SidebarSection<unknown, R>>;
  readonly pages?: ReadonlyArray<Page<unknown, R>>;
  readonly commands?: ReadonlyArray<Command<unknown, R>>;
  readonly chat?: ReadonlyArray<ChatHeader<unknown, R> | ChatPanel<unknown, R>>;
}

const checkUnique = ({ settings, sidebar, pages, commands, chat }: Options<any>) => {
  const seen = new Set<string>();
  const all: ReadonlyArray<{ readonly kind: string; readonly id: string }> = [
    ...(settings ?? []),
    ...(sidebar ?? []),
    ...(pages ?? []),
    ...(commands ?? []),
    ...(chat ?? []),
  ];
  for (const { kind, id } of all) {
    if (seen.has(`${kind} ${id}`)) {
      throw new Error(`UI.make got two of the kind "${kind}" with the id "${id}"`);
    }
    seen.add(`${kind} ${id}`);
  }
};

const resolve = <E, R>({ component }: Slotted<E, R>) =>
  Effect.isEffect(component) ? Effect.orDie(component) : Effect.succeed(component);

const runCommand = async <E, R>(
  runtime: ManagedRuntime.ManagedRuntime<R, unknown>,
  { options: { label, run } }: Command<E, R>,
) => {
  const exit = await runtime.runPromiseExit(run);
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return;
  const error = Cause.prettyErrors(exit.cause)[0]!;
  console.error(`"${label}" failed.`, error);
  // T3 shows the message as it is, and a tagged error may have none.
  throw error.message ? error : new Error(error.name);
};

/**
 * The product's UI. Default-export it from the module the app's `ui` names.
 *
 * Pass a `layer` to share services between slots, and make each component
 * inside an Effect that takes the services it needs:
 *
 * ```tsx
 * export default UI.make({
 *   layer: Notes.layer,
 *   pages: [
 *     UI.page(
 *       "notes",
 *       Effect.gen(function* () {
 *         const notes = yield* Notes;
 *         return function NotesPage() {
 *           const save = UI.useAction(notes.save);
 *           // …
 *         };
 *       }),
 *     ),
 *   ],
 * });
 * ```
 */
export const make: {
  (options: Options<Services>): UIModule;
  <R, E>(
    options: Options<R | Services> & { readonly layer: Layer.Layer<R, E, Services> },
  ): UIModule;
} = <R, E>(
  options: Options<R | Services> & { readonly layer?: Layer.Layer<R, E, Services> },
): UIModule => {
  checkUnique(options);
  const chat = options.chat ?? [];
  return {
    protocol: PROTOCOL,
    start: async () => {
      const services = Layer.merge(ClientLive, HttpClientLive);
      runtime = ManagedRuntime.make(services);
      const product = ManagedRuntime.make(
        (options.layer ?? (Layer.empty as Layer.Layer<R>)).pipe(Layer.provideMerge(services)),
      );
      return product.runPromise(
        Effect.all({
          settings: Effect.forEach(options.settings ?? [], (setting) =>
            Effect.map(resolve(setting), (component) => ({
              id: setting.id,
              label: setting.options.label,
              group: setting.options.group,
              icon: setting.options.icon,
              keywords: setting.options.keywords ?? [],
              component: component as ComponentType,
            })),
          ),
          sidebar: Effect.forEach(options.sidebar ?? [], (section) =>
            Effect.map(resolve(section), (component) => ({
              id: section.id,
              placement: section.placement,
              component: component as ComponentType,
            })),
          ),
          pages: Effect.forEach(options.pages ?? [], (page) =>
            Effect.map(resolve(page), (component) => ({
              id: page.id,
              component: component as ComponentType<{ readonly path: string }>,
            })),
          ),
          commands: Effect.succeed(
            (options.commands ?? []).map((command) => ({
              id: command.id,
              label: command.options.label,
              keywords: command.options.keywords ?? [],
              icon: command.options.icon,
              run: () => runCommand(product, command),
            })),
          ),
          chatHeaders: Effect.forEach(
            chat.filter((slot) => slot.kind === "chatHeader"),
            (header) =>
              Effect.map(resolve(header), (component) => ({
                id: header.id,
                component: component as ComponentType<ChatProps>,
              })),
          ),
          chatPanels: Effect.forEach(
            chat.filter((slot) => slot.kind === "chatPanel"),
            (panel) =>
              Effect.map(resolve(panel), (component) => ({
                id: panel.id,
                label: panel.label,
                component: component as ComponentType<ChatProps>,
              })),
          ),
        }),
      );
    },
  };
};

/** Draws T3's own control, which exists once its page has loaded. */
const control = <Name extends ComponentName>(name: Name) => {
  type Props = ComponentProps<Components[Name]>;
  const Control = (props: Props) =>
    createElement(bridge().components()![name] as ComponentType<any>, props);
  Control.displayName = `T3.${name}`;
  return Control;
};

/** T3 Code's button. */
export const Button = control("Button");
/** T3 Code's text field. */
export const Input = control("Input");
/** T3 Code's on/off switch. */
export const Switch = control("Switch");
/** The header and scrolling body of a full page. Use it inside {@link page}. */
export const Page = control("Page");
/** A titled group of settings. Use it inside {@link settingsPage}. */
export const SettingsSection = control("SettingsSection");
/** One setting: a title, a description, and its control at the end. */
export const SettingsRow = control("SettingsRow");
/** A titled group of links. Use it inside {@link sidebarSection}. */
export const SidebarSection = control("SidebarSection");
/** A link in the sidebar. It closes the sidebar on a phone. */
export const SidebarItem = control("SidebarItem");
