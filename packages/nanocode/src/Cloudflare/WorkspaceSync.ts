/** Where a `shell: "runner"` sandbox mounts the bucket. The shell works on a copy in `/workspace`. */
export const mountPath = "/mnt/workspace";

const script = `# Runs one shell command on a local copy of the bucket. The bucket's mount
# cannot append, rename or link, so only changed files travel each way.
import concurrent.futures, fcntl, json, os, shutil, subprocess, sys

REMOTE, LOCAL, STATE = sys.argv[1:4]
CWD, SECONDS, COMMAND = sys.argv[4], float(sys.argv[5]), sys.argv[6]
SKIP = {"node_modules", ".venv", "__pycache__"}


def files(root):
    found = {}
    for base, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP]
        for name in names:
            path = os.path.join(base, name)
            try:
                s = os.stat(path)
            except OSError:
                continue
            if os.path.isfile(path):
                found[os.path.relpath(path, root)] = [s.st_size, s.st_mtime_ns]
    return found


def copy(rel, source, target):
    out = os.path.join(target, rel)
    os.makedirs(os.path.dirname(out), exist_ok=True)
    shutil.copyfile(os.path.join(source, rel), out)
    s = os.stat(out)
    return [s.st_size, s.st_mtime_ns]


def remove(root, rel):
    try:
        os.unlink(os.path.join(root, rel))
    except FileNotFoundError:
        pass


def each(work, items):
    with concurrent.futures.ThreadPoolExecutor(16) as pool:
        return list(pool.map(work, items))


class Sync:
    def __enter__(self):
        os.makedirs(LOCAL, exist_ok=True)
        self.lock = open(STATE + ".lock", "w")
        fcntl.flock(self.lock, fcntl.LOCK_EX)
        try:
            self.state = json.load(open(STATE))
        except (OSError, ValueError):
            self.state = {}
        return self.state

    def __exit__(self, *_):
        with open(STATE + ".new", "w") as f:
            json.dump(self.state, f)
        os.replace(STATE + ".new", STATE)
        self.lock.close()


def pull():
    with Sync() as state:
        remote, local = files(REMOTE), files(LOCAL)

        def fetch(rel):
            state[rel] = {"remote": remote[rel], "local": copy(rel, REMOTE, LOCAL)}

        each(fetch, [r for r in remote if state.get(r, {}).get("remote") != remote[r]])
        for rel in [r for r in state if r not in remote]:
            if local.get(rel) == state[rel]["local"]:
                remove(LOCAL, rel)
            del state[rel]


def push():
    with Sync() as state:
        local = files(LOCAL)

        def send(rel):
            try:
                state[rel] = {"local": local[rel], "remote": copy(rel, LOCAL, REMOTE)}
            except OSError as error:
                return f"{rel}: {error.strerror}"

        failed = [f for f in each(send, [r for r in local if state.get(r, {}).get("local") != local[r]]) if f]
        for rel in [r for r in state if r not in local]:
            remove(REMOTE, rel)
            del state[rel]
    for line in failed:
        print("workspace: not saved, " + line, file=sys.stderr)


pull()
sys.stdout.flush()
code = subprocess.run(
    ["timeout", "-k", "5", str(SECONDS), "bash", "-c", COMMAND], cwd=CWD
).returncode
push()
sys.exit(code if code >= 0 else 128 - code)
`;

/** Run one shell command between two syncs of the workspace. */
export const syncedShell = (command: string, cwd: string, timeoutMs: number) =>
  [
    "python3",
    "-c",
    script,
    mountPath,
    "/workspace",
    "/var/tmp/workspace-sync",
    cwd,
    String(timeoutMs / 1000),
    command,
  ] as const;
