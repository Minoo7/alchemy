import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { partitionThreadList } from "@t3tools/client-runtime/state/thread-list";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
/**
 * Adapts one T3 release's web client to the bridge in `protocol.ts`. A product
 * never sees T3's own state modules, which change between releases.
 */
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { APP_VERSION } from "../branding";
import { resolveThreadLastVisitedAt } from "../components/Sidebar.logic";
import {
  getAppModalReturnThreadTarget,
  isAppModalPage,
} from "../components/sidebar/mainAppLocation";
import { useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { createNewThreadHandler } from "../hooks/useHandleNewThread";
import { newMessageId } from "../lib/utils";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readThreadShell } from "../state/entities";
import { environmentPresentations } from "../state/presentation";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentProjects } from "../state/projects";
import { readEnvironmentScope } from "../state/session";
import { allEnvironmentShellsBootstrappedAtom } from "../state/shell";
import { environmentThreadShells, threadEnvironment } from "../state/threads";
import { buildThreadRouteParams, resolveThreadRouteTarget } from "../threadRoutes";
import { useUiStateStore } from "../uiStateStore";
import { forgetAlchemyPanels, openAlchemyPanel } from "./chat";
import { components } from "./components";
import { findProgram } from "./program";
import type {
  Host,
  HostErrorReason,
  HostResult,
  Snapshot,
  Thread,
  ThreadRef,
  ThreadStatus,
} from "./protocol";
import { alchemy, connectHost } from "./runtime";

const sourceAtom = Atom.make((get) => ({
  ready: get(allEnvironmentShellsBootstrappedAtom),
  projects: get(environmentProjects.projectsAtom),
  threads: get(environmentThreadShells.quietThreadShellsAtom),
  delegated: get(environmentThreadShells.delegatedUnderParentAtom),
  presentations: get(environmentPresentations.presentationsAtom),
  primary: get(primaryEnvironmentIdAtom),
})).pipe(Atom.withLabel("alchemy-host"));

// By T3's own type, so a status that a release adds stops the build.
const STATUS: Readonly<
  Record<ReturnType<typeof resolveThreadListRowStatus> | "action", ThreadStatus>
> = {
  ready: "idle",
  preparing: "working",
  working: "working",
  waiting: "waiting",
  approval: "needs-input",
  input: "needs-input",
  request: "needs-input",
  // Only 0.1.17 reports this one.
  action: "needs-input",
  failed: "failed",
  limited: "limited",
  offline: "offline",
  connecting: "reconnecting",
  reconnecting: "reconnecting",
};

const ok = <A,>(value: A): HostResult<A> => ({ ok: true, value });
const fail = (reason: HostErrorReason, message: string) =>
  ({ ok: false, reason, message }) as const;

const attempt = async <A,>(run: () => Promise<HostResult<A>>): Promise<HostResult<A>> => {
  try {
    return await run();
  } catch (error) {
    return fail("failed", error instanceof Error ? error.message : String(error));
  }
};

const fromCommand = (result: Awaited<ReturnType<typeof runAtomCommand>>): HostResult => {
  if (result._tag !== "Failure") return ok(undefined);
  if (isAtomCommandInterrupted(result)) return fail("interrupted", "Interrupted");
  const error = squashAtomCommandFailure(result);
  return fail("failed", error instanceof Error ? error.message : String(error));
};

const toThreadRef = (ref: ThreadRef) =>
  scopeThreadRef(EnvironmentId.make(ref.environmentId), ThreadId.make(ref.threadId));

function makeHost(router: AppRouter): Host {
  const listeners = new Set<() => void>();
  let snapshot: Snapshot | null = null;
  let stop: (() => void) | null = null;
  let wake: ReturnType<typeof setTimeout> | undefined;
  let queued = false;

  const readActiveThread = (): ThreadRef | null => {
    const target = isAppModalPage(router.state.location.pathname)
      ? getAppModalReturnThreadTarget()
      : resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
    if (!target) return null;
    const ref =
      target.kind === "server"
        ? target.threadRef
        : useComposerDraftStore.getState().getDraftSession(target.draftId)?.promotedTo;
    return ref ? { environmentId: ref.environmentId, threadId: ref.threadId } : null;
  };

  const compute = (): Snapshot => {
    const source = appAtomRegistry.get(sourceAtom);
    const visited = useUiStateStore.getState().threadLastVisitedAtById;
    const sections = partitionThreadList({
      threads: source.threads,
      now: new Date().toISOString(),
      delegatedUnderParent: source.delegated,
    });
    const rows = (
      section: Thread["section"],
      threads: typeof sections.activeThreads,
    ): Array<Thread> =>
      threads.map((thread) => {
        const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
        const seen = {
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(thread.lastVisitedAt, visited[key]),
        };
        return {
          key,
          environmentId: thread.environmentId,
          threadId: thread.id,
          projectId: thread.projectId,
          projectKey: scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
          title: thread.title,
          status: STATUS[resolveThreadListRowStatus(seen)],
          unread: hasUnseenCompletion(seen),
          section,
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
        };
      });

    clearTimeout(wake);
    if (listeners.size > 0 && sections.nextSnoozeWakeAt) {
      const delay = Date.parse(sections.nextSnoozeWakeAt) - Date.now() + 50;
      wake = setTimeout(schedule, Math.min(Math.max(delay, 50), 2 ** 31 - 1));
    }

    return {
      ready: source.ready,
      projects: source.projects.map((project) => ({
        key: scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
        environmentId: project.environmentId,
        projectId: project.id,
        title: project.title,
        path: project.workspaceRoot,
        archived: project.archivedAt != null,
        pinned: project.pinnedAt != null,
        updatedAt: project.updatedAt,
      })),
      threads: [
        ...rows("pinned", sections.pinnedThreads),
        ...rows("active", [...sections.workingThreads, ...sections.activeThreads]),
        ...rows("snoozed", sections.snoozedThreads),
        ...rows("settled", sections.settledThreads),
      ],
      activeThread: readActiveThread(),
      pathname: router.state.location.pathname,
      connections: Array.from(source.presentations, ([environmentId, presentation]) => ({
        environmentId,
        label: presentation.entry.target.label,
        primary: environmentId === source.primary,
        phase: presentation.connection.phase,
        error: presentation.connection.error,
      })),
    };
  };

  function schedule() {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (listeners.size === 0) return;
      const next = compute();
      if (snapshot && JSON.stringify(snapshot) === JSON.stringify(next)) return;
      snapshot = next;
      for (const listener of [...listeners]) listener();
    });
  }

  const start = () => {
    let active = JSON.stringify(readActiveThread());
    const stops = [
      // Without `immediate`, a derived atom nobody has read is never computed.
      appAtomRegistry.subscribe(sourceAtom, schedule, { immediate: true }),
      router.subscribe("onResolved", schedule),
      useUiStateStore.subscribe((next, previous) => {
        if (next.threadLastVisitedAtById !== previous.threadLastVisitedAtById) schedule();
      }),
      // Fires on every keystroke in the composer.
      useComposerDraftStore.subscribe(() => {
        const next = JSON.stringify(readActiveThread());
        if (next === active) return;
        active = next;
        schedule();
      }),
    ];
    return () => {
      for (const unsubscribe of stops) unsubscribe();
      clearTimeout(wake);
    };
  };

  return {
    t3Version: APP_VERSION,
    getSnapshot: () => {
      // Nothing keeps the last snapshot current while nobody subscribes.
      if (snapshot === null || listeners.size === 0) {
        const next = compute();
        if (JSON.stringify(snapshot) !== JSON.stringify(next)) snapshot = next;
      }
      return snapshot as Snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      stop ??= start();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stop?.();
        stop = null;
      };
    },
    openThread: (input) =>
      attempt(async () => {
        const ref = toThreadRef(input);
        if (!readThreadShell(ref)) return fail("not-found", "There is no such thread");
        await router.navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
        });
        return ok(undefined);
      }),
    newThread: (input, { prompt }) =>
      attempt(async () => {
        const ref = scopeProjectRef(
          EnvironmentId.make(input.environmentId),
          ProjectId.make(input.projectId),
        );
        if (!readProject(ref)) return fail("not-found", "There is no such project");
        const draft = await createNewThreadHandler(router)(
          ref,
          prompt === undefined ? undefined : { prompt },
        );
        return draft
          ? ok({ environmentId: input.environmentId, threadId: draft.threadId as string })
          : fail("failed", "T3 did not open a draft");
      }),
    sendMessage: (input, text) =>
      attempt(async () => {
        const ref = toThreadRef(input);
        const thread = readThreadShell(ref);
        if (!thread) return fail("not-found", "There is no such thread");
        if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) {
          return fail("unauthorized", "This session may not send messages");
        }
        return fromCommand(
          await runAtomCommand(
            appAtomRegistry,
            threadEnvironment.startTurn,
            {
              environmentId: ref.environmentId,
              input: {
                threadId: ref.threadId,
                message: { messageId: newMessageId(), role: "user", text, attachments: [] },
                runtimeMode: thread.runtimeMode,
                interactionMode: thread.interactionMode,
                dispatchMode: "auto",
                createdAt: new Date().toISOString(),
              },
            },
            { reportFailure: false },
          ),
        );
      }),
    navigate: (href) =>
      attempt(async () => {
        if (!/^\/(?!\/)/.test(href)) return fail("failed", `"${href}" is not a path in this app`);
        await router.navigate({ href });
        return ok(undefined);
      }),
    reconnect: (id) =>
      attempt(async () => {
        const source = appAtomRegistry.get(sourceAtom);
        const environmentId = id === undefined ? source.primary : EnvironmentId.make(id);
        const entry = environmentId ? source.presentations.get(environmentId)?.entry : undefined;
        if (!environmentId || !entry) return fail("not-found", "There is no such environment");
        // A retry does nothing while the environment is switched off.
        return fromCommand(
          entry.enabled
            ? await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId, {
                reportFailure: false,
              })
            : await runAtomCommand(
                appAtomRegistry,
                environmentCatalog.setEnabled,
                { environmentId, enabled: true },
                { reportFailure: false },
              ),
        );
      }),
    openPanel: (input, id) =>
      attempt(async () => {
        const panel = alchemy.contributions.chatPanels.find((p) => p.id === id);
        if (!panel) return fail("not-found", `There is no chat panel "${id}"`);
        const ref = toThreadRef(input);
        const known =
          readThreadShell(ref) ??
          useComposerDraftStore.getState().getDraftThreadByRef(ref) ??
          // An archived chat or one of a subagent, which can be open all the same.
          readActiveThread()?.threadId === input.threadId;
        if (!known) return fail("not-found", "There is no such thread");
        openAlchemyPanel(ref, panel);
        return ok(undefined);
      }),
    program: () =>
      attempt(async () => {
        const name = alchemy.app!.name;
        const program = await findProgram(name, () =>
          Array.from(appAtomRegistry.get(sourceAtom).presentations)
            .filter(([, { connection }]) => connection.phase === "connected")
            .map(([environmentId]) => environmentId),
        );
        return program
          ? ok(program)
          : fail("not-found", `Connect to a ${name} server under Settings > Environments first`);
      }),
  };
}

export function connectAlchemyHost(router: AppRouter): void {
  if (!alchemy.app) return;
  forgetAlchemyPanels();
  connectHost({ host: makeHost(router), components });
}
