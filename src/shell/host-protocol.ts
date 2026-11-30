// host-protocol.ts — the process host's native-messaging protocol (window-ml-host's PROTOCOL.md, v1): its shapes, and a
// call layer over any port.

// The host resolves a call's facts and enforces; the worker decides (docs/spec/SHELL.md, "The host's language"). This
// module is the worker's half of the wire, with no `chrome`: a `HostPort` is whatever carries one JSON object each way
// (a `chrome.runtime.Port` from `connectNative` in the worker, a fake in a test). Answers are matched by `seq`; the one
// unsolicited message is `done`, which the host always sends after the `start` answer of the same call.

/** The name the host registers its native-messaging manifest under (window-ml-host's `install.rs`). */
export const HOST_NAME = "com.parawanderer.window_ml_host";

/** The protocol version this client speaks. A host answering another in `hello` is not used. */
export const HOST_PROTOCOL = 1;

/** The largest `length` one `read` may ask for: 512 KiB, which is 683 KiB as base64, inside Chrome's 1 MiB message. */
export const READ_CHUNK = 524288;

/** What `hello` answers: the host's identity, and what it can do on this machine. `sandbox.landlockAbi` (host K3) is
 *  a number on Linux, `null` on macOS, and absent from a host older than K3: its `start` silently ignores `envelope`. */
export interface HostHello {
    host: string;
    version: string;
    protocol: number;
    platform: string;
    sandbox: { kind: "seatbelt" | "bwrap" | null; available: boolean; reason?: string; landlockAbi?: number | null };
    modes: ("host" | "container")[];
    /** Whether the owner table is mirrored to a ledger, and whether `register` is offered (host 0.7.0; false over the
     *  hub). Absent from an older host. */
    owners?: { ledger: boolean; register?: boolean };
    /** What `cpuMs` counts (host 0.7.0): user and system time, with reaped children. Absent from an older host. */
    cpu?: { metric: string };
    /** Whether the host answers `peek`. Absent from an older host. */
    peek?: boolean;
    /** Whether the host expands a leading `~` in argv and cwd. Absent from an older host. */
    tilde?: boolean;
    /** That the host answers `put`/`write`/`commit`, and the most bytes one put may declare; `null` over the hub, where
     *  the three are refused. Absent from an older host: it cannot take a file. */
    put?: { max: number } | null;
    /** The credential providers a `spawn` may name (host 0.8.0): `[]` where the sandbox cannot hold the credentialed
     *  profile (Linux) and over the hub. Absent from an older host, which ignores a `credential` on `spawn`: the
     *  worker's only gate. */
    credentials?: string[];
    /** That the host answers the mount calls (`mount`, `stat`, `list`, `fetch`, `store`, `remove`, `rename`;
     *  FILE_ATTACHMENTS.md H1 to H8, H15): true on a native connection, false over the hub. Absent from an older host.
     *  Only `true` counts ({@link hostOffersMounts}); the worker never probes by calling. */
    mounts?: boolean;
    /** That `spawn` takes `files` and maps a `/files` path argument and cwd to the uploads folder of that mount
     *  (FILE_ATTACHMENTS.md H9): true on a native connection. Absent from an older host, which would ignore `files`. */
    filesArgv?: boolean;
    /** That `spawn` takes `hideList` and binds the call by it (window-ml-host PROTOCOL.md, "The hide list"). Absent from
     *  an older host, which would ignore the field: the worker then refuses a call with a `hide` to apply. */
    hideList?: boolean;
    /** That `mount` takes `create` and makes the session's own folder under `window-ml-files/`, answering `Exists` and
     *  `FolderGone` (FILE_ATTACHMENTS.md H16, "One folder per session"): true on a native connection, false over the hub.
     *  Absent from an older host. Only `true` counts (session-folder.ts `hostMakesSessionFolders`). */
    sessionFolders?: boolean;
}

/** Whether this host binds a spawn by its `hideList`: `hello.hideList` is exactly `true`. */
export function hostTakesHideList(hello: Pick<HostHello, "hideList"> | null | undefined): boolean {
    return hello?.hideList === true;
}

/** Whether this host maps `/files` in a spawn's argv (`spawn.files`): `hello.filesArgv` is exactly `true`. */
export function hostMapsFiles(hello: Pick<HostHello, "filesArgv"> | null | undefined): boolean {
    return hello?.filesArgv === true;
}

/** Whether this host answers the mount calls: `hello.mounts` is exactly `true` (`"yes"`, `1` or `{}` read as absent). */
export function hostOffersMounts(hello: Pick<HostHello, "mounts"> | null | undefined): boolean {
    return hello?.mounts === true;
}

/** The worker's narrowing envelope on `start`/`pipe`. Both keys are required and there are no others. `"today"` is the
 *  host's report name for the floor; a worker never sends it (the host refuses it as malformed). */
export type HostEnvelope = { write: "roots" | "none"; exec: "any" | "program-only" };

/** What `done` reports as applied. `"today"` is the floor, which is also what an absent envelope on `done` means from
 *  a worker that sent none; an absent `envelope` on `done` itself is an older host, which the extension reads as
 *  unknown, never as narrow. */
export type HostDoneEnvelope = { write: "today" | "roots" | "none"; exec: "any" | "program-only"; /** A credentialed call's profile (`credentialed:github`): exec is then program-only whatever was asked. */ profile?: string; /** The host names its proxy admitted (host 0.8.0). */ hosts?: string[] };

/** Whether this host understands AND can hold `envelope` on `start`/`pipe`. K3 put `landlockAbi` on `hello.sandbox`,
 *  present on both platforms (`null` on macOS); an older host has `sandbox` without that key and silently ignores
 *  `envelope`. Key presence is only the wire test: the host still has to be able to APPLY the bound. Seatbelt always
 *  can; bwrap needs a numeric Landlock ABI, and without one it reports `landlockAbi: null` — the same null macOS
 *  reports — and refuses anything narrower than today's floor (`can_hold` in window-ml-host `src/sandbox.rs`). Every
 *  envelope the worker derives is `exec: "program-only"`, so that refusal would fail the call `SandboxFailed`. */
export function hostTakesEnvelope(hello: Pick<HostHello, "sandbox">): boolean {
    const s = hello.sandbox;
    if (s === null || typeof s !== "object" || !Object.hasOwn(s, "landlockAbi")) return false;
    return s.kind === "seatbelt" || typeof s.landlockAbi === "number";
}

/** The session's settings, from the person's DevTools Settings: never from a page or the model. */
export interface HostConfigure {
    roots: string[];
    sandbox: boolean;
    path?: string[];
    timeoutMs?: number;
    outputCap?: number;
}

/** What `configure` answers: each root as resolved, and whether calls will run under the OS sandbox. */
export interface HostConfigured { roots: { given: string; path: string }[]; sandboxed: boolean }

/** One argv slot the host resolves as a path: the whole argument, or the part after `split` (`--output=f`); `walk` adds
 *  `containsSecret` from a bounded walk beneath it. */
export interface HostPathArg {
    arg: number; split?: string; walk?: boolean;
    /** Hash the resolved file (host 0.4.0): an interpreted script's entrypoint. */
    hash?: boolean;
    /** Whether the program writes the path (the manifest's operand roles, `writtenOperands`): a host with `filesArgv`
     *  refuses a written path in an `attached/` folder (`InAttached`). Absent reads as read. */
    role?: "read" | "write";
}

/** `spawn`'s arguments: everything the host needs to resolve the call's facts. It starts nothing. */
export interface HostSpawn {
    argv: string[];
    cwd: string;
    env?: Record<string, string | { $secret: string }>;
    mode?: "host" | "container";
    pathArgs?: HostPathArg[];
    walkCwd?: boolean;
    repoArg?: number;
    timeoutMs?: number;
    /** Who the call is for, opaque to the host and listed by its `status` (host 0.3.0): the run and the step's seq. */
    owner?: { run: string; seq: number };
    /** The call's memory bound in bytes of physical footprint, clamped by the host to the person's ceiling (0.3.0). */
    memoryBound?: number;
    /** What happens to the call when the port closes: killed (the host's default) or kept as an orphan until a deadline. */
    onOwnerLoss?: "kill" | "orphan";
    /** A credential the host injects (host 0.8.0): the provider, and the sha256 of the manifest bytes the call was
     *  described with, which the host honours only when it pinned them. Sent only when `hello.credentials` names it. */
    credential?: { provider: string; manifest: string };
    /** The mount whose uploads folder `/files` names for this call (`hello.filesArgv`, FILE_ATTACHMENTS.md H9): the host
     *  maps a path argument and the cwd that are `/files` or start with `/files/` to that folder's real path. */
    files?: { mount: string; session: string };
    /** The person's hiding rules for this call, in ASCENDING precedence: on a path two entries match, the later decides
     *  (`hostHideList`). Sent only when `hello.hideList` is true. */
    hideList?: HostHideEntry[];
}

/** One hiding rule as the host takes it: the worker's id, named back in `paths[].hiddenBy` and in a refusal. */
export interface HostHideEntry { id: string; effect: "hide" | "show"; pattern: string }

/** One resolved path argument. `containsSecret` only for a walked one: null past the walk's cap. */
export interface HostPathFact {
    arg: number;
    given: string;
    path: string;
    inRoot: boolean;
    secret: boolean;
    exists: boolean;
    containsSecret?: boolean | null;
    /** When the argument's last component is a symlink: the link itself (its parent's realpath plus its name), which a
     *  names write removes or renames while `path` is its target. The host has already folded it into `inRoot` and `secret`. */
    link?: string;
    /** For a `hash` argument (host 0.4.0): the sha256 of the resolved file after symlinks, null for anything but a
     *  regular file of at most 16 MiB. `start` refuses with `PinChanged` once it changes. */
    sha256?: string | null;
    /** The id of the `hide` that holds this path (`spawn.hideList`); absent when none does. The call then asks, naming it. */
    hiddenBy?: string;
}

/** The enforcer whose bound applies to a call (docs/spec/EFFECTS.md): the OS sandbox, nothing, or a container. */
export type HostPlacement = "host-sandbox" | "host-plain" | "container";

/** One argument the host expanded a leading `~` in: where it was (an argv position, `"cwd"`, or a put's `"path"`), what it
 *  said, and what it became, or `to: null` with why it stayed literal (no usable `HOME`). */
export interface HostTilde { index: number | "cwd" | "path"; from: string; to: string | null; reason?: "no-home" | "home-not-absolute" | string }

/** `spawn`'s answer: the RESOLVED FACTS of one pending call, which a policy and the card are given. */
export interface HostFacts {
    id: string;
    argv: string[];
    /** `fingerprint` is `<dev>:<ino>:<size>:<mtime_ns>` of the program file (host 0.2.0; null when unreadable): what the
     *  worker caches a program's reported version by. */
    program: { path: string; inRoot: boolean; fingerprint?: string | null };
    cwd: { path: string; inRoot: boolean; containsSecret?: boolean | null };
    env: { set: string[]; secrets: string[]; free: boolean };
    repo: { root: string; reasons: string[] } | null;
    repoConfigRunsCode: boolean | null;
    paths: HostPathFact[];
    effects: "unknown" | unknown[];
    mode: "host" | "container";
    sandboxed: boolean;
    placement: HostPlacement;
    expiresInMs: number;
    /** The bound the call will run under, after clamping (host 0.3.0; absent from an older host). */
    memoryBound?: number;
    /** The credential the host will inject (host 0.8.0): null when none was asked for; absent from an older host.
     *  `hosts` are the names its proxy admits; a build from before the proxy (window-ml-host #34, never released)
     *  reports none, and its profile reaches any host on `ports`. */
    credential?: { provider: string; ports: number[]; hosts?: string[]; profile: string } | null;
    /** The arguments that began with `~`, as the host expanded them (`hello.tilde`); absent from an older host. */
    tilde?: HostTilde[];
    /** The dotenv-like files at the top of each root (`.env`, `.netrc`, …) the sandbox holds unreadable for this call
     *  (host PR #46); `[]` unsandboxed, absent from an older host. */
    hiddenSecrets?: string[];
    /** The `/files` arguments the host mapped (`spawn.files`): `argv`, the cwd and the paths already carry the real
     *  path, and `from` is what the call wrote. Absent when nothing was mapped or from an older host. */
    files?: HostFilesMapped[];
}

/** One `/files` argument the host mapped to the uploads folder: where it was, what it said, what it became. */
export interface HostFilesMapped { index: number | "cwd"; from: string; to: string }

/** One stream of a finished call: a pointer to the bytes the host holds, or why it could not keep them. */
export type HostStream = { ptr: string; size: number; sha256: string; truncated: boolean } | { error: string };

/** The `done` event: how a started call ended. `ok` is the host's (`okCodes` [0]); the worker recomputes it. */
export interface HostDone {
    event: "done";
    id: string;
    code: number | null;
    signal: string | null;
    ok: boolean;
    timedOut: boolean;
    cancelled: boolean;
    durationMs: number;
    stdout: HostStream;
    stderr: HostStream;
    error?: { code: string; message: string };
    /** `"oom"`: the call passed its memory bound and the host killed it (host 0.3.0). */
    killed?: "oom" | null;
    /** The highest physical footprint the host measured, in bytes, and the bound it ran under (host 0.3.0). */
    peakFootprint?: number;
    memoryBound?: number;
    /** The CPU time of the call's members at the host's last sample, in milliseconds (host 0.7.0): measured, never
     *  bounded. Absent from an older host: unknown, never zero. */
    cpuMs?: number;
    /** The scope the host APPLIED (host K3). Absent from an older host: unknown, never "narrow". */
    envelope?: HostDoneEnvelope;
    /** What changed among the roots' protected names DURING the call (host K3b), `[]` when nothing; absent from an
     *  older host, or from a `done` that would have passed the native limit: unknown, never "nothing". */
    protectedChanged?: HostProtectedChange[];
    /** The host cut `protectedChanged` at its bound (256 changes or 512 KiB); absent = the list is complete. */
    protectedChangedTruncated?: true;
}

/** One protected name that changed during a call: the root as the host resolved it, the name under it (`.envrc`,
 *  `.git/hooks/pre-commit`), and how. Sorted by root and name on the wire. */
export interface HostProtectedChange { root: string; name: string; change: "created" | "modified" | "removed" }

/** Who a row of the host's owner table belongs to and what it measures: a call the host spawned, or a process group a
 *  connection on that machine started itself and declared with `register` (`kind`, host 0.7.0; absent from an older
 *  host, which spawns only). */
export interface HostOwnerRow {
    id: string;
    pid: number;
    owner: unknown;
    startedMs: number;
    footprint?: number;
    cpuMs?: number;
    kind?: "spawned" | "registered";
}

/** `status`: this session's running calls, the orphans other host processes left, and the calls that ended with no
 *  one to read their `done`, each returned once (PROTOCOL.md, `status`). */
export interface HostStatus {
    running: (HostOwnerRow & { memoryBound: number; peakFootprint: number; onOwnerLoss: { policy: "kill" | "orphan"; timeoutMs?: number } })[];
    orphans: (HostOwnerRow & { deadlineMs: number })[];
    ended?: { id: string; owner: unknown; cause: string; killed: boolean; kind?: "registered" }[];
}

/** `owner`'s answer (host 0.7.0): the row whose members reach the pid, or `owner: null` when none does. A process no
 *  row reaches is nobody's: the host looks only through its owner tables, never at the rest of the machine. */
export type HostOwnerAnswer = { owner: null }
    | { owner: unknown; id: string; kind: "spawned" | "registered"; pgid: number; host: "this" | "other"; orphan: boolean };

/** `read`'s answer: a range of held output, as base64 bytes. */
export interface HostRead { ptr: string; offset: number; length: number; size: number; eof: boolean; data: { $bytes: string } }

/** One stream of a `peek` answer: its size so far, whether it passed the host's output cap, and its last bytes. */
export interface HostPeekStream { size: number; truncated: boolean; data: { $bytes: string } }

/** `peek`'s answer for a call still running. `stdout` is null when it feeds the next pipeline stage. */
export interface HostPeek { id: string; stdout: HostPeekStream | null; stderr: HostPeekStream }

/** `put`'s answer: where the file would land, and whether one is there now. Nothing is written yet. */
export interface HostPutFacts {
    id: string;
    /** The resolved absolute path. */
    path: string;
    /** The root it lies in, and the path relative to it. */
    root: string;
    rel: string;
    exists: boolean;
    existingSize: number | null;
    size: number;
    tilde: HostTilde[];
    expiresInMs: number;
}

/** `commit`'s answer: the file in place, and the hash of the bytes written. */
export interface HostCommitted { id: string; path: string; rel: string; size: number; sha256: string }

/** A directory a chat session mounted (host `mount`): its id, its realpath, the root it lies in, its mode, and the
 *  uploads folder inside it, relative. Held by the host for this connection only. */
export interface HostMount { id: string; path: string; root: string; mode: "rw" | "ro"; uploads: string | null }

/** What a judgment was made on (FILE_ATTACHMENTS.md H8): the file's identity, size and modification time, and its
 *  sha256 when it is at or under the diff cap. The worker keeps the one `stat` gave and sends it back unchanged. */
export interface HostBasis { dev: number; ino: number; size: number; mtimeNs: number; sha256?: string }

/** `stat`'s facts about one path in a mount (H7). The host computes each from its held descriptor. `gitUndoable` is
 *  null when git cannot be asked or the repository's config runs code; `ignored` null when git cannot be asked. */
export interface HostMountFacts {
    mount: string;
    path: string;
    inMount: boolean;
    mode: "rw" | "ro";
    kind: "file" | "dir" | "symlink" | "other" | null;
    exists: boolean;
    secret: boolean;
    protected: boolean;
    ignored: boolean | null;
    inUploads: boolean;
    inAttached: boolean;
    gitUndoable: boolean | null;
    hardLinked: boolean;
    basis: HostBasis | null;
}

/** One page of a directory in a mount (host `list`), sorted by name; a symlink is listed, never followed. */
export interface HostListing {
    mount: string;
    path: string;
    entries: { name: string; kind: "file" | "dir" | "symlink" | "other" | null; size: number | null; mtimeNs: number | null; lossy?: true }[];
    total: number;
    more: boolean;
}

/** One chunk of a file in a mount (host `fetch`). */
export interface HostFetched { mount: string; path: string; offset: number; size: number; eof: boolean; data: { $bytes: string } }

/** `store`'s answer: the write is checked and its directory held; the bytes go through `write`, then `commitStore`. */
export interface HostStoring { id: string; mount: string; path: string; size: number; expiresInMs: number }

/** A store's commit: the file in place, and the hash of the bytes written. */
export interface HostStored { id: string; mount: string; path: string; size: number; sha256: string }

/** The host's error codes (PROTOCOL.md, "Error codes"). */
export type HostErrorCode = "BadRequest" | "NotConfigured" | "BadRoot" | "ProgramNotFound" | "CwdOutsideRoots" | "EnvRefused"
    | "SecretUnavailable" | "Unsupported" | "UnknownId" | "UnknownPtr" | "SandboxFailed" | "SpawnFailed" | "Busy" | "Failed"
    | "TooLarge" | "Disconnected" | "Refused" | "NoParent" | "OutsideRoots" | "IsSymlink" | "IsDirectory" | "Protected" | "Exists"
    | "MountRefused" | "UnknownMount" | "MountReplaced" | "ChangedSinceJudged" | "EROFS" | "EFBIG" | "InAttached"
    | "HardLinked" | "NotADirectory" | "NotFound" | "EXDEV" | "FolderGone";

/** A call the host answered with an error, or the port closing under it (`Disconnected`). `detail` holds what the
 *  error carries beside its code and message: `EFBIG`'s `size` and `cap`. */
export class HostError extends Error {
    constructor(readonly code: HostErrorCode | string, message: string, readonly detail: Record<string, unknown> = {}) { super(message); }
}

/** What carries one JSON object each way. `onClose` fires once, when the other end has gone. */
export interface HostPort {
    send(msg: unknown): void;
    onMessage(cb: (msg: unknown) => void): void;
    onClose(cb: (why: string) => void): void;
}

/**
 * The call layer over one port: sequence numbers, answers, and `done` events (including one that arrived before anyone
 * waited for it). When the port closes, every pending call and waiter fails `Disconnected`, and so does every later call.
 */
export class HostClient {
    private seq = 0;
    private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();   // state: plumbing — calls awaiting their answer on this port
    private readonly done = new Map<string, HostDone>();   // state: plumbing — done events nobody has claimed yet
    private readonly waiters = new Map<string, { resolve: (d: HostDone) => void; reject: (e: Error) => void }[]>();   // state: plumbing
    private closed: HostError | null = null;
    private readonly closeListeners: ((e: HostError) => void)[] = [];

    constructor(private readonly port: HostPort) {
        port.onMessage((m) => this.receive(m));
        port.onClose((why) => this.close(why));
    }

    /** Whether the port has closed: a closed client answers every call with `Disconnected`. */
    get isClosed(): boolean { return this.closed !== null; }

    private receive(msg: unknown): void {
        if (!msg || typeof msg !== "object") return;
        const m = msg as Record<string, unknown>;
        if (m.event === "done" && typeof m.id === "string") {
            const d = m as unknown as HostDone;
            const ws = this.waiters.get(d.id);
            if (ws) { this.waiters.delete(d.id); for (const w of ws) w.resolve(d); }
            else this.done.set(d.id, d);
            return;
        }
        const p = typeof m.seq === "number" ? this.pending.get(m.seq) : undefined;
        if (!p) return;
        this.pending.delete(m.seq as number);
        const err = m.error as { code?: unknown; message?: unknown } | undefined;
        if (err && typeof err === "object") {
            const { code, message, ...detail } = err as Record<string, unknown>;
            p.reject(new HostError(String(code ?? "Failed"), String(message ?? ""), detail));
        }
        else p.resolve(m.value);
    }

    /**
     * Fail everything waiting, and every later call: the port is gone (the host exited, Chrome closed it, or the worker is
     * going away). Idempotent.
     * @param why what the port reported
     */
    close(why: string): void {
        if (this.closed) return;
        this.closed = new HostError("Disconnected", why || "the process host went away");
        for (const p of this.pending.values()) p.reject(this.closed);
        this.pending.clear();
        for (const ws of this.waiters.values()) for (const w of ws) w.reject(this.closed);
        this.waiters.clear();
        this.done.clear();
        for (const l of this.closeListeners.splice(0)) { try { l(this.closed); } catch { /* a listener's own problem */ } }
    }

    /**
     * Be told once when the port closes (at once, if it already has).
     * @param cb the listener
     */
    onClosed(cb: (e: HostError) => void): void {
        if (this.closed) cb(this.closed);
        else this.closeListeners.push(cb);
    }

    /**
     * Send one call and get its value, or a {@link HostError} with the host's code.
     * @param call the call's name
     * @param args its arguments
     */
    call<T = unknown>(call: string, args: object = {}): Promise<T> {
        if (this.closed) return Promise.reject(this.closed);
        const seq = ++this.seq;
        return new Promise<T>((resolve, reject) => {
            this.pending.set(seq, { resolve: resolve as (v: unknown) => void, reject });
            try { this.port.send({ seq, call, args }); }
            catch (e) { this.pending.delete(seq); reject(new HostError("Disconnected", (e as Error)?.message || String(e))); }
        });
    }

    /**
     * The `done` event of a started call, including one that arrived before this was asked. Claimed once: a second
     * wait for the same id waits for an event that will not come again.
     * @param id the call's id
     */
    waitDone(id: string): Promise<HostDone> {
        const have = this.done.get(id);
        if (have) { this.done.delete(id); return Promise.resolve(have); }
        if (this.closed) return Promise.reject(this.closed);
        return new Promise((resolve, reject) => {
            const ws = this.waiters.get(id) ?? [];
            ws.push({ resolve, reject });
            this.waiters.set(id, ws);
        });
    }

    hello(): Promise<HostHello> { return this.call("hello"); }
    configure(c: HostConfigure): Promise<HostConfigured> { return this.call("configure", c); }
    spawn(s: HostSpawn): Promise<HostFacts> { return this.call("spawn", s); }
    /**
     * Start a pending call after its verdict. `envelope` optionally narrows the sandbox further (host K3); absent is
     * today's floor. A host older than K3 silently ignores it, so the worker sends one only when `hello` has
     * `sandbox.landlockAbi` ({@link hostTakesEnvelope}).
     * @param id the call's id
     * @param envelope the narrowing to ask for, or absent for the floor
     */
    start(id: string, envelope?: HostEnvelope): Promise<{ id: string; pid: number }> {
        return this.call("start", envelope === undefined ? { id } : { id, envelope });
    }
    discard(id: string): Promise<Record<string, never>> { return this.call("discard", { id }); }
    /** Expand a pattern within the roots (PROTOCOL.md, "`glob`"): the matches relative to `cwd`, sorted, and whether the
     *  host stopped at `limit` or its walk's bounds before it had them all. */
    glob(a: { cwd: string; pattern: string; limit?: number }): Promise<{ matches: string[]; truncated: boolean }> { return this.call("glob", a); }
    /** The owner table (PROTOCOL.md, `status`). Reading it consumes the `ended` records it returns. */
    status(): Promise<HostStatus> { return this.call("status"); }
    /**
     * Whose process `pid` is, by the host's owner tables (host 0.7.0; an older host answers `BadRequest`). The worker
     * only ASKS: it never sends `register`, which is for a connection declaring processes it started itself (SHELL.md,
     * the ownership ruling of 2026-10-23).
     * @param pid the process to ask about
     */
    owner(pid: number): Promise<HostOwnerAnswer> { return this.call("owner", { pid }); }
    cancel(id: string): Promise<{ signalled: boolean }> { return this.call("cancel", { id }); }
    release(ptr: string): Promise<Record<string, never>> { return this.call("release", { ptr }); }

    /**
     * One range of held output; `length` is capped at {@link READ_CHUNK}.
     * @param ptr the stream's pointer
     * @param offset the first byte
     * @param length how many bytes at most
     */
    read(ptr: string, offset: number, length: number): Promise<HostRead> {
        return this.call("read", { ptr, offset: Math.max(0, Math.floor(offset)), length: Math.max(0, Math.min(READ_CHUNK, Math.floor(length))) });
    }

    /**
     * The last bytes of a call still running on THIS connection (host `peek`; only when `hello.peek` is true, never
     * probed). `UnknownId` once the call has ended. The cut may split a UTF-8 sequence or a line: see {@link peekText}.
     * @param id the call's id
     * @param bytes how many bytes at most (the host defaults to 4096 and clamps to 512 KiB)
     */
    peek(id: string, bytes?: number): Promise<HostPeek> { return this.call("peek", bytes === undefined ? { id } : { id, bytes }); }

    /**
     * Resolve where a file of `size` bytes would land, writing nothing (host `put`); `discard` drops it.
     * @param a the path (relative to `cwd`, or absolute, or `~/…`), the cwd, and the byte count the writes will send
     */
    put(a: { path: string; cwd: string; size: number }): Promise<HostPutFacts> { return this.call("put", a); }
    /**
     * Append one chunk of at most {@link READ_CHUNK} bytes at `offset`, which must be the bytes sent so far.
     * @param id the put
     * @param offset where the chunk starts
     * @param bytes the chunk, base64
     */
    write(id: string, offset: number, bytes: { $bytes: string }): Promise<{ id: string; received: number }> { return this.call("write", { id, offset, bytes }); }
    /**
     * Put the written bytes in place. `replace` only once the person approved overwriting; without it a file that
     * appeared since `put` is `Exists`. Consumes the put, whatever its outcome.
     * @param id the put
     * @param replace whether to rename over a file at the target
     */
    commit(id: string, replace: boolean): Promise<HostCommitted> { return this.call("commit", { id, replace }); }

    // The mount calls (FILE_ATTACHMENTS.md H1 to H8): only when `hello.mounts` is true. `session` is the worker's
    // stamp for the chat session, never a cell's; another session's mount id answers `UnknownMount`.

    /**
     * Hold a folder for one chat session (host `mount`), refused (`MountRefused`) at, under or above what it must not
     * reach, or outside every root.
     * With `create` (a host with `hello.sessionFolders`), the uploads folder is made and an existing one is `Exists`;
     * without it, a missing one is `FolderGone`.
     * @param a the session, the folder's absolute path, the mode, the uploads folder inside it (relative), and whether
     *  to make it
     */
    mount(a: { session: string; path: string; mode: "rw" | "ro"; uploads?: string; create?: true }): Promise<HostMount> { return this.call("mount", a); }
    unmount(session: string, mount: string): Promise<Record<string, never>> { return this.call("unmount", { session, mount }); }
    /**
     * The facts and the basis of one path in a mount; reads no bytes into the answer.
     * @param session the chat session
     * @param mount the mount's id
     * @param path relative to the mount, `""` for the mount itself
     */
    stat(session: string, mount: string, path: string): Promise<HostMountFacts> { return this.call("stat", { session, mount, path }); }
    list(session: string, mount: string, path: string, offset = 0, limit?: number): Promise<HostListing> {
        return this.call("list", limit === undefined ? { session, mount, path, offset } : { session, mount, path, offset, limit });
    }
    /**
     * One chunk of at most {@link READ_CHUNK} bytes of a file whose basis is still `basis` (else `ChangedSinceJudged`);
     * a file over `cap` is `EFBIG` with `detail.size`, before a byte is read.
     */
    fetch(a: { session: string; mount: string; path: string; basis: HostBasis; offset: number; length: number; cap?: number }): Promise<HostFetched> {
        return this.call("fetch", { ...a, length: Math.max(0, Math.min(READ_CHUNK, Math.floor(a.length))) });
    }
    /**
     * Check a whole-file write of `size` bytes and hold its directory, writing nothing. `basis` is the existing file's
     * as judged, absent for a new file. The bytes go through {@link write}, then {@link commitStore}.
     */
    store(a: { session: string; mount: string; path: string; size: number; basis?: HostBasis; cap?: number }): Promise<HostStoring> { return this.call("store", a); }
    /** Put a store's bytes in place, comparing the basis again (`ChangedSinceJudged`). Consumes the store. */
    commitStore(id: string): Promise<HostStored> { return this.call("commit", { id }); }
    remove(a: { session: string; mount: string; path: string; basis: HostBasis }): Promise<{ mount: string; path: string; removed: true }> { return this.call("remove", a); }
    rename(a: { session: string; mount: string; from: string; to: string; basis: HostBasis }): Promise<{ mount: string; from: string; to: string }> { return this.call("rename", a); }
}

/**
 * Bytes from the `{ $bytes: base64 }` form the host and the `ml` wire use.
 * @param b the tagged bytes
 */
export function bytesOf(b: { $bytes: string }): Uint8Array {
    const bin = atob(String(b?.$bytes ?? ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}
